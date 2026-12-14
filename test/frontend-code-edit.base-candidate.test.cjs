/*
 * T7：从 Base 真源直接物化候选（脱离 DSL）+ IPC 免 attempt 启动。
 *
 * 纪律：这里**不 mock fs** —— 全部跑真实临时目录与真源
 * `templates/base/ordering-base/1.0.0/src`。只对「模型传输 / dry-run / 微信验证」
 * 这类必须外部依赖的东西用替身，因为它们不是本任务的对象。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const baseCandidate = require('../desktop/frontend-reconstruct/base-candidate.cjs');
const workspace = require('../desktop/frontend-reconstruct/workspace.cjs');
const ipc = require('../desktop/frontend-reconstruct-ipc.cjs');
const defaultReconstruct = require('../desktop/frontend-reconstruct/index.cjs');

const CHANNEL = 'frontend:run-code-loop';
const BASE_SRC = path.join(REPO, 'templates', 'base', 'ordering-base', '1.0.0', 'src');

/* ------------------------------------------------------------------ *
 * 夹具（真实文件系统）
 * ------------------------------------------------------------------ */

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'base-candidate-' + prefix + '-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不影响断言 */
    }
  });
  return dir;
}

/** 真实递归走树，返回相对 POSIX 文件清单（与模块实现互不依赖）。 */
function walkFiles(root) {
  const out = [];
  const walk = (current, relative) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const next = relative === '' ? entry.name : relative + '/' + entry.name;
      const absolute = path.join(current, entry.name);
      const stats = fs.lstatSync(absolute);
      if (stats.isDirectory()) {
        walk(absolute, next);
        continue;
      }
      out.push(next);
    }
  };
  walk(root, '');
  return out.sort();
}

function sha256OfFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function trustedEvent() {
  return { senderFrame: { url: 'http://127.0.0.1:5173/' }, sender: { send: () => {} } };
}

function attemptsOf(userDataDir, projectId, runId) {
  const dir = path.join(userDataDir, 'projects', projectId, 'frontend-runs', runId, 'attempts');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => /^attempt-\d+$/.test(name)).sort();
}

/** 造一个「不能当骨架」的源目录：只放指定文件，可选放 junction。 */
function makeFakeBase(t, files) {
  const dir = tempDir(t, 'src');
  for (const [relative, content] of Object.entries(files || {})) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

/* ------------------------------------------------------------------ *
 * 1. 物化：真源 → candidate/，元数据复用既有 schema
 * ------------------------------------------------------------------ */

test('物化 Base 真源：完整复制 137 个文件、关键文件逐字一致、元数据沿用既有 schema', (t) => {
  const userDataDir = tempDir(t, 'mat');
  const result = baseCandidate.materializeBaseCandidate({ userDataDir, projectId: 'p_base1234' });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.attempt, 1);
  assert.match(result.runId, workspace.RUN_ID_PATTERN);
  assert.equal(typeof result.attemptDir, 'string');
  assert.ok(path.isAbsolute(result.attemptDir));

  // 候选 = 真源的一比一复制（用独立 walker 比对，不信任模块自己的清单）
  // 2026-12-07 例外：真源 pages/home/index.json 引用了 /components/poster-carousel，
  // 但该组件只在 miniprogram/ 镜像里、真源没有（AGENTS.md 记为镜像独有用户资产）。
  // 物化时会把它补齐，否则候选从一开始就是坏的（mini:check 报缺四件套），
  // 参考图运行永远走不到微信验证。因此候选 = 真源 + 补齐的镜像组件。
  const sourceFiles = walkFiles(BASE_SRC);
  const candidateDir = path.join(result.attemptDir, 'candidate');
  const copiedFiles = walkFiles(candidateDir);
  assert.ok(sourceFiles.length >= 100, '真源文件数应 ≥100，实际 ' + sourceFiles.length);
  const supplemented = copiedFiles.filter((file) => !sourceFiles.includes(file));
  assert.deepEqual(
    supplemented.sort(),
    [
      'components/poster-carousel/index.js',
      'components/poster-carousel/index.json',
      'components/poster-carousel/index.wxml',
      'components/poster-carousel/index.wxss',
    ],
    '只允许补齐真源已引用但真源缺失的镜像组件，不得引入任何其它文件',
  );
  for (const file of sourceFiles) {
    assert.ok(copiedFiles.includes(file), '真源文件必须全部复制：' + file);
  }
  assert.deepEqual(result.candidateFiles.slice().sort(), copiedFiles.slice().sort());
  for (const key of ['app.json', 'app.js', 'project.config.json', 'pages/home/index.wxml']) {
    assert.ok(copiedFiles.includes(key), '缺少关键文件 ' + key);
    assert.equal(
      sha256OfFile(path.join(candidateDir, key)),
      sha256OfFile(path.join(BASE_SRC, key)),
      key + ' 内容必须逐字一致',
    );
  }
  // 真源是只读事实源：物化不许往真源里写东西
  assert.deepEqual(walkFiles(BASE_SRC), sourceFiles);

  // attempt.json / run.json 沿用既有 schema（不自造）
  const meta = JSON.parse(fs.readFileSync(path.join(result.attemptDir, 'attempt.json'), 'utf8'));
  assert.equal(meta.schemaVersion, 'frontend-attempt.v1');
  assert.equal(meta.projectId, 'p_base1234');
  assert.equal(meta.runId, result.runId);
  assert.equal(meta.attempt, 1);
  assert.equal(meta.status, 'committed');
  assert.equal(meta.candidate.version, baseCandidate.BASE_VERSION);
  assert.equal(meta.candidate.integrity, result.integrity);
  assert.match(meta.candidate.integrity, /^sha256:[0-9a-f]{64}$/);
  assert.equal(meta.candidate.draftDigest, null, 'Base 起跑没有 DSL 草稿');
  assert.equal(meta.overlay, null, 'Base 起跑没有预设 overlay（由循环每轮 reproject 现建）');
  assert.deepEqual(meta.candidate.pages, [
    'checkout', 'home', 'menu', 'merchant-orders', 'mine', 'order-detail', 'orders', 'product-detail',
  ]);
  // 元数据里的 files 清单必须与候选树一致（含补齐的镜像组件），不能只记真源。
  assert.deepEqual(meta.files.slice().sort(), copiedFiles.slice().sort());

  const run = JSON.parse(fs.readFileSync(path.join(userDataDir, 'projects', 'p_base1234', 'frontend-runs', result.runId, 'run.json'), 'utf8'));
  assert.equal(run.schemaVersion, 'frontend-run.v1');
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0].attempt, 1);
  assert.equal(run.attempts[0].candidateId, meta.candidate.id);
  assert.equal(run.attempts[0].integrity, meta.candidate.integrity);

  // 静态资源是全量复制的一部分：模型靠清单里的 path 才知道「有哪些图」
  const assetPaths = result.candidateFiles.filter((file) => file.startsWith('assets/'));
  assert.ok(assetPaths.length > 0, 'base 骨架里的 assets/** 必须被复制进候选');
  for (const asset of assetPaths) {
    assert.ok(fs.existsSync(path.join(candidateDir, asset)), asset + ' 必须真实存在于候选目录');
  }
  assert.deepEqual(assetPaths, walkFiles(path.join(BASE_SRC, 'assets')).map((file) => 'assets/' + file));
});

/* ------------------------------------------------------------------ *
 * 2. attempt 号递增 + 不覆盖
 * ------------------------------------------------------------------ */

test('attempt 自动递增：已有 attempt-1 时新调用得到 attempt-2，旧 attempt 一个字节都不动', (t) => {
  const userDataDir = tempDir(t, 'incr');
  const first = baseCandidate.materializeBaseCandidate({ userDataDir, projectId: 'p_base1234', runId: 'frun-fixed-1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.attempt, 1);

  // 手工改一处候选正文，模拟「上一轮 AI 已经改过代码」
  const edited = path.join(first.attemptDir, 'candidate', 'pages', 'home', 'index.wxml');
  const editedContent = fs.readFileSync(edited, 'utf8') + '\n<!-- 人工标记 -->\n';
  fs.writeFileSync(edited, editedContent);
  const editedDigest = sha256OfFile(edited);

  const second = baseCandidate.materializeBaseCandidate({ userDataDir, projectId: 'p_base1234', runId: 'frun-fixed-1' });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.attempt, 2, '新 attempt 必须递增到 2');
  assert.notEqual(second.attemptDir, first.attemptDir);
  assert.equal(sha256OfFile(edited), editedDigest, 'attempt-1 的候选不得被覆盖/回填');
  assert.match(fs.readFileSync(edited, 'utf8'), /人工标记/);
  // attempt-2 是干净的真源副本（不含上一轮改动）
  assert.doesNotMatch(
    fs.readFileSync(path.join(second.attemptDir, 'candidate', 'pages', 'home', 'index.wxml'), 'utf8'),
    /人工标记/,
  );
  assert.deepEqual(attemptsOf(userDataDir, 'p_base1234', 'frun-fixed-1'), ['attempt-1', 'attempt-2']);
  const run = JSON.parse(fs.readFileSync(path.join(second.runDir, 'run.json'), 'utf8'));
  assert.deepEqual(run.attempts.map((entry) => entry.attempt), [1, 2]);
});

/* ------------------------------------------------------------------ *
 * 3. fail-closed：不留半成品
 * ------------------------------------------------------------------ */

test('fail-closed：源缺失/非目录/含 junction/空目录/缺 app.json → 结构化码且一个 attempt 目录都不留', (t) => {
  const userDataDir = tempDir(t, 'fail');
  const empty = tempDir(t, 'empty');
  const noApp = makeFakeBase(t, { 'pages/home/index.wxml': '<view/>' });
  const withLink = makeFakeBase(t, { 'app.json': '{}', 'pages/home/index.wxml': '<view/>' });
  let linkCreated = false;
  try {
    fs.symlinkSync(BASE_SRC, path.join(withLink, 'linked'), 'junction');
    linkCreated = true;
  } catch (error) {
    // 受限沙箱内创建 junction 会被拒（EPERM）：如实跳过该形态，不伪造通过。
    assert.ok(['EPERM', 'EACCES', 'ENOTSUP'].includes(error && error.code), '创建 junction 只允许因权限不足而跳过');
    t.diagnostic('本机无法创建 junction（' + error.code + '），跳过「源含 junction」断言');
  }
  const baseAsFile = path.join(tempDir(t, 'file'), 'not-a-dir');
  fs.writeFileSync(baseAsFile, 'x');

  const cases = [
    [{ baseSrcDir: path.join(REPO, 'templates', 'base', 'does-not-exist', 'src') }, baseCandidate.CODES.BASE_SOURCE_MISSING, '源缺失'],
    [{ baseSrcDir: baseAsFile }, baseCandidate.CODES.BASE_SOURCE_INVALID, '源是普通文件'],
    [{ baseSrcDir: empty }, baseCandidate.CODES.BASE_SOURCE_INVALID, '源为空目录'],
    [{ baseSrcDir: noApp }, baseCandidate.CODES.BASE_SOURCE_INVALID, '源缺 app.json'],
    ...(linkCreated ? [[{ baseSrcDir: withLink }, baseCandidate.CODES.BASE_SOURCE_INVALID, '源含 junction']] : []),
  ];
  for (const [extra, expectedCode, label] of cases) {
    const result = baseCandidate.materializeBaseCandidate({
      userDataDir,
      projectId: 'p_base1234',
      runId: 'frun-fail-1',
      ...extra,
    });
    assert.equal(result.ok, false, label + ' 必须 fail-closed');
    assert.equal(result.code, expectedCode, label + ' 的码不对：' + result.code);
    assert.equal(typeof result.message, 'string');
    assert.deepEqual(attemptsOf(userDataDir, 'p_base1234', 'frun-fail-1'), [], label + ' 不得留下 attempt 目录');
  }
});

test('fail-closed：run.json 登记失败时连刚建好的 attempt 目录一起清掉（不留幽灵候选）', (t) => {
  const userDataDir = tempDir(t, 'fail-meta');
  const original = workspace.recordAttempt;
  workspace.recordAttempt = () => ({ ok: false, code: 'WORKSPACE_IO_FAILED', message: '磁盘写入失败' });
  let result;
  try {
    result = baseCandidate.materializeBaseCandidate({
      userDataDir,
      projectId: 'p_base1234',
      runId: 'frun-fail-2',
    });
  } finally {
    workspace.recordAttempt = original;
  }
  assert.equal(result.ok, false);
  assert.equal(result.code, baseCandidate.CODES.METADATA_FAILED);
  assert.deepEqual(attemptsOf(userDataDir, 'p_base1234', 'frun-fail-2'), [], '失败后不得留 attempt 目录');
  const run = JSON.parse(fs.readFileSync(path.join(userDataDir, 'projects', 'p_base1234', 'frontend-runs', 'frun-fail-2', 'run.json'), 'utf8'));
  assert.deepEqual(run.attempts, [], '失败后 run.json 不得登记该 attempt');

  // 清理干净之后，下一次物化仍应从 attempt-1 开始（号不跳号、UI 不显示幽灵候选）
  const retry = baseCandidate.materializeBaseCandidate({ userDataDir, projectId: 'p_base1234', runId: 'frun-fail-2' });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.attempt, 1);
});

test('入参校验：userDataDir/projectId/runId/baseSrcDir 形态非法 → 结构化拒绝', (t) => {
  const userDataDir = tempDir(t, 'args');
  const cases = [
    [{ userDataDir: 'relative/dir', projectId: 'p_base1234' }, baseCandidate.CODES.INPUT_INVALID],
    [{ userDataDir, projectId: '' }, baseCandidate.CODES.INPUT_INVALID],
    [{ userDataDir, projectId: 'p_base1234', runId: 'not-a-run-id' }, baseCandidate.CODES.INPUT_INVALID],
    [{ userDataDir, projectId: 'p_base1234', baseSrcDir: 42 }, baseCandidate.CODES.INPUT_INVALID],
  ];
  for (const [payload, expected] of cases) {
    const result = baseCandidate.materializeBaseCandidate(payload);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.code, expected);
  }
});

/* ------------------------------------------------------------------ *
 * 4. 候选清单：静态资源对模型可见（服务端只能从 candidateFiles 知道有哪些图）
 * ------------------------------------------------------------------ */

test('候选清单：真源候选里 assets/** 出现在送服务端的清单中，且顺序是 目标页 → 组件 → assets → 其余', (t) => {
  const userDataDir = tempDir(t, 'list');
  const materialized = baseCandidate.materializeBaseCandidate({ userDataDir, projectId: 'p_base1234' });
  assert.equal(materialized.ok, true, JSON.stringify(materialized));
  const built = ipc.buildCodeLoopCandidateFiles({
    root: path.join(materialized.attemptDir, 'candidate'),
    pageIds: ['home', 'menu'],
  });
  assert.equal(built.ok, true);
  assert.ok(built.files.length <= 32, '不得超过契约 maxCandidateFiles=32，实际 ' + built.files.length);

  const paths = built.files.map((entry) => entry.path);
  assert.ok(paths.some((entry) => entry.startsWith('pages/home/')), '目标页文件必须进清单');
  assert.ok(paths.some((entry) => entry.startsWith('assets/')), 'assets 必须进清单（模型才知道有图）');
  assert.equal(built.counts.assetsIncluded, built.counts.assets, '真源里 assets 全部可见（未被截断）');

  // 顺序：目标页在前、assets 在「其余」之前
  const firstOther = paths.findIndex((entry) => !/^(?:pages\/|components\/|assets\/)/.test(entry));
  const lastAsset = paths.reduce((acc, entry, index) => (entry.startsWith('assets/') ? index : acc), -1);
  const firstAsset = paths.findIndex((entry) => entry.startsWith('assets/'));
  assert.ok(firstAsset >= 0);
  if (firstOther !== -1) assert.ok(lastAsset < firstOther, 'assets 必须排在「其余文件」之前');
  // 每个条目只有 path/bytes，不夹带正文
  for (const entry of built.files) {
    assert.deepEqual(Object.keys(entry).sort(), ['bytes', 'path']);
  }
});

test('候选清单：源码文件远多于上限时，assets 仍有固定席位（不会被静默丢光）', (t) => {
  const root = tempDir(t, 'crowd');
  // 80 个页面文件 + 5 张图，总文件数远超 32
  for (let index = 0; index < 80; index += 1) {
    const file = path.join(root, 'pages', 'home', 'page-' + index + '.wxml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<view>' + index + '</view>');
  }
  for (const name of ['a', 'b', 'c', 'd', 'e']) {
    const file = path.join(root, 'assets', 'tabbar', name + '.png');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'png-' + name);
  }
  const built = ipc.buildCodeLoopCandidateFiles({ root, pageIds: ['home'] });
  assert.equal(built.ok, true);
  assert.equal(built.files.length, 32);
  assert.equal(built.counts.assetsIncluded, 5, '被源码文件挤爆时 assets 仍必须全部进清单');
  assert.ok(built.files.some((entry) => entry.path.startsWith('pages/home/')), '目标页仍占优先席位');
});

test('候选清单：目标页引用到的组件排在 assets 之前（模型先看用得上的组件）', (t) => {
  const root = tempDir(t, 'comp');
  fs.mkdirSync(path.join(root, 'pages', 'home'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'pages', 'home', 'index.json'),
    JSON.stringify({ usingComponents: { 'cart-bar': '/components/cart-bar/index' } }),
  );
  fs.mkdirSync(path.join(root, 'components', 'cart-bar'), { recursive: true });
  fs.writeFileSync(path.join(root, 'components', 'cart-bar', 'index.wxml'), '<view class="cart"/>');
  fs.mkdirSync(path.join(root, 'components', 'poster-carousel'), { recursive: true });
  fs.writeFileSync(path.join(root, 'components', 'poster-carousel', 'index.wxml'), '<swiper/>');
  fs.mkdirSync(path.join(root, 'assets', 'tabbar'), { recursive: true });
  fs.writeFileSync(path.join(root, 'assets', 'tabbar', 'home.png'), 'png');

  const built = ipc.buildCodeLoopCandidateFiles({ root, pageIds: ['home'] });
  const paths = built.files.map((entry) => entry.path);
  const cartIndex = paths.indexOf('components/cart-bar/index.wxml');
  const assetIndex = paths.indexOf('assets/tabbar/home.png');
  assert.ok(cartIndex >= 0, '被引用的组件必须进清单');
  assert.ok(assetIndex > cartIndex, '组件排在 assets 之前');
  // 没被引用的组件只能靠剩余预算进来，必须排在 assets 之后
  const posterIndex = paths.indexOf('components/poster-carousel/index.wxml');
  if (posterIndex !== -1) assert.ok(posterIndex > assetIndex, '未引用的组件排在 assets 之后');
});

test('IPC base 模式：送服务端的 candidateFiles 里能看到 base 骨架的图片（模型不会以为没图）', async (t) => {
  let captured = null;
  const harness = channelHarness(t, {
    useProductionListFiles: true,
    transport: async (request) => {
      captured = request;
      return { ok: false, code: 'CODE_TURN_MODEL_UNAVAILABLE', message: '模型不可用' };
    },
  });
  const result = await harness.handler(trustedEvent(), { projectId: 'p_base1234', targetPages: ['home'] });
  assert.equal(result.ok, false);
  assert.ok(captured, '必须真的发了一轮 code-turn 请求');
  const files = Array.isArray(captured.candidateFiles) ? captured.candidateFiles : [];
  assert.ok(files.length > 0, 'candidateFiles 不能为空');
  const assetPaths = files.filter((entry) => entry.path.startsWith('assets/'));
  assert.ok(assetPaths.length > 0, '清单里必须有 base 骨架的真实图片路径');
  for (const entry of assetPaths) {
    assert.equal(typeof entry.bytes, 'number', '静态资源也要带字节数（只给 path/bytes，不给正文）');
    assert.equal(Object.keys(entry).sort().join(','), 'bytes,path');
  }
});

/* ------------------------------------------------------------------ *
 * 5. IPC：免 attempt 启动
 * ------------------------------------------------------------------ */
function stubCredentials() {
  return {
    getAuthorization: async () => ({ ok: true, authorization: 'Bearer ds_stub', expiresAt: null }),
    invalidate: () => {},
    describe: () => ({ hasToken: true, expiresAt: null, lastFailureCode: null }),
  };
}

/** 通道级夹具：真实 fs（真源物化真跑），只替掉模型/dry-run/微信。 */
function channelHarness(t, overrides) {
  const opts = overrides || {};
  const userDataDir = opts.userDataDir || tempDir(t, 'ipc');
  const dryRunImpl = opts.dryRunCandidate || (async () => ({
    ok: false,
    code: 'invalid',
    summary: 'wxml 编译失败',
    checks: [],
    issues: [{ code: 'invalid', path: 'pages/home/index.wxml', message: '标签未闭合' }],
  }));
  const verifyImpl = opts.verifyRuntimeCandidate || (async () => ({
    status: 'BLOCKED',
    code: 'wechat-tool-missing',
    summary: '微信开发者工具未安装',
    artifacts: { screenshots: [] },
    pages: [],
    interactions: [],
  }));
  const created = ipc.createFrontendReconstructIpc({
    userDataDir,
    enableCodeLoop: true,
    // 2026-12-07（B 方案）：code-edit 链路的 dry-run 已换成「工程自身校验」，
    // 不再走 reconstruct.dryRunCandidate（DSL 链路的 Composer 编排）。
    // 这里把 opts.dryRunCandidate 同时接到新注入点，保持既有夹具语义不变。
    codeEditDryRun: opts.dryRunCandidate || (async () => ({
      ok: false,
      code: 'invalid',
      summary: 'wxml 编译失败',
      checks: [],
      issues: [{ code: 'invalid', path: 'pages/home/index.wxml', message: '标签未闭合' }],
    })),
    codeLoopTransport: opts.transport || (async () => ({ ok: true, proposal: { operations: [{ op: 'write', path: 'pages/home/index.wxml', content: '<view class="hero">{{title}}</view>' }] } })),
    codeLoopDeps: {
      // useProductionListFiles: 让通道用真实清单（含 assets），验证「模型看得见图」
      ...(opts.useProductionListFiles
        ? {}
        : { listFiles: () => ({ ok: true, files: [{ path: 'pages/home/index.wxml', bytes: 40 }] }) }),
      applyEdit: async ({ proposal, attemptDir, round }) => {
        const target = path.join(attemptDir, 'candidate', 'pages', 'home', 'index.wxml');
        fs.writeFileSync(target, proposal.operations[0].content);
        return {
          ok: true,
          applied: true,
          rejected: [],
          files: [{ path: 'pages/home/index.wxml', op: 'write', action: 'written', bytes: 40 }],
          snapshot: { id: 'snap-' + round, snapshotDir: path.join(attemptDir, '.code-edit-snapshots', 'snap-' + round) },
          stats: { operations: 1, written: 1, deleted: 0, bytes: 40 },
        };
      },
      reproject: async ({ attemptDir, round }) => {
        const overlayDir = path.join(attemptDir, 'code-edit-overlays', 'overlay-' + round);
        return {
          ok: true,
          overlayDir,
          overlayRegistryRoot: overlayDir,
          assetRoots: [overlayDir],
          integrity: 'sha256:' + '0'.repeat(64),
        };
      },
      rollback: async ({ attemptDir }) => {
        const target = path.join(attemptDir, 'candidate', 'pages', 'home', 'index.wxml');
        if (fs.existsSync(target)) fs.unlinkSync(target);
        return { ok: true, restored: 1, removed: 0 };
      },
    },
    loadSettings: async () => ({ config: { apiBaseUrl: 'http://127.0.0.1:3999/api/v1' } }),
    credentials: stubCredentials(),
    fetchImpl: async () => ({ status: 500, text: async () => '{}' }),
    ...(opts.baseSrcDir ? { baseSrcDir: opts.baseSrcDir } : {}),
    reconstruct: Object.assign({}, defaultReconstruct, {
      workspace,
      dryRunCandidate: dryRunImpl,
      verifyRuntimeCandidate: verifyImpl,
    }),
  });
  return { userDataDir, handler: created.handlers[CHANNEL], state: created.state };
}

test('IPC base 模式：attempt 缺省即可起跑，返回体带 attempt/mode，start 全程只调用一次', async (t) => {
  const userDataDir = tempDir(t, 'ipc-base');
  let materializeCalls = 0;
  const original = baseCandidate.materializeBaseCandidate;
  baseCandidate.materializeBaseCandidate = (...args) => {
    materializeCalls += 1;
    return original(...args);
  };
  t.after(() => {
    baseCandidate.materializeBaseCandidate = original;
  });

  // 第 1 轮 dry-run 失败 → 第 2 轮才拿到可用补丁，正好覆盖「多轮只物化一次」
  let round = 0;
  const harness = channelHarness(t, {
    userDataDir,
    dryRunCandidate: async () => {
      round += 1;
      return round === 1
        ? { ok: false, code: 'invalid', summary: '编译失败', checks: [], issues: [{ code: 'invalid', path: 'pages/home/index.wxml', message: '标签未闭合' }] }
        : { ok: true, code: 'OK', summary: 'dry-run 通过', checks: [{ id: 'mini-check', status: 'pass' }], issues: [] };
    },
  });

  const result = await harness.handler(trustedEvent(), { projectId: 'p_base1234' });
  assert.equal(result.attempt, 1, '返回体必须带 attempt 供 UI 回填');
  assert.equal(result.mode, 'base');
  // 用户验收制：生成候选就返回，不再跑微信实时验收；脚本结论永远不当验收通过。
  assert.equal(result.status, 'NOT_RUN');
  assert.equal(result.candidateGenerated, true, '候选必须真的落盘');
  assert.equal(result.code, 'CODE_LOOP_PREVIEW_ONLY');
  assert.equal(result.ok, false, '脚本结果不得以 ok:true 交给 UI');
  assert.equal(result.rounds, 1, '预览模式一轮生成候选，不再做微信验证轮次');
  assert.equal(materializeCalls, 1, 'start 在一次运行里只能调用一次');

  // 真落到了 <userData>/projects/.../attempt-1/candidate
  const attempts = attemptsOf(userDataDir, 'p_base1234', result.runId || '');
  assert.ok(fs.existsSync(path.join(userDataDir, 'projects', 'p_base1234', 'frontend-runs')), '必须在私有工作区里物化');
  const runDirs = fs.readdirSync(path.join(userDataDir, 'projects', 'p_base1234', 'frontend-runs'));
  assert.equal(runDirs.length, 1, '一次运行只建一个 run 目录');
  const attemptDirs = attemptsOf(userDataDir, 'p_base1234', runDirs[0]);
  assert.deepEqual(attemptDirs, ['attempt-1']);
  assert.ok(Array.isArray(result.issues));
  assert.equal(typeof result.evidenceRelative, 'string');
  assert.doesNotMatch(JSON.stringify(result), /[A-Za-z]:[\\/]/, '返回体不得带绝对路径');
});

test('IPC payload：attempt:null/mode:base 允许；非法组合与未知键拒绝；projectId 归属不放松', async (t) => {
  const harness = channelHarness(t);
  const handler = harness.handler;
  const projectsRoot = path.join(harness.userDataDir, 'projects');

  // 先跑全部非法请求：一个都不许落盘
  const badMode = await handler(trustedEvent(), { projectId: 'p_base1234', mode: 'dsl' });
  assert.equal(badMode.code, ipc.CODES.PAYLOAD_INVALID);

  const baseWithAttempt = await handler(trustedEvent(), { projectId: 'p_base1234', attempt: 1, mode: 'base' });
  assert.equal(baseWithAttempt.code, ipc.CODES.PAYLOAD_INVALID);

  const attemptModeNoAttempt = await handler(trustedEvent(), { projectId: 'p_base1234', mode: 'attempt' });
  assert.equal(attemptModeNoAttempt.code, ipc.CODES.ATTEMPT_INVALID);

  const badAttempt = await handler(trustedEvent(), { projectId: 'p_base1234', attempt: '1' });
  assert.equal(badAttempt.code, ipc.CODES.ATTEMPT_INVALID);

  const unknownKey = await handler(trustedEvent(), { projectId: 'p_base1234', baseSrcDir: 'C:/evil' });
  assert.equal(unknownKey.code, ipc.CODES.PAYLOAD_INVALID, '渲染进程不得指定 base 源目录');

  const badProject = await handler(trustedEvent(), { projectId: '../escape' });
  assert.equal(badProject.code, ipc.CODES.WORKSPACE_INVALID, 'projectId 形态校验不得放松');

  assert.equal(fs.existsSync(projectsRoot), false, '被拒的请求不得物化候选');
  assert.equal(harness.state.getActive().runs.length, 0, '不得留下活动会话');

  // 然后才是合法的 attempt:null 显式 base 起跑
  const explicitNull = await handler(trustedEvent(), { projectId: 'p_base1234', attempt: null, mode: 'base' });
  assert.equal(explicitNull.mode, 'base');
  assert.equal(explicitNull.attempt, 1);
  assert.ok(fs.existsSync(path.join(projectsRoot, 'p_base1234')), '合法请求必须真的物化到私有工作区');
});

test('IPC attempt 模式回归：显式 attempt 仍走既有校验（不存在的 attempt 不会顺手物化）', async (t) => {
  const userDataDir = tempDir(t, 'ipc-attempt');
  const seeded = baseCandidate.materializeBaseCandidate({ userDataDir, projectId: 'p_base1234', runId: 'frun-seeded-1' });
  assert.equal(seeded.ok, true, JSON.stringify(seeded));
  const harness = channelHarness(t, { userDataDir });

  const missing = await harness.handler(trustedEvent(), {
    projectId: 'p_base1234',
    runId: 'frun-seeded-1',
    attempt: 7,
  });
  assert.equal(missing.code, ipc.CODES.ATTEMPT_MISSING);
  assert.deepEqual(attemptsOf(userDataDir, 'p_base1234', 'frun-seeded-1'), ['attempt-1'], '不得因为请求失败而多建 attempt');

  const existing = await harness.handler(trustedEvent(), {
    projectId: 'p_base1234',
    runId: 'frun-seeded-1',
    attempt: seeded.attempt,
    mode: 'attempt',
  });
  assert.equal(existing.attempt, 1);
  assert.equal(existing.mode, 'attempt');
  // 脚本结论永远不是验收通过：ok 恒为 false，status 也不会是 PASS。
  assert.equal(existing.ok, false);
  assert.notEqual(existing.status, 'PASS');
  assert.deepEqual(attemptsOf(userDataDir, 'p_base1234', 'frun-seeded-1'), ['attempt-1'], 'attempt 模式不得新建 attempt');
});
