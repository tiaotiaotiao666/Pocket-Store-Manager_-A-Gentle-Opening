'use strict';

/**
 * T3：桌面「编辑—验证」循环（code-loop.cjs）的定向测试。
 *
 * 全部依赖注入 mock：**不真实调用模型、不真实调用微信开发者工具**。
 * 覆盖验收要求的四条路径（一轮通过 / 编译失败回灌 / 超轮次回滚 / 微信不可用 BLOCKED），
 * 外加轮次配置边界、取消回滚、证据目录内容约束、issue 形态与请求体边界。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const loop = require('../desktop/frontend-reconstruct/code-loop.cjs');
const contract = require('../desktop/frontend-reconstruct/code-edit-contract.generated.cjs');

const SOURCE_MARKER = 'SECRET_SOURCE_<view class="hero">{{title}}</view>';
const PROPOSAL_SUMMARY_TEXT = '竖向渐变与左下两行文案';
const CANDIDATE_RELATIVE = 'pages/home/index.wxml';

/* ------------------------------------------------------------------ *
 * 夹具：真实临时 attempt 目录 + 全部 mock 依赖
 * ------------------------------------------------------------------ */

function makeAttempt(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-loop-' + tag + '-'));
  const attemptDir = path.join(root, 'attempt-1');
  const candidateDir = path.join(attemptDir, 'candidate');
  fs.mkdirSync(path.join(candidateDir, 'src', 'pages', 'home'), { recursive: true });
  fs.writeFileSync(path.join(candidateDir, 'app.json'), '{"pages":["pages/home/index"]}\n', 'utf8');
  return { root, attemptDir, candidateDir };
}

function proposalOf(content) {
  return {
    contractVersion: contract.CONTRACT_VERSION,
    requestId: 'fr-loop-r1',
    baseTurn: 0,
    operations: [{ op: 'write', path: CANDIDATE_RELATIVE, content }],
    summary: PROPOSAL_SUMMARY_TEXT,
    expectedChecks: ['home.heroGradient'],
  };
}

function listFilesStub() {
  return () => ({ ok: true, files: [{ path: CANDIDATE_RELATIVE, bytes: SOURCE_MARKER.length }] });
}

/** 真实落盘的 applyEdit 替身：写文件 + 返回写前快照 id（与 code-edit 的返回形态一致）。 */
function applyEditStub(candidateDir, log) {
  return ({ proposal }) => {
    const operation = proposal.operations[0];
    const target = path.join(candidateDir, operation.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, operation.content, 'utf8');
    log.apply.push({ path: operation.path });
    const id = 'snap-' + log.apply.length;
    return {
      ok: true,
      applied: true,
      rejected: [],
      files: [{ path: operation.path, op: operation.op, action: 'written', bytes: operation.content.length }],
      snapshot: { id, scope: 'paths' },
      stats: { operations: 1, written: 1, deleted: 0, bytes: operation.content.length },
    };
  };
}

/** 字节级回滚替身：删掉本轮写入的文件并清理空目录，返回与 rollback 一致的字段。 */
function rollbackStub(candidateDir, log) {
  return ({ snapshot }) => {
    log.rollback.push(snapshot && snapshot.id ? snapshot.id : null);
    const target = path.join(candidateDir, CANDIDATE_RELATIVE);
    let removed = 0;
    try {
      fs.unlinkSync(target);
      removed = 1;
    } catch (error) {
      removed = 0;
    }
    const prunedDirs = [];
    try {
      fs.rmdirSync(path.join(candidateDir, 'src', 'pages', 'home'));
      prunedDirs.push('pages/home');
    } catch (error) {
      /* 目录非空就不清理（与真实 rollback 的 prunedDirs 语义一致） */
    }
    return { ok: true, restored: [], removed: removed ? [CANDIDATE_RELATIVE] : [], prunedDirs };
  };
}

function dryRunOk() {
  return async () => ({
    ok: true,
    code: 'DRY_RUN_OK',
    summary: 'dry-run 通过：mini:check + 一致性均通过',
    checks: [
      { id: 'mini-check', status: 'pass', message: '小程序静态校验通过（4 页 / 6 组件）' },
      { id: 'consistency', status: 'pass', message: '产物与 Lock/报告一致' },
    ],
    issues: [],
  });
}

function dryRunFail(message) {
  return async () => ({
    ok: false,
    code: 'MINI_CHECK_FAILED',
    summary: 'dry-run 未通过：mini:check 失败',
    checks: [{ id: 'mini-check', status: 'fail', message }],
    issues: [{ code: 'MINI_CHECK_FAILED', path: CANDIDATE_RELATIVE, message }],
  });
}

function verifyPass(summary) {
  return async () => ({
    ok: true,
    status: 'PASS',
    code: 'RUNTIME_PASS',
    summary: summary || '微信运行时 PASS：页面 4/4 通过',
    pages: [{ route: 'pages/home/index', status: 'PASS' }],
    interactions: [{ label: '真实点击·首页选桌', status: 'PASS' }],
    artifacts: { screenshots: [{ label: '首页', path: 'shots/home.png', bytes: 2048 }] },
  });
}

function verifyFail() {
  return async () => ({
    ok: false,
    status: 'FAIL',
    code: 'RUNTIME_FAIL',
    summary: '微信运行时 FAIL：首页交互未通过',
    pages: [{ route: 'pages/home/index', status: 'PASS' }],
    interactions: [{ label: '真实点击·首页选桌', status: 'FAIL' }],
    artifacts: { screenshots: [{ label: '首页', path: 'shots/home.png', bytes: 2048 }] },
  });
}

function verifyBlocked() {
  return async () => ({
    ok: false,
    status: 'BLOCKED',
    code: 'RUNTIME_TOOL_MISSING',
    summary: '本机未找到微信开发者工具 cli.bat（WX_CLI_PATH 未配置）',
    pages: [],
    interactions: [],
    artifacts: { screenshots: [] },
  });
}

function compareOk() {
  return () => ({
    ok: true,
    summary: '可观察项 2 项：通过 2 项',
    counts: { total: 2, pass: 2, notRun: 0 },
    checks: [{ id: 'expected:home.heroGradient', status: 'pass', message: '声明项通过' }],
    issues: [],
  });
}

/** 投影刷新替身：真实实现要重建 overlay 副本，这里只需要证明调用顺序与证据形态。 */
function reprojectStub() {
  const calls = [];
  const fn = async (input) => {
    calls.push({ round: input.round });
    const overlayDir = path.join(input.attemptDir, 'code-edit-overlays', 'overlay-' + input.round);
    return {
      ok: true,
      overlayDir,
      overlayRegistryRoot: overlayDir,
      assetRoots: [overlayDir],
      integrity: 'sha256:' + '0'.repeat(64),
    };
  };
  fn.calls = calls;
  return fn;
}

function transportOk(content) {
  const calls = [];
  const fn = async (request) => {
    calls.push(request);
    return { ok: true, proposal: proposalOf(content) };
  };
  fn.calls = calls;
  return fn;
}

function harness(tag, overrides) {
  const attempt = makeAttempt(tag);
  const log = { apply: [], rollback: [] };
  const options = Object.assign({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    targetPages: ['home'],
    maxRounds: 3,
    listFiles: listFilesStub(),
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    transport: transportOk(SOURCE_MARKER),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  }, overrides || {});
  return { attempt, log, options };
}

/**
 * 统一的入口包装：补齐「候选身份 + 投影刷新」这两个与本用例无关、但生产必需的依赖，
 * 让每条用例只声明自己真正关心的那几项。
 */
function runLoop(options) {
  const merged = Object.assign({
    candidate: { id: 'cand-home', version: '1.0.0' },
    reproject: reprojectStub(),
  }, options);
  return loop.runCodeLoop(merged);
}

function readEvidence(attemptDir) {
  const dir = path.join(attemptDir, loop.EVIDENCE_DIR_NAME);
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      out.push({ relative: path.relative(attemptDir, full).replace(/\\/g, '/'), text: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(dir);
  return out;
}

/* ------------------------------------------------------------------ *
 * 1. 一轮通过 → PASS（PASS 只能来自真实 verifyRuntime）
 * ------------------------------------------------------------------ */

test('一轮通过：verifyRuntime 真实 PASS + 可观察项通过 → PASS 且保留改动', async () => {
  const { attempt, log, options } = harness('pass');
  const result = await runLoop(options);

  assert.equal(result.status, 'PASS');
  assert.equal(result.ok, true);
  assert.equal(result.code, loop.CODES.PASS);
  assert.equal(result.rounds, 1);
  assert.equal(result.turns, 1);
  assert.equal(log.rollback.length, 0, 'PASS 不得回滚');
  assert.ok(fs.existsSync(path.join(attempt.candidateDir, CANDIDATE_RELATIVE)), 'PASS 保留本轮改动');

  const evidence = readEvidence(attempt.attemptDir);
  const roundFile = evidence.find((item) => item.relative === 'code-loop/round-1/round.json');
  assert.ok(roundFile, '必须落每轮证据');
  const roundRecord = JSON.parse(roundFile.text);
  assert.equal(roundRecord.verify.status, 'PASS');
  assert.equal(roundRecord.apply.ok, true);
  assert.equal(roundRecord.dryRun.ok, true);
  assert.equal(roundRecord.projection.ok, true);
  assert.match(String(roundRecord.projection.integrity), /^sha256:/);

  const finalFile = evidence.find((item) => item.relative === 'code-loop/code-loop.json');
  assert.ok(finalFile, '必须落终态证据');
  const finalRecord = JSON.parse(finalFile.text);
  assert.equal(finalRecord.status, 'PASS');
  assert.equal(finalRecord.runtimeNote, null);
  assert.equal(result.evidence.file, 'code-loop/code-loop.json');
});

/* ------------------------------------------------------------------ *
 * 2. 编译失败 → issues 回灌进入下一轮 → PASS
 * ------------------------------------------------------------------ */

test('编译失败：dry-run issues 结构化回灌下一轮，第 2 轮通过', async () => {
  const transport = transportOk(SOURCE_MARKER);
  let dryCalls = 0;
  const { options } = harness('dryfail', {
    transport,
    dryRun: async () => {
      dryCalls += 1;
      if (dryCalls === 1) {
        return {
          ok: false,
          code: 'MINI_CHECK_FAILED',
          summary: 'dry-run 未通过：WXML 编译失败',
          checks: [{ id: 'mini-check', status: 'fail', message: 'index.wxml 标签未闭合' }],
          issues: [{ code: 'MINI_CHECK_FAILED', path: CANDIDATE_RELATIVE, message: 'index.wxml 标签未闭合' }],
        };
      }
      return { ok: true, code: 'DRY_RUN_OK', summary: 'dry-run 通过', checks: [], issues: [] };
    },
  });
  const result = await runLoop(options);

  assert.equal(result.status, 'PASS');
  assert.equal(result.rounds, 2);
  assert.equal(transport.calls.length, 2, '两轮各一次 code-turn');
  const secondRequest = transport.calls[1];
  assert.equal(secondRequest.turn, 2);
  assert.ok(Array.isArray(secondRequest.issues) && secondRequest.issues.length === 1);
  assert.equal(secondRequest.issues[0].code, 'MINI_CHECK_FAILED');
  assert.equal(secondRequest.issues[0].path, CANDIDATE_RELATIVE);
  assert.deepStrictEqual(
    Object.keys(secondRequest.issues[0]).sort(),
    ['code', 'message', 'path'],
    'issues 只保留 {code, path?, message?}（与 code-turn 请求同形态）',
  );
});

/* ------------------------------------------------------------------ *
 * 3. 超轮次 → 回滚到上一轮快照 + FAIL
 * ------------------------------------------------------------------ */

test('超轮次：三轮微信验证都 FAIL → 回滚本轮快照并 FAIL，不冒充 PASS', async () => {
  const transport = transportOk(SOURCE_MARKER);
  const { attempt, log, options } = harness('exhaust', { transport, verify: verifyFail() });
  const result = await runLoop(options);

  assert.equal(result.status, 'FAIL');
  assert.equal(result.ok, false);
  assert.equal(result.code, loop.CODES.RUNTIME_FAILED);
  assert.equal(result.rounds, 3, '默认 3 轮用满');
  assert.equal(transport.calls.length, 3);
  assert.equal(log.rollback.length, 1, '只回滚最近一轮');
  assert.equal(result.rollback.ok, true);
  assert.equal(result.rollback.snapshotId, 'snap-3');
  assert.equal(fs.existsSync(path.join(attempt.candidateDir, CANDIDATE_RELATIVE)), false, '回滚后不得留下本轮写入');
  assert.ok(result.issues.length >= 0);
});

test('超轮次：永远拿不到可用提案 → FAIL 且每轮都计入轮次', async () => {
  const transport = transportOk(SOURCE_MARKER);
  const { options } = harness('exhaust-trunc', {
    transport,
    verify: verifyFail(),
    maxRounds: 5,
  });
  const result = await runLoop(options);
  assert.equal(result.status, 'FAIL');
  assert.equal(result.rounds, 5);
  assert.equal(transport.calls.length, 5, '硬上限 5 允许跑满');
});

/* ------------------------------------------------------------------ *
 * 4. 微信不可用 → BLOCKED（证据同时标 NOT_RUN）
 * ------------------------------------------------------------------ */

test('微信工具不可用：BLOCKED，证据写明 NOT_RUN，绝不冒充 PASS', async () => {
  const { attempt, log, options } = harness('blocked', { verify: verifyBlocked() });
  const result = await runLoop(options);

  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.ok, false);
  assert.equal(result.code, loop.CODES.RUNTIME_BLOCKED);
  assert.notEqual(result.code, loop.CODES.PASS);
  assert.equal(log.rollback.length, 1, 'BLOCKED 也要回滚本轮未验证的写入');

  const evidence = readEvidence(attempt.attemptDir);
  const finalRecord = JSON.parse(evidence.find((item) => item.relative === 'code-loop/code-loop.json').text);
  assert.equal(finalRecord.status, 'BLOCKED');
  assert.equal(finalRecord.runtimeStatus, 'BLOCKED');
  assert.match(String(finalRecord.runtimeNote), /NOT_RUN/);
  const roundRecord = JSON.parse(evidence.find((item) => item.relative === 'code-loop/round-1/round.json').text);
  assert.equal(roundRecord.verify.status, 'BLOCKED');
  assert.equal(roundRecord.verify.screenshots.length, 0, '不得把静态检查冒充成截图证据');
});

/* ------------------------------------------------------------------ *
 * 5. 轮次配置：默认 3、硬上限 5、非法配置被拒绝
 * ------------------------------------------------------------------ */

test('轮次上限：默认 3、硬上限 5，越界与非法配置一律拒绝', async () => {
  assert.equal(loop.ROUNDS_DEFAULT, 3);
  assert.equal(loop.ROUNDS_LIMIT, 5);

  assert.deepStrictEqual(loop.resolveRounds(undefined), { ok: true, rounds: 3 });
  assert.equal(loop.resolveRounds(5).rounds, 5);
  assert.equal(loop.resolveRounds(6).ok, false);
  assert.equal(loop.resolveRounds(6).code, loop.CODES.CONFIG_INVALID);
  assert.equal(loop.resolveRounds(0).ok, false);
  assert.equal(loop.resolveRounds(2.5).ok, false);

  assert.equal(loop.resolveWallClock(undefined).wallClockMs, loop.DEFAULT_WALL_CLOCK_MS);
  assert.equal(loop.resolveWallClock(1000).ok, false);
  assert.equal(loop.resolveWallClock(31 * 60 * 1000).ok, false);

  // 非法 maxRounds 在 runCodeLoop 里同样是「拒绝」而不是静默夹取
  const attempt = makeAttempt('cfg');
  const rejected = await runLoop({
    attemptDir: attempt.attemptDir,
    maxRounds: 9,
    transport: transportOk(SOURCE_MARKER),
    dryRun: dryRunOk(),
    verify: verifyPass(),
  });
  assert.equal(rejected.status, 'NOT_RUN');
  assert.equal(rejected.code, loop.CODES.CONFIG_INVALID);

  // 默认 3 轮：一直失败时正好跑 3 轮
  const transport = transportOk(SOURCE_MARKER);
  const attempt2 = makeAttempt('cfg-default');
  const log2 = { apply: [], rollback: [] };
  const result = await runLoop({
    attemptDir: attempt2.attemptDir,
    attempt: 1,
    transport,
    listFiles: listFilesStub(),
    applyEdit: applyEditStub(attempt2.candidateDir, log2),
    rollback: rollbackStub(attempt2.candidateDir, log2),
    dryRun: dryRunOk(),
    verify: verifyFail(),
    compare: compareOk(),
  });
  assert.equal(result.rounds, 3);
  assert.equal(transport.calls.length, 3);
});

/* ------------------------------------------------------------------ *
 * 6. 取消 → 回滚，不产生部分写入
 * ------------------------------------------------------------------ */

test('取消：applyEdit 之后取消 → NOT_RUN + 回滚成功，候选树不留部分写入', async () => {
  const attempt = makeAttempt('cancel');
  const log = { apply: [], rollback: [] };
  const signal = { cancelled: false, aborted: false };
  const applyEdit = applyEditStub(attempt.candidateDir, log);
  const { options } = {
    options: {
      attemptDir: attempt.attemptDir,
      attempt: 1,
      signal,
      listFiles: listFilesStub(),
      transport: transportOk(SOURCE_MARKER),
      dryRun: dryRunOk(),
      verify: verifyPass(),
      compare: compareOk(),
      rollback: rollbackStub(attempt.candidateDir, log),
      applyEdit: async (input) => {
        const result = applyEdit(input);
        assert.ok(fs.existsSync(path.join(attempt.candidateDir, CANDIDATE_RELATIVE)), '取消前确实写入过');
        signal.cancelled = true;
        signal.aborted = true;
        return result;
      },
    },
  };
  const result = await runLoop(options);

  assert.equal(result.status, 'NOT_RUN');
  assert.equal(result.code, loop.CODES.CANCELLED);
  assert.equal(result.ok, false);
  assert.equal(log.rollback.length, 1);
  assert.equal(result.rollback.ok, true);
  assert.equal(fs.existsSync(path.join(attempt.candidateDir, CANDIDATE_RELATIVE)), false, '取消后不得留下部分写入');
});

/* ------------------------------------------------------------------ *
 * 7. 证据目录内容约束：无 base64 / 无整段源码 / 无绝对路径 / 无完整 prompt
 * ------------------------------------------------------------------ */

test('证据目录：只落 diff 摘要/编译结果/截图相对路径/可观察项，不含 base64、源码、绝对路径', async () => {
  const attempt = makeAttempt('evidence');
  const log = { apply: [], rollback: [] };
  const base64Payload = 'data:image/png;base64,' + 'aGVsbG8'.repeat(8);
  const result = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    targetPages: ['home'],
    listFiles: listFilesStub(),
    transport: transportOk(SOURCE_MARKER),
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: async () => ({
      ok: true,
      status: 'PASS',
      code: 'RUNTIME_PASS',
      // 真实运行报告里可能夹带 base64 与绝对路径：证据层必须擦掉
      summary: '微信运行时 PASS；截图 ' + base64Payload + ' 来自 ' + path.join(attempt.root, 'shots', 'home.png'),
      pages: [{ route: 'pages/home/index', status: 'PASS' }],
      interactions: [{ label: '真实点击·首页选桌', status: 'PASS' }],
      artifacts: { screenshots: [{ label: '首页', path: 'shots/home.png', bytes: 2048 }] },
    }),
    compare: compareOk(),
  });
  assert.equal(result.status, 'PASS');

  const evidence = readEvidence(attempt.attemptDir);
  assert.ok(evidence.length >= 2, '至少每轮一份 + 终态一份');
  const combined = evidence.map((item) => item.text).join('\n');
  assert.equal(combined.includes('aGVsbG8'), false, '不得落 base64');
  assert.equal(combined.includes('data:image/png'), false, '不得落 dataURL');
  assert.equal(combined.includes(SOURCE_MARKER), false, '不得落整段源码');
  assert.equal(combined.includes(PROPOSAL_SUMMARY_TEXT), false, '不落模型正文/说明');
  assert.equal(/[A-Za-z]:[\\/]/.test(combined), false, '不得落本机绝对路径');
  assert.equal(combined.includes(attempt.root.replace(/\\/g, '/')), false);
  assert.equal(/BEGIN [A-Z ]*PRIVATE KEY/.test(combined), false, '不得落密钥');

  const roundRecord = JSON.parse(evidence.find((item) => item.relative === 'code-loop/round-1/round.json').text);
  // diff 摘要存在（op/path/行数/字节），但没有任何正文
  assert.equal(roundRecord.proposal.operations[0].op, 'write');
  assert.equal(roundRecord.proposal.operations[0].path, CANDIDATE_RELATIVE);
  assert.ok(roundRecord.proposal.operations[0].bytes > 0);
  assert.equal(typeof roundRecord.proposal.summaryChars, 'number');
  // 截图只记相对路径
  assert.equal(roundRecord.verify.screenshots[0].path, 'shots/home.png');
});

/* ------------------------------------------------------------------ *
 * 8. 截断/超时：不重试同一提案，直接进下一轮；连续两轮截断 → 回滚 FAIL
 * ------------------------------------------------------------------ */

test('截断：单次截断进下一轮，连续两轮截断 → FAIL 并回滚', async () => {
  const first = transportOk(SOURCE_MARKER);
  const attempt = makeAttempt('truncate-ok');
  const log = { apply: [], rollback: [] };
  const transport = async (request) => {
    if (request.turn === 1) return { ok: false, code: loop.TURN_ERROR_CODES.MODEL_TRUNCATED };
    return first(request);
  };
  const recovered = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport,
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(recovered.status, 'PASS');
  assert.equal(recovered.rounds, 2);

  const attempt2 = makeAttempt('truncate-fail');
  const log2 = { apply: [], rollback: [] };
  const truncated = await runLoop({
    attemptDir: attempt2.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport: async () => ({ ok: false, code: loop.TURN_ERROR_CODES.MODEL_TRUNCATED }),
    applyEdit: applyEditStub(attempt2.candidateDir, log2),
    rollback: rollbackStub(attempt2.candidateDir, log2),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(truncated.status, 'FAIL');
  assert.equal(truncated.code, loop.CODES.TURN_TRUNCATED);
  assert.equal(truncated.rounds, 2, '连续两轮截断即终止');
  assert.equal(log2.apply.length, 0, '截断的提案绝不应用');

  // 超时同样不重试同一提案
  const attempt3 = makeAttempt('timeout');
  const log3 = { apply: [], rollback: [] };
  const timedOut = await runLoop({
    attemptDir: attempt3.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport: async () => ({ ok: false, code: loop.TURN_ERROR_CODES.TIME_LIMIT }),
    applyEdit: applyEditStub(attempt3.candidateDir, log3),
    rollback: rollbackStub(attempt3.candidateDir, log3),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(timedOut.status, 'FAIL');
  assert.equal(timedOut.code, loop.CODES.TURN_TRUNCATED);
});

test('模型不可用 → BLOCKED；请求被拒 → FAIL（不重试、不冒充通过）', async () => {
  const attempt = makeAttempt('unavailable');
  const log = { apply: [], rollback: [] };
  const unavailable = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport: async () => ({ ok: false, code: loop.TURN_ERROR_CODES.MODEL_UNAVAILABLE }),
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(unavailable.status, 'BLOCKED');
  assert.equal(unavailable.code, loop.TURN_ERROR_CODES.MODEL_UNAVAILABLE);
  assert.equal(log.apply.length, 0);

  const attempt2 = makeAttempt('rejected');
  const log2 = { apply: [], rollback: [] };
  const rejected = await runLoop({
    attemptDir: attempt2.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport: async () => ({ ok: false, code: loop.TURN_ERROR_CODES.REQUEST_INVALID }),
    applyEdit: applyEditStub(attempt2.candidateDir, log2),
    rollback: rollbackStub(attempt2.candidateDir, log2),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(rejected.status, 'FAIL');
  assert.equal(rejected.code, loop.CODES.REQUEST_REJECTED);
});

/* ------------------------------------------------------------------ *
 * 9. 沙箱拒绝 → 零写入 + issues 回灌（不需要回滚）
 * ------------------------------------------------------------------ */

test('沙箱拒绝：整轮零写入，结构化 rejected 回灌下一轮', async () => {
  const attempt = makeAttempt('rejected-edit');
  const log = { apply: [], rollback: [] };
  const transport = transportOk(SOURCE_MARKER);
  let applyCalls = 0;
  const result = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport,
    applyEdit: async (input) => {
      applyCalls += 1;
      if (applyCalls === 1) {
        return {
          ok: false,
          applied: false,
          code: 'CODE_EDIT_PATH_FORBIDDEN',
          rejected: [{
            code: 'CODE_EDIT_PATH_FORBIDDEN',
            reason: 'FORBIDDEN_FILE',
            path: 'app.json',
            message: '禁止修改 AppID 所在文件',
          }],
          files: [],
          snapshot: null,
        };
      }
      const good = applyEditStub(attempt.candidateDir, log);
      return good(input);
    },
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });

  assert.equal(result.status, 'PASS');
  assert.equal(result.rounds, 2);
  assert.equal(transport.calls[1].issues[0].code, 'CODE_EDIT_PATH_FORBIDDEN');
  assert.equal(transport.calls[1].issues[0].path, 'app.json');
  assert.equal(log.rollback.length, 0, '被拒时零写入 → 不需要回滚');
});

/* ------------------------------------------------------------------ *
 * 10. 输入/依赖边界 + 请求体边界
 * ------------------------------------------------------------------ */

test('依赖缺失/证据目录越界：明确拒绝，不静默降级', async () => {
  const attempt = makeAttempt('deps');
  const missing = await runLoop({ attemptDir: attempt.attemptDir, dryRun: dryRunOk() });
  assert.equal(missing.status, 'NOT_RUN');
  assert.equal(missing.code, loop.CODES.CONFIG_INVALID);

  const escaped = await runLoop({
    attemptDir: attempt.attemptDir,
    evidenceDir: path.join(attempt.root, 'elsewhere'),
    listFiles: listFilesStub(),
    transport: transportOk(SOURCE_MARKER),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(escaped.status, 'NOT_RUN');
  assert.equal(escaped.code, loop.CODES.INPUT_INVALID);

  const noStart = await runLoop({
    transport: transportOk(SOURCE_MARKER),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(noStart.code, loop.CODES.INPUT_INVALID);

  const started = await runLoop({
    start: async () => ({ ok: true, attemptDir: attempt.attemptDir, attempt: 1 }),
    listFiles: listFilesStub(),
    transport: transportOk(SOURCE_MARKER),
    applyEdit: applyEditStub(attempt.candidateDir, { apply: [], rollback: [] }),
    rollback: rollbackStub(attempt.candidateDir, { apply: [], rollback: [] }),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(started.status, 'PASS', 'start 物化入口可用');
});

test('code-turn 请求体：只出契约字段，issues 有界且形态固定', () => {
  const request = loop.buildTurnRequest({
    round: 2,
    requestId: 'fr-loop-test-r2',
    targetPages: ['home', 'menu'],
    images: [{ kind: 'reference', mediaType: 'image/png', dataBase64: 'AAAA' }],
    candidateFiles: [{ path: 'pages/home/index.wxml', bytes: 120, digest: 'sha256:0' }],
    issues: [{ code: 'MINI_CHECK_FAILED', path: 'pages/home/index.wxml', message: '标签未闭合' }],
    instructions: '把 hero 改成竖向渐变',
  });
  assert.deepStrictEqual(
    Object.keys(request).sort(),
    ['candidateFiles', 'contractVersion', 'images', 'instructions', 'issues', 'requestId', 'targetPages', 'turn'].sort(),
  );
  assert.equal(request.contractVersion, contract.CONTRACT_VERSION);
  assert.equal(request.turn, 2);
  assert.equal(request.images.length, 1);

  // 两张参考图一律不发（服务端只接受恰好 1 张）
  const twoImages = loop.buildTurnRequest({
    round: 1,
    requestId: 'fr-loop-test-r1',
    targetPages: ['home'],
    images: [{ kind: 'reference' }, { kind: 'reference' }],
  });
  assert.equal(twoImages.images, undefined);

  // 2026-12-07 真实事故的钉子：桌面侧 normalizeImage() 给的参考图是
  // {mediaType, dataBase64, bytes}，服务端 wire 只认且必须恰好是
  // {kind:'reference', mediaType, dataBase64} —— 多 bytes 会被 assertExactKeys 报
  // $.images[0].bytes，少 kind 会被报 $.images[0].kind，两条都让整轮在几毫秒内 400。
  // 上面那条用例的输入是「理想形状」，与真实调用者不一致，所以 1816 个测试全绿也测不出它。
  const fromDesktop = loop.buildTurnRequest({
    round: 1,
    requestId: 'fr-loop-real-shape',
    targetPages: ['home'],
    images: [{ mediaType: 'image/png', dataBase64: 'AAAA', bytes: 3 }],
  });
  assert.deepStrictEqual(
    Object.keys(fromDesktop.images[0]).sort(),
    ['dataBase64', 'kind', 'mediaType'],
    'wire 上不得出现 bytes，也不得缺少 kind',
  );
  assert.equal(fromDesktop.images[0].kind, 'reference');
  assert.equal(fromDesktop.images[0].bytes, undefined);

  // 缺正文或缺 MIME 时整张图不上送（服务端自己会 400，不在这里补猜）
  for (const broken of [
    { mediaType: 'image/png', bytes: 3 },
    { dataBase64: 'AAAA', bytes: 3 },
  ]) {
    const out = loop.buildTurnRequest({ round: 1, requestId: 'fr-loop-broken', targetPages: ['home'], images: [broken] });
    assert.equal(out.images, undefined);
  }
  // issues 上限 8 条；非法 path/code 被丢弃（不回灌脏数据）
  const raw = [];
  for (let index = 0; index < 12; index += 1) {
    raw.push({ code: 'MINI_CHECK_FAILED', path: 'pages/home/index' + index + '.wxml', message: 'm' + index });
  }
  raw.push({ code: 'not a code', path: 'pages/home/x.wxml' });
  raw.push({ code: 'MINI_CHECK_FAILED', path: '../escape.wxml' });
  raw.push({ code: 'MINI_CHECK_FAILED', path: 'C:\\abs\\x.wxml' });
  const sanitized = loop.sanitizeIssues(raw);
  assert.equal(sanitized.issues.length, 8);
  assert.equal(sanitized.dropped, 7);
  for (const issue of sanitized.issues) {
    assert.deepStrictEqual(Object.keys(issue).sort().filter((key) => ['code', 'path', 'message'].includes(key)), Object.keys(issue).sort());
    assert.equal(issue.path.includes('..'), false);
    assert.equal(/^[A-Za-z]:/.test(issue.path), false);
  }
});

/* ------------------------------------------------------------------ *
 * 12. 投影刷新：候选正文改了但 overlay 不能重建 → FAIL 并回滚
 * ------------------------------------------------------------------ */

test('投影刷新失败：FAIL 并回滚本轮写入（不拿旧 overlay 冒充验证）', async () => {
  const attempt = makeAttempt('projection');
  const log = { apply: [], rollback: [] };
  const result = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport: transportOk(SOURCE_MARKER),
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    reproject: async () => ({
      ok: false,
      code: loop.CODES.PROJECTION_FAILED,
      message: 'overlay 投影构造失败：候选资产必须包含 manifest.json',
    }),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });

  assert.equal(result.status, 'FAIL');
  assert.equal(result.code, loop.CODES.PROJECTION_FAILED);
  assert.equal(log.rollback.length, 1, '投影失败必须回滚本轮写入');
  assert.equal(fs.existsSync(path.join(attempt.candidateDir, CANDIDATE_RELATIVE)), false);

  const evidence = readEvidence(attempt.attemptDir);
  const roundRecord = JSON.parse(evidence.find((item) => item.relative === 'code-loop/round-1/round.json').text);
  assert.equal(roundRecord.projection.ok, false);
});

/* ------------------------------------------------------------------ *
 * 13. 422（空提案/信息不足）：算失败轮次 + 回灌；连续两轮 422 → FAIL
 * ------------------------------------------------------------------ */

test('422 提案被拒：计失败轮次并把 code/摘要回灌下一轮，绝不当作"成功无改动"', async () => {
  const attempt = makeAttempt('reject-one');
  const log = { apply: [], rollback: [] };
  const transport = async (request) => {
    if (request.turn === 1) {
      return { ok: false, code: 'CODE_EDIT_SCHEMA_INVALID', message: '提案 operations 为空，信息不足' };
    }
    return { ok: true, proposal: proposalOf(SOURCE_MARKER) };
  };
  const recovered = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport,
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(recovered.status, 'PASS');
  assert.equal(recovered.rounds, 2);
  assert.equal(log.apply.length, 1, '被拒的那一轮不得应用任何补丁');

  const evidence = readEvidence(attempt.attemptDir);
  const firstRound = JSON.parse(evidence.find((item) => item.relative === 'code-loop/round-1/round.json').text);
  assert.equal(firstRound.status, 'FAIL');
  assert.equal(firstRound.turnFailure.code, 'CODE_EDIT_SCHEMA_INVALID');
  assert.equal(firstRound.turnFailure.turn, 1);
  assert.equal(typeof firstRound.turnFailure.requestId, 'string');
  // 证据里不记上游 message 正文
  assert.equal(firstRound.turnFailure.message, undefined);
});

test('连续两轮 422：终止并记 FAIL（不是 BLOCKED），且不动候选树', async () => {
  const attempt = makeAttempt('reject-two');
  const log = { apply: [], rollback: [] };
  const transport = transportOk(SOURCE_MARKER);
  const calls = [];
  const result = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    listFiles: listFilesStub(),
    transport: async (request) => {
      calls.push(request);
      return { ok: false, code: 'CODE_EDIT_SCHEMA_INVALID', message: '提案 operations 为空' };
    },
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.code, loop.CODES.TURN_REJECTED);
  assert.equal(result.rounds, 2, '连续两轮 422 即终止，不耗满 3 轮');
  assert.equal(calls.length, 2);
  assert.equal(log.apply.length, 0);
  assert.equal(fs.existsSync(path.join(attempt.candidateDir, CANDIDATE_RELATIVE)), false);
  assert.equal(result.issues[0].code, 'CODE_EDIT_SCHEMA_INVALID');
});

/* ------------------------------------------------------------------ *
 * 14. IPC/preload 接线：只追加通道，既有 8 通道不变
 * ------------------------------------------------------------------ */

test('IPC：默不注册 code-loop 通道；开启后只多一个 frontend:run-code-loop 且共用 sender/体积闸', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-loop-ipc-'));
  const ipc = require('../desktop/frontend-reconstruct-ipc.cjs');

  const off = ipc.createFrontendReconstructIpc({ userDataDir });
  assert.deepStrictEqual(Object.keys(off.codeLoopHandlers), [], '未开启时不得凭空多出通道');
  assert.equal(Object.keys(off.handlers).length, 8, '既有 8 个语义通道不变');

  const registered = {};
  const ipcMain = { handle: (channel, handler) => { registered[channel] = handler; } };
  ipc.registerFrontendReconstructIpc(ipcMain, { userDataDir, enableCodeLoop: true });
  assert.deepStrictEqual(Object.keys(registered).sort(), [
    'frontend:adopt-candidate',
    'frontend:analyze',
    'frontend:build-candidate',
    'frontend:cancel-run',
    'frontend:discard-candidate',
    'frontend:restore-candidate',
    'frontend:run-code-loop',
    'frontend:validate-candidate',
    'frontend:verify-candidate',
  ]);
  assert.equal(ipc.CODE_LOOP_CHANNEL, 'frontend:run-code-loop');

  const untrusted = await registered['frontend:run-code-loop'](
    { senderFrame: { url: 'https://evil.example.com/' }, sender: { send: () => {} } },
    {},
  );
  assert.equal(untrusted.code, ipc.CODES.UNTRUSTED_SENDER);

  const trustedEvent = { senderFrame: { url: 'http://127.0.0.1:5173/' }, sender: { send: () => {} } };
  const unknownKey = await registered['frontend:run-code-loop'](trustedEvent, { payloadPath: '/etc/passwd' });
  assert.equal(unknownKey.code, ipc.CODES.PAYLOAD_INVALID);

  const tooLarge = await registered['frontend:run-code-loop'](trustedEvent, {
    padding: 'x'.repeat(ipc.MAX_PAYLOAD_BYTES + 16),
  });
  assert.equal(tooLarge.code, ipc.CODES.PAYLOAD_TOO_LARGE);

  // 渲染进程能给的键只有这些，目录/通道/命令传不进来
  // T7 起多一个 `mode`（'base'|'attempt'），只决定「起点从哪来」，仍不接受目录/路径类键。
  // 2026-12-07 起多一个 `previewOnly`（严格布尔，缺省 false）：用户要求先看 AI 写出来的结果，
  // 暂不跑静态校验/微信真实验证/可观察项对照。它不引入任何目录/路径/命令能力。
  assert.deepStrictEqual(
    [...ipc.ALLOWED_KEYS['frontend:run-code-loop']].sort(),
    ['attempt', 'mode', 'image', 'instructions', 'maxRounds', 'revision', 'previewOnly', 'projectId', 'runId', 'targetPages', 'wallClockMs'].sort(),
  );
});

/* ------------------------------------------------------------------ *
 * 11. PASS 必须来自真实 verifyRuntime：没有截图证据 → 不算达标
 * ------------------------------------------------------------------ */

test('默认可观察项对照：没有运行时截图时不给 PASS', async () => {
  const attempt = makeAttempt('no-evidence');
  const log = { apply: [], rollback: [] };
  const result = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    maxRounds: 2,
    listFiles: listFilesStub(),
    transport: transportOk(SOURCE_MARKER),
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: async () => ({
      ok: true,
      status: 'PASS',
      code: 'RUNTIME_PASS',
      summary: '声称 PASS 但没有截图',
      pages: [{ route: 'pages/home/index', status: 'PASS' }],
      interactions: [],
      artifacts: { screenshots: [] },
    }),
    // 不注入 compare → 用 loop.defaultCompare
  });
  assert.notEqual(result.status, 'PASS');
  assert.equal(result.status, 'FAIL');
  assert.equal(result.code, loop.CODES.OBSERVABLE_FAILED);
  assert.ok(result.issues.length > 0);
});

/* ------------------------------------------------------------------ *
 * 9. 对齐摘要（H9）：每轮只写摘要，零原文；失败轮回滚后摘要仍在
 * ------------------------------------------------------------------ */

const composerDigest = require('../scripts/composer/digest.cjs');

/** 造一段「PNG 形状」的字节：签名 + IHDR 宽高 + 尾部填充（够 readImageSize 解析即可）。 */
function pngBytes(width, height, tail) {
  const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.write('IHDR', 0, 'latin1');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([head, ihdr, Buffer.from(tail || '', 'utf8')]);
}

/**
 * 零原文守卫：递归扫「键 + 值」里所有字符串。
 * - base64 特征串：连续 >=200 个 base64 合法字符；
 * - 源码片段标记：`<view` / `wx:for` / `Page(`；
 * - dataURL：`data:image`。
 */
function assertNoRawPayload(record, label) {
  const strings = [];
  const walk = (node, path) => {
    if (typeof node === 'string') {
      strings.push({ path, text: node });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, path + '[' + index + ']'));
      return;
    }
    if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        strings.push({ path: path + '<key>', text: key });
        walk(value, path + '.' + key);
      }
    }
  };
  walk(record, label);
  const BASE64_RUN = /[A-Za-z0-9+/]{200,}={0,2}/;
  for (const item of strings) {
    assert.equal(BASE64_RUN.test(item.text), false, label + ' 出现 base64 特征串：' + item.path);
    assert.equal(item.text.includes('data:image'), false, label + ' 出现 dataURL：' + item.path);
    for (const marker of ['<view', 'wx:for', 'Page(']) {
      assert.equal(item.text.includes(marker), false, label + ' 出现源码标记 ' + marker + '：' + item.path);
    }
  }
}

test('对齐摘要：每轮 round.json 只落 4 类摘要（提案/逐操作/参考图/补充要求 + 本地能力快照），零原文', async () => {
  const attempt = makeAttempt('align-digest');
  const log = { apply: [], rollback: [] };
  const imageBuffer = pngBytes(1200, 800, '参考图占位');
  const instructions = '把首屏做成竖向渐变，左下两行文案：源麦甜 / 今日现烤';
  const snapshotFile = path.join(attempt.root, 'capabilities.snapshot.json');
  fs.writeFileSync(snapshotFile, JSON.stringify({ schemaVersion: 'probe.v1', components: ['a', 'b'] }), 'utf8');

  const marker = 'SECRET_SOURCE_<view wx:for="{{products}}" class="hero">{{item.name}}</view>Page({data:{}})';
  const proposal = proposalOf(marker);
  proposal.expectedChecks.push('home.heroGradient');
  const transport = async () => ({ ok: true, proposal });

  const result = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    targetPages: ['home'],
    listFiles: listFilesStub(),
    transport,
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
    images: [{ kind: 'reference', mediaType: 'image/png', dataBase64: imageBuffer.toString('base64') }],
    instructions,
    capabilitiesSnapshotPath: snapshotFile,
  });
  assert.equal(result.status, 'PASS');

  const record = JSON.parse(
    readEvidence(attempt.attemptDir).find((item) => item.relative === 'code-loop/round-1/round.json').text,
  );

  // ① 提案摘要 + 逐操作正文摘要
  assert.equal(typeof record.proposalDigest, 'string');
  assert.match(record.proposalDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(record.proposalDigest, loop.canonicalDigestOf(proposal), '摘要必须可由同一提案复算');
  assert.equal(record.proposal.operations[0].sha256, composerDigest.sha256(marker), '逐操作 sha256 必须是正文摘要');
  assert.ok(record.proposal.operations[0].bytes > 0);

  // ② 参考图指纹：只留 mime/宽高/解码字节摘要，绝不写 base64
  assert.deepEqual(record.imageDigest, {
    mime: 'image/png',
    width: 1200,
    height: 800,
    sha256: composerDigest.sha256(imageBuffer),
  });

  // ③ 补充要求摘要：长度 + sha256，无原文
  assert.deepEqual(record.instructionsDigest, {
    chars: instructions.length,
    sha256: composerDigest.sha256(instructions),
  });

  // ④ 能力快照哈希（Local 后缀：这是桌面包里那份）
  assert.equal(record.capabilitiesSha256Local, composerDigest.fileSha256(snapshotFile));
  assert.match(record.capabilitiesSha256Local, /^sha256:[0-9a-f]{64}$/);

  // 零原文守卫：键与值里不得出现 base64 / 源码标记 / dataURL
  assertNoRawPayload(record, 'round-1');

  // 既有字段一个没少
  for (const key of ['schemaVersion', 'round', 'turn', 'generatedAt', 'request', 'proposal', 'apply', 'dryRun', 'verify', 'observable', 'status']) {
    assert.ok(Object.prototype.hasOwnProperty.call(record, key), '既有字段丢失：' + key);
  }
});

test('对齐摘要：提案摘要与键顺序无关（同一提案两次规范化得到同一 sha256）', () => {
  const left = { operations: [{ op: 'write', path: 'pages/home/index.wxml', content: 'x' }], expectedChecks: ['a'], summary: 's' };
  const right = { summary: 's', expectedChecks: ['a'], operations: [{ content: 'x', path: 'pages/home/index.wxml', op: 'write' }] };
  assert.equal(loop.stableJson(left), loop.stableJson(right));
  assert.equal(loop.canonicalDigestOf(left), loop.canonicalDigestOf(right));
  assert.equal(loop.canonicalDigestOf(left), composerDigest.sha256(loop.stableJson(left)));
});

test('失败轮回滚后仍保留对齐摘要：正文被回滚删除，round.json 里的摘要一个不少', async () => {
  const attempt = makeAttempt('align-rollback');
  const log = { apply: [], rollback: [] };
  const content = 'SECRET_SOURCE_<view class="hero">{{title}}</view>';
  const result = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    maxRounds: 1,
    targetPages: ['home'],
    listFiles: listFilesStub(),
    transport: transportOk(content),
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyFail(),
    compare: compareOk(),
  });

  // 真实回滚发生了：候选里那轮写入的文件已被删掉
  assert.equal(result.status, 'FAIL');
  assert.equal(result.rollback.ok, true);
  assert.deepEqual(log.rollback, ['snap-1']);
  assert.equal(fs.existsSync(path.join(attempt.candidateDir, CANDIDATE_RELATIVE)), false, '回滚必须真的删掉本轮写入');

  const record = JSON.parse(
    readEvidence(attempt.attemptDir).find((item) => item.relative === 'code-loop/round-1/round.json').text,
  );
  // 最需要重放的那一轮：摘要仍在，且能复算
  assert.match(record.proposalDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(record.proposalDigest, loop.canonicalDigestOf(proposalOf(content)));
  assert.equal(record.proposal.operations[0].sha256, composerDigest.sha256(content));
  assert.equal(typeof record.capabilitiesSha256Local, 'string');
  assert.deepEqual(record.instructionsDigest, { chars: 0, sha256: composerDigest.sha256('') });
  assert.equal(record.imageDigest, null, '没传参考图时如实为 null');
  assertNoRawPayload(record, 'round-1（失败轮回滚后）');

  // 终态证据里也没有原文，但记录了回滚
  const finalText = readEvidence(attempt.attemptDir).find((item) => item.relative === 'code-loop/code-loop.json').text;
  assert.equal(finalText.includes(SOURCE_MARKER), false);
  assert.equal(JSON.parse(finalText).rollback.ok, true);
});

test('参考图指纹：没有图片为 null；解不出尺寸时宽高为 null 但仍有字节摘要', () => {
  assert.equal(loop.imageDigestOf(null), null);
  assert.equal(loop.imageDigestOf(undefined), null);
  // 有图片对象但没有 base64 正文：如实给 null 摘要，不猜
  assert.deepEqual(loop.imageDigestOf({ kind: 'reference' }), { mime: null, width: null, height: null, sha256: null });
  const unknown = loop.imageDigestOf({ mediaType: 'image/webp', dataBase64: Buffer.from('not-a-real-image').toString('base64') });
  assert.deepEqual(unknown, {
    mime: 'image/webp',
    width: null,
    height: null,
    sha256: composerDigest.sha256(Buffer.from('not-a-real-image')),
  });
  const noBase64 = loop.imageDigestOf({ mediaType: 'image/jpeg' });
  assert.deepEqual(noBase64, { mime: 'image/jpeg', width: null, height: null, sha256: null });
});

test('能力快照哈希：文件不可读时如实 null，不拿别的文件顶替', () => {
  assert.equal(loop.capabilitiesSha256Local({ capabilitiesSnapshotPath: path.join(os.tmpdir(), 'no-such-snapshot.json') }), null);
  assert.match(loop.capabilitiesSha256Local({}), /^sha256:[0-9a-f]{64}$/);
});

/* ------------------------------------------------------------------ *
 * 10. 原文层（H10）：默认落 replay/round-<n>.json，可显式关闭
 * ------------------------------------------------------------------ */

test('原文层：默认把完整提案正文写进 replay/round-<n>.json；replayDir:null 可关闭且不留残迹', async () => {
  const on = makeAttempt('replay-on');
  const log = { apply: [], rollback: [] };
  const withCapture = await runLoop({
    attemptDir: on.attemptDir,
    attempt: 1,
    targetPages: ['home'],
    listFiles: listFilesStub(),
    transport: transportOk(SOURCE_MARKER),
    applyEdit: applyEditStub(on.candidateDir, log),
    rollback: rollbackStub(on.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(withCapture.status, 'PASS');
  const captureFile = path.join(on.attemptDir, 'replay', 'round-1.json');
  assert.equal(fs.existsSync(captureFile), true, '默认必须写原文层');
  const capture = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.equal(capture.proposal.operations[0].content, SOURCE_MARKER, '原文层要的是正文，不是摘要');
  // 但 code-loop/ 证据里依旧只有摘要（原文层与证据层分开）
  const evidenceText = fs.readFileSync(path.join(on.attemptDir, 'code-loop', 'round-1', 'round.json'), 'utf8');
  assert.equal(evidenceText.includes(SOURCE_MARKER), false, 'round.json 仍然不许落正文');

  const off = makeAttempt('replay-off');
  const offLog = { apply: [], rollback: [] };
  const withoutCapture = await runLoop({
    attemptDir: off.attemptDir,
    attempt: 1,
    targetPages: ['home'],
    replayDir: null,
    listFiles: listFilesStub(),
    transport: transportOk(SOURCE_MARKER),
    applyEdit: applyEditStub(off.candidateDir, offLog),
    rollback: rollbackStub(off.candidateDir, offLog),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(withoutCapture.status, 'PASS');
  assert.equal(fs.existsSync(path.join(off.attemptDir, 'replay')), false, 'replayDir:null 时不得创建原文层目录');
  const finalEvidence = JSON.parse(fs.readFileSync(path.join(off.attemptDir, 'code-loop', 'code-loop.json'), 'utf8'));
  assert.equal(finalEvidence.replay, null, '关闭时终态证据如实写 null');
});

test('原文层：目录必须落在本次 attempt 内，越界即拒绝（不给出常驻写盘通道）', async () => {
  const attempt = makeAttempt('replay-escape');
  const log = { apply: [], rollback: [] };
  const escaped = await runLoop({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    targetPages: ['home'],
    replayDir: path.join(attempt.root, 'outside'),
    listFiles: listFilesStub(),
    transport: transportOk(SOURCE_MARKER),
    applyEdit: applyEditStub(attempt.candidateDir, log),
    rollback: rollbackStub(attempt.candidateDir, log),
    dryRun: dryRunOk(),
    verify: verifyPass(),
    compare: compareOk(),
  });
  assert.equal(escaped.status, 'NOT_RUN');
  assert.equal(escaped.code, loop.CODES.INPUT_INVALID);
  assert.equal(fs.existsSync(path.join(attempt.root, 'outside')), false, '被拒的目录不得被创建');
});

/* ------------------------------------------------------------------ *
 * 11. 收尾必落盘（H12）：失败轮的 round.json 顶层 status 不许停在 NOT_RUN
 * ------------------------------------------------------------------ */

/**
 * 一次读三个来源：该轮 round.json 的顶层 status、终态 code-loop.json 的 status、该轮 verify.status。
 * 断言时把三者放进**同一个 deepEqual** 一起比，避免"各自都断言一次"漏掉互相矛盾的情况。
 */
function readStatusSources(attemptDir, round) {
  const evidenceDir = path.join(attemptDir, loop.EVIDENCE_DIR_NAME);
  const roundRecord = JSON.parse(fs.readFileSync(path.join(evidenceDir, 'round-' + round, 'round.json'), 'utf8'));
  const terminal = JSON.parse(fs.readFileSync(path.join(evidenceDir, 'code-loop.json'), 'utf8'));
  return {
    round: roundRecord.status,
    terminal: terminal.status,
    verify: roundRecord.verify ? roundRecord.verify.status : null,
    roundRecord,
    terminalRecord: terminal,
  };
}

/** 该 attempt 下所有轮次 round.json 的顶层 status（用一个来源看"有没有哪一轮在撒谎"）。 */
function roundStatuses(attemptDir) {
  const evidenceDir = path.join(attemptDir, loop.EVIDENCE_DIR_NAME);
  return fs.readdirSync(evidenceDir)
    .filter((name) => /^round-\d+$/.test(name))
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)))
    .map((name) => ({
      round: Number(name.slice(6)),
      status: JSON.parse(fs.readFileSync(path.join(evidenceDir, name, 'round.json'), 'utf8')).status,
    }));
}

function applyRejectStub() {
  return async () => ({
    ok: false,
    applied: false,
    rejected: [{ code: 'CODE_EDIT_PATH_NOT_ALLOWED', reason: '路径不在白名单内', path: 'app.js' }],
  });
}

function compareFail() {
  return async () => ({
    ok: false,
    summary: '可观察项未达标：1/2',
    counts: { total: 2, pass: 1, notRun: 0 },
    checks: [{ id: 'expected:home.heroGradient', status: 'fail', message: '首页竖向渐变缺失' }],
    issues: [{ code: 'OBSERVABLE_MISMATCH', message: '期望竖向渐变，实际纯色背景' }],
  });
}

test('失败轮必须落盘：本轮失败 / 轮次用满两条路径，round.json、code-loop.json、verify.status 三者一致', async () => {
  // 表驱动：每行 = 一条真实失败路径 + 三个来源应当同时呈现的结果。
  const cases = [
    {
      name: 'PASS 对照（证明没被改坏）',
      overrides: { maxRounds: 1 },
      expect: { round: 1, status: 'PASS', verify: 'PASS', code: loop.CODES.PASS },
    },
    {
      name: '①本轮失败·verify FAIL（maxRounds=1，用满轮次）',
      overrides: { maxRounds: 1, verify: verifyFail() },
      expect: { round: 1, status: 'FAIL', verify: 'FAIL', code: loop.CODES.RUNTIME_FAILED },
    },
    {
      name: '②本轮失败·verify FAIL（maxRounds=2，第 1 轮失败后进下一轮）',
      overrides: { maxRounds: 2, verify: verifyFail() },
      expect: { round: 1, status: 'FAIL', verify: 'FAIL', code: loop.CODES.RUNTIME_FAILED },
      alsoRounds: [2],
    },
    {
      name: '①本轮失败·dry-run FAIL（用满轮次，verify 从未跑过）',
      overrides: { maxRounds: 1, dryRun: dryRunFail('首页渐变节点缺失') },
      expect: { round: 1, status: 'FAIL', verify: null, code: loop.CODES.ROUNDS_EXHAUSTED },
    },
    {
      name: '②本轮失败·dry-run FAIL（maxRounds=2，第 1 轮失败后进下一轮）',
      overrides: { maxRounds: 2, dryRun: dryRunFail('首页渐变节点缺失') },
      expect: { round: 1, status: 'FAIL', verify: null, code: loop.CODES.ROUNDS_EXHAUSTED },
      alsoRounds: [2],
    },
    {
      name: '本轮失败·apply 被沙箱拒绝（零写入，verify 从未跑过）',
      overrides: { maxRounds: 1, applyEdit: applyRejectStub() },
      expect: { round: 1, status: 'FAIL', verify: null, code: loop.CODES.ROUNDS_EXHAUSTED },
    },
    {
      name: '本轮失败·可观察项不通过（verify PASS 但对照 FAIL）',
      overrides: { maxRounds: 1, compare: compareFail() },
      expect: { round: 1, status: 'FAIL', verify: 'PASS', code: loop.CODES.OBSERVABLE_FAILED },
    },
    {
      name: 'BLOCKED·微信工具不可用（如实 BLOCKED，不写成 FAIL 也不写成 PASS）',
      overrides: { maxRounds: 1, verify: verifyBlocked() },
      expect: { round: 1, status: 'BLOCKED', verify: 'BLOCKED', code: loop.CODES.RUNTIME_BLOCKED },
    },
  ];

  for (const row of cases) {
    const { attempt, options } = harness('h12', row.overrides);
    const result = await runLoop(options);
    assert.equal(result.status, row.expect.status, row.name + '：终态状态');
    assert.equal(result.code, row.expect.code, row.name + '：终态 code');

    // 三个来源一次比完（不是分别断言）
    const sources = readStatusSources(attempt.attemptDir, row.expect.round);
    assert.deepEqual(
      { round: sources.round, terminal: sources.terminal, verify: sources.verify },
      { round: row.expect.status, terminal: row.expect.status, verify: row.expect.verify },
      row.name + '：round.json 顶层 status / code-loop.json status / 该轮 verify.status 必须三者一致'
        + '（失败轮写在 round.json 里的必须是真实终态，不许停在 NOT_RUN）',
    );

    // 任何一轮都不许"实际失败、档案写 NOT_RUN"
    const statuses = roundStatuses(attempt.attemptDir);
    for (const entry of statuses) {
      assert.notEqual(
        entry.status,
        'NOT_RUN',
        row.name + '：round-' + entry.round + '/round.json 顶层 status 停在 NOT_RUN（本轮并未未运行，而是有明确终态）',
      );
    }
    for (const round of row.alsoRounds || []) {
      const extra = readStatusSources(attempt.attemptDir, round);
      assert.deepEqual(
        { round: extra.round, terminal: extra.terminal, verify: extra.verify },
        { round: row.expect.status, terminal: row.expect.status, verify: row.expect.verify },
        row.name + '：round-' + round + ' 同样必须落盘真实终态',
      );
    }
  }
});

test('失败轮必须落盘：各步抛异常时也要先落盘真实终态（apply / 投影 / dry-run / verify / compare）', async () => {
  const boom = (message) => async () => { throw new Error(message); };
  const cases = [
    { name: 'applyEdit 抛异常', overrides: { maxRounds: 1, applyEdit: boom('磁盘只读') }, expect: { status: 'FAIL', code: loop.CODES.APPLY_REJECTED, verify: null } },
    { name: '投影刷新抛异常', overrides: { maxRounds: 1, reproject: boom('overlay 重建炸了') }, expect: { status: 'FAIL', code: loop.CODES.PROJECTION_FAILED, verify: null } },
    { name: 'dryRun 抛异常', overrides: { maxRounds: 1, dryRun: boom('composer 崩了') }, expect: { status: 'FAIL', code: loop.CODES.DRY_RUN_FAILED, verify: null } },
    { name: 'verify 抛异常', overrides: { maxRounds: 1, verify: boom('微信工具崩了') }, expect: { status: 'BLOCKED', code: loop.CODES.RUNTIME_BLOCKED, verify: null } },
    { name: 'compare 抛异常（verify 已 PASS，只有对照炸了）', overrides: { maxRounds: 1, compare: boom('对照崩了') }, expect: { status: 'FAIL', code: loop.CODES.OBSERVABLE_FAILED, verify: 'PASS' } },
  ];

  for (const row of cases) {
    const { attempt, options } = harness('h12-throw', row.overrides);
    const result = await runLoop(options);
    assert.equal(result.status, row.expect.status, row.name + '：终态状态');
    assert.equal(result.code, row.expect.code, row.name + '：终态 code');
    // 抛异常时该轮没有"结论步"，但顶层 status 仍必须与终态一致，且不得停在 NOT_RUN
    const sources = readStatusSources(attempt.attemptDir, 1);
    assert.deepEqual(
      { round: sources.round, terminal: sources.terminal, verify: sources.verify },
      { round: row.expect.status, terminal: row.expect.status, verify: row.expect.verify },
      row.name + '：round.json 顶层 status 必须等于终态且不得停在 NOT_RUN；没跑完的步如实 null（不许编一个 PASS）',
    );
  }
});
