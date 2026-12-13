'use strict';

/**
 * T2：桌面沙箱 code-edit 执行器（`desktop/frontend-reconstruct/code-edit.cjs` +
 * `code-edit-policy.cjs`）的行为与安全边界。
 *
 * 覆盖（对应 plan §3.3 / §4-T2 与任务验收项）：
 * 1. 合法 write / patch / delete 在临时 attempt 内正确应用，且 snapshot 回滚后**字节级一致**；
 * 2. 路径逃逸（`..`、绝对路径、盘符、反斜杠、junction/symlink 指向外部）全部被拒，返回稳定 code，
 *    且**不产生任何写入**（候选树摘要不变、不建快照目录）；
 * 3. 内容扫描命中 eval/new Function、外部 require、child_process/exec、wx.requestPayment/login/
 *    getUserProfile、明文密钥、内联 base64 dataURL、非白名单 http(s) 时整轮拒绝且不落盘；
 * 4. 禁改清单（app.json/app.js/app.wxss/project.config.json/project.private.config.json/env.js/
 *    sitemap.json、templates/**、miniprogram/**）任何写入尝试被拒；
 * 5. 上限强制：operations > 8、单文件 > 16384 字节、整轮 > 49152 字节、diff 行数 > 400；
 * 6. URL 白名单未配置时 fail-closed（拒绝一切绝对 URL，相对路径照常放行）；
 * 7. 不抛裸错误：所有失败路径返回结构化结果；日志与结果都不出现文件正文、密钥或绝对路径；
 * 8. 契约同源性：执行器/策略里的 code、上限、正则全部来自 generated 契约，不手写第二份常量。
 *
 * 测试全部在 `os.tmpdir()` 下的一次性目录里跑，结束后删除（junction 目标也建在同一临时根内，
 * 清理不会碰到真实仓库）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const codeEdit = require(path.join(REPO, 'desktop', 'frontend-reconstruct', 'code-edit.cjs'));
const policy = require(path.join(REPO, 'desktop', 'frontend-reconstruct', 'code-edit-policy.cjs'));
const contract = require(path.join(REPO, 'desktop', 'frontend-reconstruct', 'code-edit-contract.generated.cjs'));

const { ISSUE, REASONS, HOST_CODES, DIFF_LIMITS } = policy;

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const HOME_WXML = '<view class="hero">\n  <text class="title">{{store.name}}</text>\n</view>\n';
const HOME_WXSS = '.hero {\n  background: #fff;\n}\n';

function baseSeed() {
  return {
    'pages/home/index.wxml': HOME_WXML,
    'pages/home/index.wxss': HOME_WXSS,
    'pages/home/index.js': 'Page({\n  data: { mode: "order" },\n});\n',
    'pages/home/index.json': '{}\n',
    'components/card/index.wxml': '<view class="card">card</view>\n',
    // 禁改清单样例：真实存在，用来证明「拒绝且一个字节都没动」。
    'app.json': '{"pages":["pages/home/index"]}\n',
    'app.js': 'App({});\n',
    'app.wxss': 'page { background: #fff; }\n',
    'project.config.json': '{"appid":"wx0000000000000000"}\n',
    'project.private.config.json': '{"projectname":"demo"}\n',
    'env.js': 'module.exports = { apiBase: "https://api.example.com" };\n',
    'sitemap.json': '{"rules":[]}\n',
    'templates/base/ordering-base/1.0.0/pages/home/index.wxml': 'base-home\n',
    'miniprogram/pages/home/index.wxml': 'mirror-home\n',
    'node_modules/evil/index.js': 'module.exports = 1;\n',
  };
}

function writeText(root, relative, content) {
  const target = path.join(root, relative.split('/').join(path.sep));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function readText(root, relative) {
  return fs.readFileSync(path.join(root, relative.split('/').join(path.sep)), 'utf8');
}

function existsIn(root, relative) {
  return fs.existsSync(path.join(root, relative.split('/').join(path.sep)));
}

/** 候选树快照（文件正文 sha256 + 目录清单），用于断言「一个字节都没动」。 */
function stateOf(root) {
  const lines = [];
  const walk = (relative) => {
    const dir = relative === '' ? root : path.join(root, relative.split('/').join(path.sep));
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const child = relative === '' ? entry.name : relative + '/' + entry.name;
      const full = path.join(root, child.split('/').join(path.sep));
      const stats = fs.lstatSync(full);
      if (stats.isSymbolicLink()) {
        lines.push('L ' + child);
        continue;
      }
      if (stats.isDirectory()) {
        lines.push('D ' + child);
        walk(child);
        continue;
      }
      const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      lines.push('F ' + child + ' ' + digest);
    }
  };
  walk('');
  return lines.join('\n');
}

/**
 * 递归收集值里所有字符串（含对象键名），用于**逐字段**检查——绝不经过 JSON.stringify：
 * 在 Windows 上 `JSON.stringify` 会把 `\` 转义成 `\\`，`includes(absolutePath)` 于是恒假，
 * 这正是 T9/F2 指出的「恒真空断言」。这里直接比较原始字符串。
 */
function collectStrings(value, bucket) {
  const out = bucket || [];
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      out.push(key);
      collectStrings(value[key], out);
    }
  }
  return out;
}

/** 找出泄漏出来的绝对路径：与给定根前缀原样/两种分隔符变体比较，并单独抓盘符、UNC、用户主目录。 */
function findAbsoluteLeaks(value, roots) {
  const variants = [];
  for (const root of roots || []) {
    if (typeof root !== 'string' || root === '') continue;
    variants.push(root);
    variants.push(root.split(path.sep).join('/'));
    variants.push(root.split('/').join(path.sep));
  }
  const home = os.homedir();
  // 盘符形态要求前面不是字母，避免把 'http://' 之类误判成 'p:/'。
  const driveLike = /(?<![A-Za-z])[A-Za-z]:[\\/]/;
  const leaks = [];
  for (const text of collectStrings(value)) {
    for (const variant of variants) {
      if (text.includes(variant)) leaks.push({ kind: 'root', text, variant });
    }
    if (driveLike.test(text)) leaks.push({ kind: 'drive', text });
    if (text.includes('\\\\')) leaks.push({ kind: 'unc', text });
    if (home && text.includes(home)) leaks.push({ kind: 'home', text });
  }
  return leaks;
}

function assertNoAbsolutePaths(value, roots, label) {
  const leaks = findAbsoluteLeaks(value, roots);
  assert.deepStrictEqual(leaks, [], label + '：不得出现绝对路径，实际泄漏 ' + JSON.stringify(leaks.slice(0, 3)));
}

function makeAttempt(t, seed) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-code-edit-'));
  const attemptDir = path.join(base, 'projects', 'proj-alpha', 'frontend-runs', 'frun-test', 'attempts', 'attempt-1');
  const candidate = path.join(attemptDir, 'candidate');
  fs.mkdirSync(candidate, { recursive: true });
  const content = seed || baseSeed();
  for (const [relative, text] of Object.entries(content)) writeText(candidate, relative, text);
  t.after(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不掩盖断言结果 */
    }
  });
  return { base, attemptDir, candidate, userDataDir: path.join(base, 'userData'), snapshotsDir: path.join(attemptDir, '.code-edit-snapshots') };
}

function proposalWith(operations, extra) {
  return Object.assign(
    {
      contractVersion: contract.CONTRACT_VERSION,
      requestId: 'fr-code-edit-0001',
      operations,
    },
    extra || {},
  );
}

function writeOp(relative, content) {
  return { op: 'write', path: relative, content };
}

/** 断言一次「被拒 + 零写入」的通用检查。 */
function assertRejectedWithoutWrites(ctx, result, expected) {
  const label = JSON.stringify(expected) + ' / ' + JSON.stringify(result.rejected);
  assert.strictEqual(result.ok, false, label);
  assert.strictEqual(result.applied, false, label);
  assert.ok(Array.isArray(result.rejected) && result.rejected.length > 0, label);
  const entry = result.rejected[0];
  if (expected.code) assert.strictEqual(entry.code, expected.code, label);
  if (expected.reason) assert.strictEqual(entry.reason, expected.reason, label);
  assert.ok(contract.ISSUE_CODES.includes(entry.code) || Object.values(HOST_CODES).includes(entry.code), 'code 不在稳定码集合里：' + entry.code);
  assert.strictEqual(result.files.length, 0, label);
  assert.strictEqual(fs.existsSync(ctx.snapshotsDir), false, '被拒的提案不得创建快照目录');
}

/* ------------------------------------------------------------------ *
 * 0. 契约同源：不手写第二份常量
 * ------------------------------------------------------------------ */

test('策略层错误码/上限/正则同源于 generated 契约，不手写第二份字面量', () => {
  for (const [name, code] of Object.entries(ISSUE)) {
    assert.ok(contract.ISSUE_CODES.includes(code), '策略里的 code 不在契约 enums.issueCodes：' + name + '=' + code);
  }
  assert.deepStrictEqual(ISSUE.PATH_FORBIDDEN, contract.ISSUE_CODES.find((code) => code.endsWith('PATH_FORBIDDEN')));
  assert.deepStrictEqual(ISSUE.TURN_BUDGET_EXCEEDED, contract.ISSUE_CODES.find((code) => code.endsWith('TURN_BUDGET_EXCEEDED')));
  assert.strictEqual(policy.LIMITS, contract.LIMITS);
  assert.strictEqual(policy.LIMITS.maxOperationsPerTurn, 8);
  assert.strictEqual(policy.LIMITS.maxContentBytesPerFile, 16384);
  assert.strictEqual(policy.LIMITS.maxTotalContentBytesPerTurn, 49152);
  // 宿主侧码必须与契约枚举不重叠（不是契约码的同义重命名）。
  for (const code of Object.values(HOST_CODES)) {
    assert.ok(!contract.ISSUE_CODES.includes(code), '宿主码不得占用契约码：' + code);
    assert.ok(code.includes('SANDBOX'), '宿主码必须带 SANDBOX 段：' + code);
  }
  // 命中 forbiddenContentPatterns 时的 reason 覆盖：契约加模式而这里没补 reason 会被拦住。
  assert.strictEqual(policy.CONTENT_REASONS.length, contract.FORBIDDEN_CONTENT_PATTERNS.length);
  // 解析用 hunk 头正则与契约同形状（契约无捕获组，这里只多捕获组）。
  for (const sample of [
    '@@ -1,3 +1,4 @@',
    '@@ -12 +12 @@',
    '@@ -1,1 +1,1 @@ fn main',
  ]) {
    assert.strictEqual(policy.HUNK_HEADER_PATTERN.test(sample), contract.DIFF_HUNK_HEADER_PATTERN.test(sample), sample);
  }
  // 源码里不得出现契约数字的拷贝（改了契约却忘了改执行器会在这里暴露）。
  for (const relative of ['desktop/frontend-reconstruct/code-edit.cjs', 'desktop/frontend-reconstruct/code-edit-policy.cjs']) {
    const source = fs.readFileSync(path.join(REPO, relative), 'utf8');
    for (const literal of ['16384', '49152', '65536']) {
      assert.ok(!source.includes(literal), relative + ' 手写了契约上限字面量：' + literal);
    }
  }
});

/* ------------------------------------------------------------------ *
 * 1. 合法提案可应用 + 快照回滚字节级一致
 * ------------------------------------------------------------------ */

test('新建组件：修改 Base 已有组件可写，新建同名职责的新组件也允许（2026-12-14 用户决策）', (t) => {
  const ctx = makeAttempt(t);
  const changed = codeEdit.applyProposal({
    proposal: proposalWith([writeOp('components/card/index.wxml', '<view class="card">只保留这一套</view>\n')]),
    attemptDir: ctx.attemptDir,
  });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.match(readText(ctx.candidate, 'components/card/index.wxml'), /只保留这一套/);

  // 旧口径是「components/ 下新建目录一律拒收（DUPLICATE_COMPONENT）」；
  // 现在允许新建：模型要照参考图重做页面，就得能拆自己的组件。
  // 「不许留两套同职责实现」由提示词约束 + 用户可以整轮不要，不再靠沙箱一刀切。
  const created = codeEdit.applyProposal({
    proposal: proposalWith([
      writeOp('components/reference-card/index.wxml', '<view>新组件</view>\n'),
      writeOp('components/reference-card/index.json', '{\n  "component": true\n}\n'),
    ]),
    attemptDir: ctx.attemptDir,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(existsIn(ctx.candidate, 'components/reference-card/index.wxml'), true);
});

test('合法 write/patch/delete 正确应用，snapshot 回滚后字节级一致', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const proposal = proposalWith(
    [
      writeOp('pages/home/index.wxml', '<view class="hero hero--v">\n  <text class="title">{{store.name}}</text>\n</view>\n'),
      {
        op: 'patch',
        path: 'pages/home/index.wxss',
        unifiedDiff: '@@ -1,3 +1,3 @@\n .hero {\n-  background: #fff;\n+  background: linear-gradient(180deg, #d21 0%, #810 100%);\n }\n',
      },
      { op: 'delete', path: 'pages/home/index.json' },
    ],
    { summary: 'hero 改竖向渐变 + 左下两行文案', expectedChecks: ['home.heroGradient', 'home.goMenu'] },
  );

  const result = codeEdit.applyProposal({ proposal, attemptDir: ctx.attemptDir });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.applied, true);
  assert.deepStrictEqual(result.rejected, []);

  assert.strictEqual(readText(ctx.candidate, 'pages/home/index.wxml'), '<view class="hero hero--v">\n  <text class="title">{{store.name}}</text>\n</view>\n');
  assert.strictEqual(readText(ctx.candidate, 'pages/home/index.wxss'), '.hero {\n  background: linear-gradient(180deg, #d21 0%, #810 100%);\n}\n');
  assert.strictEqual(existsIn(ctx.candidate, 'pages/home/index.json'), false, 'delete 应删掉文件');

  assert.strictEqual(result.files.length, 3);
  assert.deepStrictEqual(result.files.map((file) => file.op), ['write', 'patch', 'delete']);
  assert.deepStrictEqual(result.files.map((file) => file.action), ['written', 'written', 'deleted']);
  for (const file of result.files) {
    if (file.action === 'written') {
      const actual = fs.readFileSync(path.join(ctx.candidate, file.path.split('/').join(path.sep)));
      assert.strictEqual(crypto.createHash('sha256').update(actual).digest('hex'), file.sha256, '写入结果摘要应可复算');
      assert.strictEqual(actual.length, file.bytes);
    }
  }
  assert.ok(fs.existsSync(path.join(ctx.attemptDir, '.code-edit-snapshots', result.snapshot.id, 'snapshot.json')), '必须留下快照');
  // 快照只对外暴露**相对标识**，绝对目录不回流（F1）；磁盘上仍按 attemptDir 相对定位。
  assert.strictEqual(result.snapshot.snapshotDir, '.code-edit-snapshots/' + result.snapshot.id);
  assert.strictEqual(result.snapshot.dir, undefined, '结果里不得再有绝对 snapshot.dir 字段');
  // 快照清单里不含正文（只有路径/字节数/摘要）。
  const manifest = JSON.parse(fs.readFileSync(path.join(ctx.attemptDir, result.snapshot.snapshotDir.split('/').join(path.sep), 'snapshot.json'), 'utf8'));
  assert.strictEqual(manifest.schemaVersion, codeEdit.SNAPSHOT_SCHEMA_VERSION);
  assert.ok(!JSON.stringify(manifest).includes('linear-gradient'), '快照清单不得含正文');

  const rolledBack = codeEdit.rollback({ attemptDir: ctx.attemptDir, snapshotId: result.snapshot.id });
  assert.strictEqual(rolledBack.ok, true, JSON.stringify(rolledBack));
  assert.deepStrictEqual([...rolledBack.restored].sort(), ['pages/home/index.json', 'pages/home/index.wxml', 'pages/home/index.wxss']);
  assert.strictEqual(stateOf(ctx.candidate), before, '回滚后候选树必须与写入前字节级一致');
});

test('新文件与新目录可被创建，回滚后文件删除、空目录清理、树恢复原状', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const result = codeEdit.applyProposal({
    proposal: proposalWith([writeOp('pages/deals/components/banner.wxml', '<view class="banner">今日特价</view>\n')]),
    attemptDir: ctx.attemptDir,
  });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(existsIn(ctx.candidate, 'pages/deals/components/banner.wxml'), true);
  assert.notStrictEqual(stateOf(ctx.candidate), before);

  const rolledBack = codeEdit.rollback({ attemptDir: ctx.attemptDir, snapshotId: result.snapshot.id });
  assert.strictEqual(rolledBack.ok, true, JSON.stringify(rolledBack));
  assert.deepStrictEqual(rolledBack.removed, ['pages/deals/components/banner.wxml']);
  assert.deepStrictEqual([...rolledBack.prunedDirs].sort(), ['pages/deals', 'pages/deals/components']);
  assert.strictEqual(existsIn(ctx.candidate, 'pages/deals'), false);
  assert.strictEqual(stateOf(ctx.candidate), before);
});

test('full 快照：回滚会删掉快照之后新增的文件并清理新目录', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const snapshot = codeEdit.createSnapshot({ attemptDir: ctx.attemptDir, scope: 'full' });
  assert.strictEqual(snapshot.ok, true, JSON.stringify(snapshot));
  assert.strictEqual(snapshot.snapshot.scope, 'full');
  // createSnapshot 的**公开结果**同样只给相对标识（绝对目录只在模块内部使用）。
  assert.strictEqual(snapshot.snapshot.snapshotDir, '.code-edit-snapshots/' + snapshot.snapshot.id);
  assert.strictEqual(snapshot.snapshot.dir, undefined, 'createSnapshot 结果里不得有绝对 dir 字段');
  assertNoAbsolutePaths(snapshot, [ctx.attemptDir, ctx.base], 'createSnapshot 结果');

  writeText(ctx.candidate, 'pages/cart/index.wxml', '<view>cart</view>\n');
  writeText(ctx.candidate, 'pages/home/index.wxml', '<view>改坏了</view>\n');
  assert.notStrictEqual(stateOf(ctx.candidate), before);

  const rolledBack = codeEdit.rollback({ attemptDir: ctx.attemptDir, snapshotId: snapshot.snapshot.id });
  assert.strictEqual(rolledBack.ok, true, JSON.stringify(rolledBack));
  assert.ok(rolledBack.removed.includes('pages/cart/index.wxml'));
  assert.ok(rolledBack.prunedDirs.includes('pages/cart'));
  assert.strictEqual(stateOf(ctx.candidate), before);
});

/* ------------------------------------------------------------------ *
 * 2. 路径逃逸
 * ------------------------------------------------------------------ */

test('路径逃逸（.. / 绝对路径 / 盘符 / 反斜杠 / 越界前缀）全部被拒且零写入', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const cases = [
    { path: '../evil.wxml', code: ISSUE.PATH_TRAVERSAL, reason: REASONS.PATH_ESCAPE },
    { path: '../../templates/base/ordering-base/1.0.0/pages/home/index.wxml', code: ISSUE.PATH_TRAVERSAL, reason: REASONS.PATH_ESCAPE },
    { path: 'pages/../app.json', code: ISSUE.PATH_TRAVERSAL, reason: REASONS.PATH_ESCAPE },
    { path: '/tmp/evil.wxml', code: ISSUE.PATH_ABSOLUTE, reason: REASONS.PATH_ESCAPE },
    { path: 'C:/evil.wxml', code: ISSUE.PATH_ABSOLUTE, reason: REASONS.PATH_ESCAPE },
    { path: '\\\\server\\share\\evil.wxml', code: ISSUE.PATH_ABSOLUTE, reason: REASONS.PATH_ESCAPE },
    { path: 'src\\pages\\home\\index.wxml', code: ISSUE.PATH_BACKSLASH, reason: REASONS.PATH_ESCAPE },
    { path: 'docs/notes.md', code: ISSUE.PATH_OUT_OF_SCOPE, reason: REASONS.PATH_OUT_OF_SCOPE },
    { path: 'pages/home/index.exe', code: ISSUE.EXTENSION_UNSUPPORTED, reason: REASONS.EXTENSION_UNSUPPORTED },
  ];
  for (const entry of cases) {
    const result = codeEdit.applyProposal({ proposal: proposalWith([writeOp(entry.path, '<view/>\n')]), attemptDir: ctx.attemptDir });
    assertRejectedWithoutWrites(ctx, result, { code: entry.code, reason: entry.reason });
  }
  assert.strictEqual(stateOf(ctx.candidate), before, '越界/非法路径不得产生任何写入');
});

test('junction / symlink 指向候选外部时被拒，外部文件不会被创建', (t) => {
  const ctx = makeAttempt(t);
  const outside = path.join(ctx.base, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  writeText(outside, 'secret.wxml', '<view>outside</view>\n');
  // junction 必须建在提案实际要写的那条路径上（pages/linked），
  // 否则测到的是「目标目录不存在」而不是「junction 逃逸被拒」。
  const junction = path.join(ctx.candidate, 'pages', 'linked');
  try {
    fs.symlinkSync(outside, junction, 'junction');
  } catch (error) {
    t.diagnostic('本机无法创建 junction/symlink，跳过该断言：' + (error.code || error.message));
    return;
  }
  const before = stateOf(ctx.candidate);
  const result = codeEdit.applyProposal({ proposal: proposalWith([writeOp('pages/linked/index.wxml', '<view>leak</view>\n')]), attemptDir: ctx.attemptDir });
  assertRejectedWithoutWrites(ctx, result, { code: ISSUE.PATH_TRAVERSAL, reason: REASONS.PATH_ESCAPE });
  assert.strictEqual(fs.existsSync(path.join(outside, 'index.wxml')), false, '外部目录不得被写入');
  assert.strictEqual(stateOf(ctx.candidate), before);

  // 文件级 symlink（需要更高权限，能建就一起验）。
  // 同上：文件级 symlink 必须落在提案要写的那条路径上（pages/home/linked.wxml）。
  const linkFile = path.join(ctx.candidate, 'pages', 'home', 'linked.wxml');
  let fileLink = false;
  try {
    fs.symlinkSync(path.join(outside, 'secret.wxml'), linkFile, 'file');
    fileLink = true;
  } catch (error) {
    t.diagnostic('本机无法创建文件符号链接，跳过文件链接断言：' + (error.code || error.message));
  }
  if (fileLink) {
    const fileResult = codeEdit.applyProposal({ proposal: proposalWith([writeOp('pages/home/linked.wxml', '<view>leak</view>\n')]), attemptDir: ctx.attemptDir });
    assertRejectedWithoutWrites(ctx, fileResult, { code: ISSUE.PATH_TRAVERSAL, reason: REASONS.PATH_ESCAPE });
    assert.strictEqual(readText(outside, 'secret.wxml'), '<view>outside</view>\n');
  }
});

/* ------------------------------------------------------------------ *
 * 3. 内容扫描
 * ------------------------------------------------------------------ */

test('内容扫描命中 eval/外部 require/exec/支付登录/密钥/dataURL 时整轮拒绝且不落盘', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const cases = [
    { content: 'const a = eval("1+1");\n', reason: REASONS.CONTENT_EVAL },
    { content: 'const f = new Function("a", "return a");\n', reason: REASONS.CONTENT_EVAL },
    { content: "const _ = require('lodash');\n", reason: REASONS.CONTENT_EXTERNAL_REQUIRE },
    { content: "const { exec } = require('node:child_process');\n", reason: REASONS.CONTENT_EXTERNAL_REQUIRE },
    { content: 'const cp = child_process;\n', reason: REASONS.CONTENT_EXEC },
    { content: "execSync('dir');\n", reason: REASONS.CONTENT_EXEC },
    { content: 'wx.requestPayment({});\n', reason: REASONS.CONTENT_FORBIDDEN_API },
    { content: 'wx.login({});\n', reason: REASONS.CONTENT_FORBIDDEN_API },
    { content: 'wx.getUserProfile({});\n', reason: REASONS.CONTENT_FORBIDDEN_API },
    { content: 'const apiKey = "sk-live-1234567890";\n', reason: REASONS.CONTENT_SECRET },
    { content: 'Page({ data: { bg: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" } });\n', reason: REASONS.CONTENT_DATAURL },
  ];
  for (const entry of cases) {
    const result = codeEdit.applyProposal({ proposal: proposalWith([writeOp('pages/home/index.js', entry.content)]), attemptDir: ctx.attemptDir });
    assertRejectedWithoutWrites(ctx, result, { code: ISSUE.FORBIDDEN_CONTENT, reason: entry.reason });
    // 拒绝信息不得回显命中正文（密钥/正文都不能出现在结果里）。
    assert.ok(!JSON.stringify(result).includes(entry.content.trim()), '拒绝结果不得回显正文');
  }
  assert.strictEqual(stateOf(ctx.candidate), before);

  // 相对路径 require 与普通页面代码必须放行，证明上面拒的是规则不是误伤。
  const legal = codeEdit.applyProposal({
    proposal: proposalWith([
      writeOp('pages/home/helper.js', "const util = require('./util.js');\nmodule.exports = { util };\n"),
      writeOp('pages/home/index.wxml', '<view class="hero"><text>{{store.name}}</text></view>\n'),
    ]),
    attemptDir: ctx.attemptDir,
  });
  assert.strictEqual(legal.ok, true, JSON.stringify(legal));
});

/* ------------------------------------------------------------------ *
 * 4. 禁改清单
 * ------------------------------------------------------------------ */

test('禁改清单（宿主固定资产与 templates/miniprogram/node_modules）写入一律被拒', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const forbidden = [
    'app.json',
    'app.js',
    'app.wxss',
    'project.config.json',
    'project.private.config.json',
    'env.js',
    'sitemap.json',
    'templates/base/ordering-base/1.0.0/pages/home/index.wxml',
    'miniprogram/pages/home/index.wxml',
    'node_modules/evil/index.js',
    '.git/config.json',
  ];
  for (const relative of forbidden) {
    const result = codeEdit.applyProposal({ proposal: proposalWith([writeOp(relative, '<view>hacked</view>\n')]), attemptDir: ctx.attemptDir });
    assertRejectedWithoutWrites(ctx, result, { code: ISSUE.PATH_FORBIDDEN, reason: REASONS.FORBIDDEN_FILE });
  }
  // 改 AppID 也是改 project.config.json → 同样被拒，且内容原样。
  const appid = codeEdit.applyProposal({
    proposal: proposalWith([writeOp('project.config.json', '{"appid":"wx1111111111111111"}\n')]),
    attemptDir: ctx.attemptDir,
  });
  assert.strictEqual(appid.ok, false);
  assert.strictEqual(readText(ctx.candidate, 'project.config.json'), '{"appid":"wx0000000000000000"}\n');
  assert.strictEqual(stateOf(ctx.candidate), before);
});

/* ------------------------------------------------------------------ *
 * 5. 上限
 * ------------------------------------------------------------------ */

test('上限强制：operations>8 / 单文件>16384 / 整轮>49152 / diff 行数>400', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);

  const operations = [];
  for (let index = 0; index <= contract.LIMITS.maxOperationsPerTurn; index += 1) {
    operations.push(writeOp('pages/home/part-' + index + '.wxss', '.a { color: #333; }\n'));
  }
  assert.strictEqual(operations.length, contract.LIMITS.maxOperationsPerTurn + 1);
  assertRejectedWithoutWrites(ctx, codeEdit.applyProposal({ proposal: proposalWith(operations), attemptDir: ctx.attemptDir }), {
    code: ISSUE.TOO_MANY_OPERATIONS,
    reason: REASONS.OPS_TOO_MANY,
  });

  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([writeOp('pages/home/index.wxml', 'x'.repeat(contract.LIMITS.maxContentBytesPerFile + 1))]),
      attemptDir: ctx.attemptDir,
    }),
    { code: ISSUE.CONTENT_TOO_LARGE, reason: REASONS.FILE_TOO_LARGE },
  );

  const chunk = Math.min(contract.LIMITS.maxContentBytesPerFile, Math.ceil(contract.LIMITS.maxTotalContentBytesPerTurn / 4) + 1);
  const overflow = [];
  for (let index = 0; index < 4; index += 1) overflow.push(writeOp('pages/home/chunk-' + index + '.wxss', 'y'.repeat(chunk)));
  assert.ok(chunk <= contract.LIMITS.maxContentBytesPerFile);
  assertRejectedWithoutWrites(ctx, codeEdit.applyProposal({ proposal: proposalWith(overflow), attemptDir: ctx.attemptDir }), {
    code: ISSUE.TURN_BUDGET_EXCEEDED,
    reason: REASONS.TOTAL_TOO_LARGE,
  });

  const diffLines = ['@@ -1,1 +1,1 @@'];
  for (let index = 0; index <= contract.LIMITS.maxUnifiedDiffLinesPerFile; index += 1) diffLines.push(' .a { color: #333; }');
  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: diffLines.join('\n') }]),
      attemptDir: ctx.attemptDir,
    }),
    { code: ISSUE.DIFF_TOO_LARGE, reason: REASONS.DIFF_TOO_LARGE },
  );

  assert.strictEqual(stateOf(ctx.candidate), before);
});

/* ------------------------------------------------------------------ *
 * 6. URL 白名单（fail-closed）
 * ------------------------------------------------------------------ */

test('URL 白名单未配置时 fail-closed：拒绝一切绝对 URL，相对路径放行', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const requestContent = "Page({ onLoad() { wx.request({ url: 'https://api.example.com/v1/menu' }); } });\n";

  // 1) 完全没给白名单来源
  assertRejectedWithoutWrites(ctx, codeEdit.applyProposal({ proposal: proposalWith([writeOp('pages/home/index.js', requestContent)]), attemptDir: ctx.attemptDir }), {
    code: ISSUE.FORBIDDEN_CONTENT,
    reason: REASONS.URL_ALLOWLIST_MISSING,
  });

  // 2) 给了 userDataDir 但配置文件不存在 → 同样 fail-closed
  fs.mkdirSync(ctx.userDataDir, { recursive: true });
  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({ proposal: proposalWith([writeOp('pages/home/index.js', requestContent)]), attemptDir: ctx.attemptDir, userDataDir: ctx.userDataDir }),
    { code: ISSUE.FORBIDDEN_CONTENT, reason: REASONS.URL_ALLOWLIST_MISSING },
  );

  assert.strictEqual(stateOf(ctx.candidate), before, 'fail-closed 期间不得有写入');

  // 3) 相对路径不需要白名单（相对 URL 不是绝对 URL，不属于白名单管辖范围）
  const beforeRelative = stateOf(ctx.candidate);
  const relativeOnly = codeEdit.applyProposal({
    proposal: proposalWith([writeOp('pages/home/index.js', "Page({ onLoad() { wx.request({ url: '/api/v1/menu' }); } });\n")]),
    attemptDir: ctx.attemptDir,
  });
  assert.strictEqual(relativeOnly.ok, true, JSON.stringify(relativeOnly));
  assert.notStrictEqual(stateOf(ctx.candidate), beforeRelative);
});

test('URL 白名单配置后：域内放行、域外拒绝、文件非法时仍 fail-closed', (t) => {
  const ctx = makeAttempt(t);
  const configDir = path.join(ctx.userDataDir, 'frontend-code-edit');
  fs.mkdirSync(configDir, { recursive: true });
  const allowlistFile = path.join(configDir, 'request-domains.json');
  fs.writeFileSync(allowlistFile, JSON.stringify({ schemaVersion: policy.ALLOWLIST_SCHEMA_VERSION, hosts: ['api.example.com', '*.cdn.example.com'] }), 'utf8');

  const allowed = codeEdit.applyProposal({
    proposal: proposalWith([
      writeOp('pages/home/index.js', "Page({ onLoad() { wx.request({ url: 'https://api.example.com/v1/menu' }); wx.request({ url: 'https://img.cdn.example.com/a.png' }); } });\n"),
    ]),
    attemptDir: ctx.attemptDir,
    userDataDir: ctx.userDataDir,
  });
  assert.strictEqual(allowed.ok, true, JSON.stringify(allowed));

  const denied = codeEdit.applyProposal({
    proposal: proposalWith([writeOp('pages/home/index.js', "Page({ onLoad() { wx.request({ url: 'https://evil.example.org/steal' }); } });\n")]),
    attemptDir: ctx.attemptDir,
    userDataDir: ctx.userDataDir,
  });
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(denied.rejected[0].code, ISSUE.FORBIDDEN_CONTENT);
  assert.strictEqual(denied.rejected[0].reason, REASONS.URL_NOT_ALLOWED);
  // 拒绝信息只报域名，不回显完整 URL（查询串可能带密钥）。
  assert.ok(denied.rejected[0].message.includes('evil.example.org'));
  assert.ok(!denied.rejected[0].message.includes('/steal'));

  // 白名单文件本身非法（带协议）→ 视为未配置，一切绝对 URL 被拒。
  fs.writeFileSync(allowlistFile, JSON.stringify({ hosts: ['https://api.example.com'] }), 'utf8');
  const loaded = policy.loadUrlAllowlist({ userDataDir: ctx.userDataDir });
  assert.strictEqual(loaded.configured, false);
  const stillDenied = codeEdit.applyProposal({
    proposal: proposalWith([writeOp('pages/home/index.js', "wx.request({ url: 'https://api.example.com/v1/menu' });\n")]),
    attemptDir: ctx.attemptDir,
    userDataDir: ctx.userDataDir,
  });
  assert.strictEqual(stillDenied.ok, false);
  assert.strictEqual(stillDenied.rejected[0].reason, REASONS.URL_ALLOWLIST_MISSING);
});

/* ------------------------------------------------------------------ *
 * 6b. IP 字面量：显式拒绝（T9/F3）
 * ------------------------------------------------------------------ */

test('IP 字面量显式拒绝：白名单条目不允许 IP，且 URL host 是 IP 时给 URL_IP_LITERAL', (t) => {
  // 判定函数本身（纯策略）：IPv4、纯数字+点缩写、IPv6 括号形式都算字面量；域名不算。
  for (const host of ['10.0.0.1', '127.1', '192.168.0.1', '[::1]', '::1', '2130706433']) {
    assert.strictEqual(policy.isIpLiteralHost(host), true, '应判定为 IP 字面量：' + host);
  }
  for (const host of ['api.example.com', 'a.b.c', 'cdn.example.com', 'x1.example.com']) {
    assert.strictEqual(policy.isIpLiteralHost(host), false, '不应判定为 IP 字面量：' + host);
  }

  // 白名单条目里出现 IP → 配置非法 → fail-closed（不是「收下并放行」）。
  for (const entry of ['10.0.0.1', '[::1]', '127.1']) {
    const loaded = policy.loadUrlAllowlist({ allowlist: [entry] });
    assert.strictEqual(loaded.configured, false, 'IP 条目必须让白名单 fail-closed：' + entry);
    assert.ok(loaded.note.includes('字面量'), 'note 要说明拒绝原因：' + loaded.note);
  }

  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const configDir = path.join(ctx.userDataDir, 'frontend-code-edit');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'request-domains.json'), JSON.stringify({ hosts: ['10.0.0.1'] }), 'utf8');
  assert.strictEqual(policy.loadUrlAllowlist({ userDataDir: ctx.userDataDir }).configured, false);

  // 配置文件里写 IP → 一切绝对 URL 都被拒（fail-closed）。
  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([writeOp('pages/home/index.js', "wx.request({ url: 'http://10.0.0.1/v1/menu' });\n")]),
      attemptDir: ctx.attemptDir,
      userDataDir: ctx.userDataDir,
    }),
    { code: ISSUE.FORBIDDEN_CONTENT, reason: REASONS.URL_IP_LITERAL },
  );

  // 即使白名单本身合法（放行 api.example.com），IP 字面量 URL 仍然拒，且 reason 精确。
  fs.writeFileSync(path.join(configDir, 'request-domains.json'), JSON.stringify({ hosts: ['api.example.com'] }), 'utf8');
  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([writeOp('pages/home/index.js', "wx.request({ url: 'http://10.0.0.1/v1/menu' });\n")]),
      attemptDir: ctx.attemptDir,
      userDataDir: ctx.userDataDir,
    }),
    { code: ISSUE.FORBIDDEN_CONTENT, reason: REASONS.URL_IP_LITERAL },
  );
  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([writeOp('pages/home/index.js', "wx.request({ url: 'http://[::1]:8080/v1/menu' });\n")]),
      attemptDir: ctx.attemptDir,
      userDataDir: ctx.userDataDir,
    }),
    { code: ISSUE.FORBIDDEN_CONTENT, reason: REASONS.URL_IP_LITERAL },
  );
  assert.strictEqual(stateOf(ctx.candidate), before, 'IP 字面量被拒后不得有任何写入');
});

/* ------------------------------------------------------------------ *
 * 7. 受控 unified diff
 * ------------------------------------------------------------------ */

test('受控 unified diff：上下文不一致 / 目标缺失 / 畸形 / hunk 数或上下文行超限都被拒', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);

  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      // 声明与实际行数一致，但上下文正文与磁盘上的文件不符 → 严格匹配失败
      proposal: proposalWith([{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: '@@ -1,3 +1,3 @@\n .hero {\n   background: #000;\n }\n' }]),
      attemptDir: ctx.attemptDir,
    }),
    { code: ISSUE.DIFF_MALFORMED, reason: REASONS.DIFF_CONTEXT_MISMATCH },
  );

  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([{ op: 'patch', path: 'pages/home/missing.wxss', unifiedDiff: '@@ -1,1 +1,1 @@\n-.a {}\n+.a { color: #333; }\n' }]),
      attemptDir: ctx.attemptDir,
    }),
    { code: ISSUE.DIFF_MALFORMED, reason: REASONS.DIFF_TARGET_MISSING },
  );

  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: 'hero { color: red; }\n' }]),
      attemptDir: ctx.attemptDir,
    }),
    { code: ISSUE.DIFF_MALFORMED, reason: REASONS.DIFF_MALFORMED },
  );

  // hunk 头声明的行数与正文不一致
  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: '@@ -1,9 +1,9 @@\n .hero {\n' }]),
      attemptDir: ctx.attemptDir,
    }),
    { code: ISSUE.DIFF_MALFORMED, reason: REASONS.DIFF_MALFORMED },
  );

  // hunk 数超过上限
  const manyHunks = [];
  for (let index = 0; index <= DIFF_LIMITS.maxHunksPerFile; index += 1) manyHunks.push('@@ -1,1 +1,1 @@');
  manyHunks.push(' .hero {');
  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: manyHunks.join('\n') }]),
      attemptDir: ctx.attemptDir,
    }),
    { code: ISSUE.DIFF_TOO_LARGE, reason: REASONS.DIFF_TOO_LARGE },
  );

  // 单个 hunk 的上下文行超过上限
  const wideContext = ['@@ -1,6 +1,6 @@'];
  for (let index = 0; index < DIFF_LIMITS.maxContextLinesPerHunk + 3; index += 1) wideContext.push(' line-' + index);
  assertRejectedWithoutWrites(
    ctx,
    codeEdit.applyProposal({
      proposal: proposalWith([{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: wideContext.join('\n') }]),
      attemptDir: ctx.attemptDir,
    }),
    { code: ISSUE.DIFF_TOO_LARGE, reason: REASONS.DIFF_TOO_LARGE },
  );

  assert.strictEqual(stateOf(ctx.candidate), before);
});

/* ------------------------------------------------------------------ *
 * 8. 全或无 + 不抛裸错误 + 日志脱敏
 * ------------------------------------------------------------------ */

test('全或无：同一轮里一条非法则整轮不落盘（合法的那条也不写）', (t) => {
  const ctx = makeAttempt(t);
  const before = stateOf(ctx.candidate);
  const result = codeEdit.applyProposal({
    proposal: proposalWith([
      writeOp('pages/home/index.wxml', '<view class="ok">合法改动</view>\n'),
      writeOp('pages/home/helper.js', "const x = eval('1');\n"),
      { op: 'delete', path: 'pages/home/index.json' },
    ]),
    attemptDir: ctx.attemptDir,
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.applied, false);
  assert.strictEqual(result.rejected[0].reason, REASONS.CONTENT_EVAL);
  assert.ok(result.rejected[0].opIndex === 1, '拒绝项应能定位到具体 op');
  assert.strictEqual(stateOf(ctx.candidate), before, '合法 op 也不得落盘');
  assert.strictEqual(fs.existsSync(ctx.snapshotsDir), false);
});

test('不抛裸错误：非法入参 / 目标不可用都返回结构化结果', (t) => {
  const ctx = makeAttempt(t);
  const cases = [
    () => codeEdit.applyProposal(),
    () => codeEdit.applyProposal({ proposal: proposalWith([writeOp('pages/home/index.wxml', 'x')]) }),
    () => codeEdit.applyProposal({ attemptDir: ctx.attemptDir }),
    () => codeEdit.applyProposal({ attemptDir: ctx.attemptDir, proposal: null }),
    () => codeEdit.applyProposal({ attemptDir: ctx.attemptDir, proposal: { contractVersion: 'wrong', requestId: 'x', operations: [] } }),
    () => codeEdit.applyProposal({ attemptDir: ctx.attemptDir, proposal: { contractVersion: contract.CONTRACT_VERSION, requestId: 'fr-x', operations: 'nope' } }),
    () => codeEdit.applyProposal({ attemptDir: path.join(ctx.base, 'nope'), proposal: proposalWith([writeOp('pages/home/index.wxml', 'x')]) }),
    () => codeEdit.rollback({ attemptDir: ctx.attemptDir, snapshotId: 'not-a-snapshot' }),
    () => codeEdit.rollback({ attemptDir: ctx.attemptDir, snapshotId: 'snap-abc-0123abcd' }),
    () => codeEdit.createSnapshot({ attemptDir: ctx.attemptDir, paths: [] }),
  ];
  for (const run of cases) {
    let result;
    assert.doesNotThrow(() => {
      result = run();
    });
    assert.strictEqual(typeof result, 'object');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(typeof result.code, 'string');
    assert.ok(result.code.length > 0);
  }
});

test('日志与结果都不出现文件正文、密钥与绝对路径（逐字段检查，不经过 JSON.stringify）', (t) => {
  const ctx = makeAttempt(t);
  const roots = [ctx.attemptDir, ctx.base];

  // 0) 检测器自证：它必须能抓到绝对路径，否则后面的断言就是空转。故意造一个「泄漏」探针。
  const probeLeaks = findAbsoluteLeaks(
    { snapshot: { dir: path.join(ctx.attemptDir, '.code-edit-snapshots', 'snap-probe') }, list: ['pages/home/index.wxml'] },
    roots,
  );
  assert.ok(probeLeaks.length >= 2, '泄漏检测器必须能识别绝对路径（否则断言会空转）：' + JSON.stringify(probeLeaks));

  // 1) 被拒结果 + 日志：不含密钥、正文、绝对路径。
  const events = [];
  const secret = 'sk-live-abcdef1234567890';
  const result = codeEdit.applyProposal({
    proposal: proposalWith([writeOp('pages/home/index.js', 'const apiKey = "' + secret + '";\nconst body = "BODY-SHOULD-NOT-LEAK";\n')]),
    attemptDir: ctx.attemptDir,
    logger: (event) => events.push(event),
  });
  assert.strictEqual(result.ok, false);
  const resultStrings = collectStrings(result);
  assert.ok(resultStrings.length > 5, '结果遍历到 ' + resultStrings.length + ' 个字符串，太少了，检查遍历器');
  for (const text of resultStrings) {
    assert.ok(!text.includes(secret), '结果不得出现密钥：' + text);
    assert.ok(!text.includes('BODY-SHOULD-NOT-LEAK'), '结果不得出现正文：' + text);
  }
  assertNoAbsolutePaths(result, roots, '被拒结果');
  assertNoAbsolutePaths(events, roots, '被拒日志');
  assert.ok(events.length > 0, '被拒时至少要有 reject 日志事件');

  // 2) 真实 IO 失败（提交阶段）：目标父目录被普通文件占位 → 原子写 ENOTDIR → 走提交失败分支 + 自动回滚。
  fs.writeFileSync(path.join(ctx.candidate, 'pages', 'home', 'blocked'), 'not-a-directory', 'utf8');
  const ioEvents = [];
  const ioResult = codeEdit.applyProposal({
    proposal: proposalWith([
      writeOp('pages/home/index.wxml', '<view class="hero">先写这条</view>\n'),
      writeOp('pages/home/blocked/index.wxml', '<view>再写这条必然失败</view>\n'),
    ]),
    attemptDir: ctx.attemptDir,
    logger: (event) => ioEvents.push(event),
  });
  assert.strictEqual(ioResult.ok, false, JSON.stringify(ioResult));
  assert.strictEqual(ioResult.code, HOST_CODES.IO_FAILED);
  assert.strictEqual(ioResult.rejected[0].path, 'pages/home/blocked/index.wxml', '拒绝项路径必须是 attempt 相对路径');
  assert.strictEqual(ioResult.rollback.ok, true, JSON.stringify(ioResult.rollback));
  assert.deepStrictEqual(ioResult.rollback.restored, ['pages/home/index.wxml'], '提交失败前已写的文件必须被回滚');
  assert.strictEqual(readText(ctx.candidate, 'pages/home/index.wxml'), HOME_WXML);
  assert.strictEqual(ioResult.snapshot.snapshotDir, '.code-edit-snapshots/' + ioResult.snapshot.id);
  assert.strictEqual(ioResult.snapshot.dir, undefined);
  assertNoAbsolutePaths(ioResult, roots, 'IO 失败结果');
  assertNoAbsolutePaths(ioEvents, roots, 'IO 失败日志');

  // 3) 成功结果：同样不得出现绝对路径（T9/F2 之前这条从未被验证过）。
  const successEvents = [];
  const applied = codeEdit.applyProposal({
    proposal: proposalWith([writeOp('pages/home/index.wxml', '<view class="hero">兰湘子</view>\n')]),
    attemptDir: ctx.attemptDir,
    logger: (event) => successEvents.push(event),
  });
  assert.strictEqual(applied.ok, true, JSON.stringify(applied));
  const appliedStrings = collectStrings(applied);
  assert.ok(appliedStrings.length > 15, '成功结果遍历到 ' + appliedStrings.length + ' 个字符串，太少，检查遍历器');
  assert.ok(appliedStrings.includes('pages/home/index.wxml'), '遍历器必须真的走到 files 里的相对路径');
  assert.ok(appliedStrings.includes('.code-edit-snapshots/' + applied.snapshot.id), '遍历器必须真的走到 snapshotDir');
  for (const text of appliedStrings) {
    assert.ok(!text.includes('兰湘子'), '成功结果不得出现页面正文：' + text);
  }
  assertNoAbsolutePaths(applied, roots, '成功结果');
  assertNoAbsolutePaths(successEvents, roots, '成功日志');
  assert.ok(successEvents.some((event) => event.event === 'snapshot'));
  assert.ok(successEvents.some((event) => event.event === 'write' && event.path === 'pages/home/index.wxml'));
});
