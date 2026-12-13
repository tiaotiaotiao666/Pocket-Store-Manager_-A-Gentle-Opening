/*
 * 预览模式守卫（2026-12-07 用户要求：先看 AI 写出来的结果，暂不跑后续校验）。
 *
 * 必须钉住的三件事：
 *   1. 预览模式下补丁**真的落盘**（否则「看结果」是假的）；
 *   2. 终态如实为 NOT_RUN，**绝不写 PASS**（AGENTS.md：没跑微信真实运行时不得算验收）；
 *   3. 后续三步（投影/静态校验/微信验证/可观察项）**一次都不调用**。
 *
 * 以及反向：previewOnly 缺省或非 true 时，完整流程必须照跑（不能因为加了开关就改默认行为）。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const loop = require(path.join(REPO, 'desktop', 'frontend-reconstruct', 'code-loop.cjs'));

const CANDIDATE_RELATIVE = 'pages/home/index.wxml';
const NEW_CONTENT = '<view class="preview-marker">PREVIEW</view>\n';

function makeAttempt(t, tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `preview-${tag}-`));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  const attemptDir = path.join(root, 'attempt-1');
  const candidateDir = path.join(attemptDir, 'candidate');
  fs.mkdirSync(path.join(candidateDir, 'pages', 'home'), { recursive: true });
  fs.writeFileSync(path.join(candidateDir, 'app.json'), '{"pages":["pages/home/index"]}\n', 'utf8');
  fs.writeFileSync(path.join(candidateDir, 'app.js'), 'App({});\n', 'utf8');
  fs.writeFileSync(path.join(candidateDir, 'app.wxss'), 'page {}\n', 'utf8');
  fs.writeFileSync(path.join(candidateDir, CANDIDATE_RELATIVE), '<view>before</view>\n', 'utf8');
  fs.writeFileSync(path.join(candidateDir, 'pages', 'home', 'index.js'), 'Page({});\n', 'utf8');
  fs.writeFileSync(path.join(candidateDir, 'pages', 'home', 'index.json'), '{}\n', 'utf8');
  fs.writeFileSync(path.join(candidateDir, 'pages', 'home', 'index.wxss'), '.a{}\n', 'utf8');
  return { attemptDir, candidateDir };
}

/** 记录每个阶段被调用的次数。 */
function makeDeps(calls) {
  return {
    listFiles: () => ({ ok: true, files: [{ path: CANDIDATE_RELATIVE, bytes: 20, digest: 'sha256:' + 'a'.repeat(64) }] }),
    transport: async () => ({
      ok: true,
      proposal: {
        contractVersion: 'frontend-code-edit.v1',
        requestId: 'fr-preview-r1',
        baseTurn: 0,
        operations: [{ op: 'write', path: CANDIDATE_RELATIVE, content: NEW_CONTENT }],
        summary: 'preview',
        expectedChecks: [],
      },
    }),
    applyEdit: ({ attemptDir }) => {
      calls.apply += 1;
      fs.writeFileSync(path.join(attemptDir, 'candidate', CANDIDATE_RELATIVE), NEW_CONTENT, 'utf8');
      return {
        ok: true,
        applied: true,
        rejected: [],
        files: [{ path: CANDIDATE_RELATIVE, op: 'write', action: 'written', bytes: NEW_CONTENT.length }],
        snapshot: { id: 'snap-1', snapshotDir: path.join(attemptDir, '.code-edit-snapshots', 'snap-1') },
        stats: { operations: 1, written: 1, deleted: 0, bytes: NEW_CONTENT.length },
      };
    },
    rollback: () => { calls.rollback += 1; return { ok: true }; },
    // reproject 必须返回成功：投影失败时流程会立刻收尾（不会走到 dryRun），
    // 那样这条用例就测不到「完整流程必须跑静态校验」了。
    reproject: async ({ attemptDir, round }) => {
      calls.reproject += 1;
      const overlayDir = path.join(attemptDir, 'code-edit-overlays', 'overlay-' + round);
      return { ok: true, overlayDir, overlayRegistryRoot: overlayDir, assetRoots: [overlayDir], integrity: 'sha256:' + '0'.repeat(64) };
    },
    dryRun: async () => { calls.dryRun += 1; return { ok: false, code: 'SHOULD_NOT_RUN' }; },
    verify: async () => { calls.verify += 1; return { status: 'BLOCKED', code: 'SHOULD_NOT_RUN' }; },
    compare: async () => { calls.compare += 1; return { ok: false }; },
  };
}

test('预览模式：补丁真的落盘，终态 NOT_RUN（绝不 PASS），微信验证与可观察项不跑', async (t) => {
  const { attemptDir, candidateDir } = makeAttempt(t, 'on');
  const calls = { apply: 0, rollback: 0, reproject: 0, dryRun: 0, verify: 0, compare: 0 };

  const result = await loop.runCodeLoop({
    attemptDir,
    attempt: 1,
    maxRounds: 1,
    targetPages: ['home'],
    candidate: { id: 'cand-preview', version: '1.0.0' },
    previewOnly: true,
    ...makeDeps(calls),
  });

  assert.equal(calls.apply, 1, '补丁必须真的应用');
  assert.equal(
    fs.readFileSync(path.join(candidateDir, CANDIDATE_RELATIVE), 'utf8'),
    NEW_CONTENT,
    '候选文件里必须真的是 AI 写的新正文（否则「看结果」是假的）',
  );
  // 2026-12-07 变更：预览模式**要跑**投影刷新与静态校验（dryRun），
  // 因为采用链路（adoptCandidate）需要 dry-run 证据做静态门禁；
  // 只跳过微信真实验证与可观察项对照。
  assert.equal(calls.reproject, 1, '预览模式必须跑投影刷新（adopt 依赖 overlay）');
  assert.equal(calls.dryRun, 1, '预览模式必须跑静态校验（adopt 的静态门禁靠它）');
  assert.equal(calls.verify, 0, '预览模式不得跑微信真实验证');
  assert.equal(calls.compare, 0, '预览模式不得跑可观察项对照');
  assert.equal(calls.rollback, 0, '预览模式不得回滚（补丁要留着给用户看）');
  assert.equal(result.status, 'NOT_RUN', '预览模式终态必须如实为 NOT_RUN，实际：' + result.status);
  assert.notEqual(result.status, 'PASS', '预览模式绝不能写 PASS');
  assert.equal(result.code, loop.CODES.PREVIEW_ONLY);

  // 采用链路要的两份证据必须真的写盘。
  const dryEvidence = path.join(attemptDir, 'verification', 'dry-run', 'frontend-dry-run.json');
  const runtimeEvidence = path.join(attemptDir, 'verification', 'runtime', 'frontend-runtime.json');
  assert.ok(fs.existsSync(dryEvidence), '必须写候选记录（只读恢复用它）');
  assert.equal(JSON.parse(fs.readFileSync(dryEvidence, 'utf8')).ok, false, '候选记录不得把脚本验收写成通过');
  assert.ok(fs.existsSync(runtimeEvidence), '必须写 runtime 证据（adopt 的 latestRuntimeEvidence 读它）');
  const runtime = JSON.parse(fs.readFileSync(runtimeEvidence, 'utf8'));
  assert.equal(runtime.status, 'NOT_RUN', 'runtime 证据必须如实为 NOT_RUN（让 adopt 走 partialConfirmed）');
  assert.equal(runtime.previewOnly, true);
});

test('历史重放分支仍可运行；生产 IPC 已固定用户验收，不再进入这里', async (t) => {
  for (const [label, value] of [['缺省', undefined], ['false', false], ['字符串 true', 'true'], ['1', 1]]) {
    const { attemptDir } = makeAttempt(t, 'off-' + label);
    const calls = { apply: 0, rollback: 0, reproject: 0, dryRun: 0, verify: 0, compare: 0 };
    await loop.runCodeLoop({
      attemptDir,
      attempt: 1,
      maxRounds: 1,
      targetPages: ['home'],
      candidate: { id: 'cand-full', version: '1.0.0' },
      ...(value === undefined ? {} : { previewOnly: value }),
      ...makeDeps(calls),
    });
    // 完整流程必须真的跑到投影与静态校验（预览模式会跳过它们）。
    // dryRun 替身返回 ok:false 会让本轮提前结束，所以只断言走到它为止的两步。
    assert.equal(calls.reproject, 1, `${label}：必须跑投影刷新（默认行为不变）`);
    assert.equal(calls.dryRun, 1, `${label}：必须跑静态校验`);
    assert.equal(calls.rollback, 1, `${label}：非 PASS 终态必须回滚（预览模式才保留补丁）`);
  }
});

/* ------------------------------------------------------------------ *
 * 2026-12-14：模型必须看得见要改的页面（否则只能盲写 → 只敢追加 CSS）
 * ------------------------------------------------------------------ */

test('目标页源码随请求下发：目标页带 content，非目标文件只送路径与摘要', async (t) => {
  const { attemptDir } = makeAttempt(t, 'source');
  const calls = { apply: 0, rollback: 0, reproject: 0, dryRun: 0, verify: 0, compare: 0 };
  const deps = makeDeps(calls);
  const originalTransport = deps.transport;
  const sent = [];
  deps.listFiles = () => ({
    ok: true,
    files: [
      { path: 'pages/home/index.wxml', bytes: 20, digest: 'sha256:' + 'a'.repeat(64) },
      { path: 'pages/home/index.wxss', bytes: 6, digest: 'sha256:' + 'b'.repeat(64) },
      { path: 'pages/menu/index.wxml', bytes: 18, digest: 'sha256:' + 'c'.repeat(64) },
      { path: 'assets/logo.png', bytes: 1024 },
    ],
  });
  deps.transport = async (request) => {
    sent.push(JSON.parse(JSON.stringify(request)));
    return originalTransport();
  };

  await loop.runCodeLoop({
    attemptDir,
    attempt: 1,
    maxRounds: 1,
    targetPages: ['home'],
    candidate: { id: 'cand-source', version: '1.0.0' },
    previewOnly: true,
    ...deps,
  });

  assert.equal(sent.length, 1, '必须发出一次 code-turn');
  const byPath = new Map(sent[0].candidateFiles.map((file) => [file.path, file]));
  assert.equal(
    byPath.get('pages/home/index.wxml').content,
    '<view>before</view>\n',
    '目标页 WXML 必须带当前正文，否则模型只能盲写',
  );
  assert.equal(byPath.get('pages/home/index.wxss').content, '.a{}\n', '目标页 WXSS 同样要带正文');
  assert.equal(byPath.get('pages/menu/index.wxml').content, undefined, '非目标页不下发正文（省预算）');
  assert.equal(byPath.get('assets/logo.png').content, undefined, '二进制资源不下发正文');
  // wire 只认契约键：出现 content 之外的新键说明有人偷偷加字段。
  for (const file of sent[0].candidateFiles) {
    for (const key of Object.keys(file)) {
      assert.ok(['path', 'bytes', 'digest', 'summary', 'content'].includes(key), '未知 wire 键：' + key);
    }
  }
});

test('候选清单按目标页优先截断：页面文件不会被 components/ 挤掉（2026-12-14 真实盲写事故）', async (t) => {
  const { attemptDir } = makeAttempt(t, 'priority');
  const calls = { apply: 0, rollback: 0, reproject: 0, dryRun: 0, verify: 0, compare: 0 };
  const deps = makeDeps(calls);
  const originalTransport = deps.transport;
  const sent = [];
  // 模拟真实候选：components/ 一大堆，按字母序排在 pages/ 前面，清单上限 32。
  const components = Array.from({ length: 40 }, (_, index) => ({
    path: 'components/c' + String(index).padStart(2, '0') + '/index.wxml',
    bytes: 100,
  }));
  deps.listFiles = () => ({
    ok: true,
    files: [
      { path: 'app.json', bytes: 40 },
      ...components,
      { path: 'pages/home/index.wxml', bytes: 20, digest: 'sha256:' + 'a'.repeat(64) },
      { path: 'pages/menu/index.wxml', bytes: 18 },
    ],
  });
  deps.transport = async (request) => {
    sent.push(JSON.parse(JSON.stringify(request)));
    return originalTransport();
  };

  await loop.runCodeLoop({
    attemptDir,
    attempt: 1,
    maxRounds: 1,
    targetPages: ['home'],
    candidate: { id: 'cand-priority', version: '1.0.0' },
    previewOnly: true,
    ...deps,
  });

  const paths = sent[0].candidateFiles.map((file) => file.path);
  assert.equal(paths.length, 32, '清单条数必须走契约上限，实际：' + paths.length);
  assert.equal(paths[0], 'pages/home/index.wxml', '目标页必须排第一，实际：' + paths.slice(0, 3).join(', '));
  assert.equal(
    sent[0].candidateFiles[0].content,
    '<view>before</view>\n',
    '目标页排进清单后必须带正文，否则还是盲写',
  );
});

test('预览模式：第一轮只改了样式时再给一轮，第二轮真正重写页面结构', async (t) => {
  const { attemptDir, candidateDir } = makeAttempt(t, 'continue');
  const calls = { apply: 0, rollback: 0, reproject: 0, dryRun: 0, verify: 0, compare: 0 };
  const deps = makeDeps(calls);
  const sent = [];
  const STYLE_ONLY = '.hero{color:#f00}\n';
  const REDONE = '<view class="hero hero--rebuilt">REDONE</view>\n';

  deps.transport = async (request) => {
    sent.push(JSON.parse(JSON.stringify(request)));
    const operations = request.turn === 1
      ? [{ op: 'write', path: 'pages/home/index.wxss', content: STYLE_ONLY }]
      : [{ op: 'write', path: CANDIDATE_RELATIVE, content: REDONE }];
    return {
      ok: true,
      proposal: {
        contractVersion: 'frontend-code-edit.v1',
        requestId: 'fr-preview-continue-r' + request.turn,
        baseTurn: request.turn - 1,
        operations,
        summary: request.turn === 1 ? '只调样式' : '重写页面',
        expectedChecks: [],
      },
    };
  };
  deps.applyEdit = ({ attemptDir: dir, proposal }) => {
    calls.apply += 1;
    const files = proposal.operations.map((op) => {
      fs.writeFileSync(path.join(dir, 'candidate', op.path), op.content, 'utf8');
      return { path: op.path, op: op.op, action: 'written', bytes: op.content.length };
    });
    return {
      ok: true,
      applied: true,
      rejected: [],
      files,
      snapshot: { id: 'snap-' + calls.apply, snapshotDir: path.join(dir, '.code-edit-snapshots', 'snap-' + calls.apply) },
      stats: { operations: files.length, written: files.length, deleted: 0, bytes: 0 },
    };
  };

  const result = await loop.runCodeLoop({
    attemptDir,
    attempt: 1,
    // 默认 3 轮：这里给 2，验证「第一轮不算结构性 → 用掉第二轮后收工」。
    maxRounds: 2,
    targetPages: ['home'],
    candidate: { id: 'cand-continue', version: '1.0.0' },
    previewOnly: true,
    ...deps,
  });

  assert.equal(sent.length, 2, '第一轮只改样式时必须再要一轮，实际发了 ' + sent.length + ' 次');
  assert.equal(result.turns, 2);
  assert.match(sent[1].instructions, /上一轮只做了样式微调/, '第二轮必须把「重做版式」明确说出来');
  assert.equal(
    fs.readFileSync(path.join(candidateDir, CANDIDATE_RELATIVE), 'utf8'),
    REDONE,
    '第二轮要真的重写页面结构',
  );
  assert.equal(result.status, 'NOT_RUN', '仍然只是候选：终态不得写成 PASS');
  assert.equal(result.code, loop.CODES.PREVIEW_ONLY);

  // 逐轮证据里要能看出「第一轮不算结构性」这件事，否则事后无法解释为什么要跑第二轮。
  const roundOne = JSON.parse(fs.readFileSync(
    path.join(attemptDir, 'code-loop', 'round-1', 'round.json'),
    'utf8',
  ));
  assert.equal(roundOne.preview.step.structural, false);
  assert.equal(roundOne.status, 'NOT_RUN');
});
