'use strict';

/**
 * H10：原文层 capture（`<attemptDir>/replay/round-<n>.json`）+ 离线重放器 + 防表演守卫。
 *
 * 这里守的是三件事：
 * 1. 原文层落盘的是**完整提案正文**（这样失败轮才可重放），且绝不落参考图 base64；
 * 2. 重放器只读 capture、不就地重放（原 candidate/ 与 capture 的摘要前后一致）；
 * 3. 同一份 capture，逻辑一变就翻结果：投影刷新被跳过 → 复现同一失败形态；还原 → 转绿。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const loop = require('../desktop/frontend-reconstruct/code-loop.cjs');
const replay = require('../desktop/frontend-reconstruct/replay.cjs');
const codeEdit = require('../desktop/frontend-reconstruct/code-edit.cjs');

const CANDIDATE_RELATIVE = 'pages/home/index.wxml';
const SOURCE_MARKER = 'SECRET_SOURCE_<view class="hero">{{title}}</view>';
const REPO_ROOT = path.resolve(__dirname, '..');
const REPLAY_MODULE = path.join(REPO_ROOT, 'desktop', 'frontend-reconstruct', 'replay.cjs');
const CLI = path.join(REPO_ROOT, 'scripts', 'frontend-replay.cjs');

/* ------------------------------------------------------------------ *
 * 环境
 * ------------------------------------------------------------------ */

function makeAttempt(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-replay-' + tag + '-'));
  const attemptDir = path.join(root, 'attempt-1');
  const candidateDir = path.join(attemptDir, 'candidate');
  // 候选目录结构与真实物化一致：pages/ 与 app.json 同在工程根（没有 src/ 这一层）。
  fs.mkdirSync(path.join(candidateDir, 'pages', 'home'), { recursive: true });
  fs.writeFileSync(path.join(candidateDir, 'app.json'), '{"pages":["pages/home/index"]}\n', 'utf8');
  fs.writeFileSync(path.join(candidateDir, CANDIDATE_RELATIVE), '<view>before</view>\n', 'utf8');
  return { root, attemptDir, candidateDir };
}

function proposalOf(content) {
  return {
    contractVersion: 'frontend-code-edit.v1',
    requestId: 'fr-replay-r1',
    baseTurn: 0,
    operations: [{ op: 'write', path: CANDIDATE_RELATIVE, content }],
    summary: '竖向渐变与左下两行文案',
    expectedChecks: ['home.heroGradient'],
  };
}

function listFilesStub() {
  return () => ({ ok: true, files: [{ path: CANDIDATE_RELATIVE, bytes: 64, digest: 'sha256:' + '1'.repeat(64) }] });
}

/** 真实落盘：直接走 code-edit 的生产 applyProposal（写前快照也是真的）。 */
function realApply() {
  return (input) => codeEdit.applyProposal({ attemptDir: input.attemptDir, proposal: input.proposal });
}

/** 健康的投影刷新：把 candidate 的正文复制进 overlay（dry-run 只认 overlay）。 */
function healthyReproject() {
  return async (input) => {
    const overlayDir = path.join(input.attemptDir, 'code-edit-overlays', 'overlay-' + input.round);
    // overlay 的目录结构与 candidate 一致（pages/ 在根，没有 src/ 这一层）。
    fs.mkdirSync(path.join(overlayDir, 'pages', 'home'), { recursive: true });
    fs.copyFileSync(
      path.join(input.attemptDir, 'candidate', CANDIDATE_RELATIVE),
      path.join(overlayDir, CANDIDATE_RELATIVE),
    );
    return {
      ok: true,
      overlayDir,
      overlayRegistryRoot: overlayDir,
      assetRoots: [overlayDir],
      integrity: 'sha256:' + 'a'.repeat(64),
    };
  };
}

/**
 * 被改坏的投影刷新：**跳过重建**但仍声称成功。
 * 这正是真实世界里最危险的形态（拿旧副本验出假 PASS / 假失败）。
 */
function skippedReproject() {
  return async (input) => {
    const overlayDir = path.join(input.attemptDir, 'code-edit-overlays', 'overlay-' + input.round);
    return {
      ok: true,
      overlayDir,
      overlayRegistryRoot: overlayDir,
      assetRoots: [overlayDir],
      integrity: 'sha256:' + 'a'.repeat(64),
    };
  };
}

/** dry-run 只读 overlay：overlay 里的正文必须与 candidate 一致，否则如实失败。 */
function overlayDryRun() {
  return async (input) => {
    const overlayFile = path.join(input.projection.overlayDir, CANDIDATE_RELATIVE);
    if (!fs.existsSync(overlayFile)) {
      return {
        ok: false,
        code: 'MINI_CHECK_FAILED',
        summary: 'overlay 缺少页面文件（投影没有重建）',
        checks: [{ id: 'mini-check', status: 'fail', message: 'overlay 缺少 ' + CANDIDATE_RELATIVE }],
        issues: [{ code: 'MINI_CHECK_FAILED', path: CANDIDATE_RELATIVE, message: '投影没有重建，overlay 缺文件' }],
      };
    }
    const overlayText = fs.readFileSync(overlayFile, 'utf8');
    const candidateText = fs.readFileSync(path.join(input.attemptDir, 'candidate', CANDIDATE_RELATIVE), 'utf8');
    if (overlayText !== candidateText) {
      return {
        ok: false,
        code: 'MINI_CHECK_FAILED',
        summary: 'overlay 与候选正文不一致（拿旧副本验的）',
        checks: [{ id: 'consistency', status: 'fail', message: 'overlay 与候选不一致' }],
        issues: [{ code: 'MINI_CHECK_FAILED', path: CANDIDATE_RELATIVE, message: 'overlay 与候选正文不一致' }],
      };
    }
    return {
      ok: true,
      code: 'DRY_RUN_OK',
      summary: 'dry-run 通过',
      checks: [{ id: 'mini-check', status: 'pass', message: '静态校验通过' }],
      issues: [],
    };
  };
}

function verifyPass() {
  return async () => ({
    ok: true,
    status: 'PASS',
    code: 'RUNTIME_PASS',
    summary: '微信运行时 PASS',
    pages: [{ route: 'pages/home/index', status: 'PASS' }],
    interactions: [{ label: '真实点击·首页选桌', status: 'PASS' }],
    artifacts: { screenshots: [{ label: '首页', path: 'shots/home.png', bytes: 2048 }] },
  });
}

function compareOk() {
  return async () => ({ ok: true, summary: '可观察项一致', counts: { total: 1, passed: 1 }, checks: [] });
}

/** 一次「真实运行」：走生产 code-loop，落 round.json + replay/round-<n>.json。 */
async function runReal(attempt, overrides) {
  return loop.runCodeLoop(Object.assign({
    attemptDir: attempt.attemptDir,
    attempt: 1,
    maxRounds: 1,
    targetPages: ['home'],
    candidate: { id: 'cand-home', version: '1.0.0' },
    listFiles: listFilesStub(),
    transport: async () => ({ ok: true, proposal: proposalOf(SOURCE_MARKER) }),
    applyEdit: realApply(),
    rollback: (input) => codeEdit.rollback({ attemptDir: input.attemptDir, snapshot: input.snapshot }),
    reproject: healthyReproject(),
    dryRun: overlayDryRun(),
    verify: verifyPass(),
    compare: compareOk(),
  }, overrides || {}));
}

function capturePath(attemptDir, round) {
  return path.join(attemptDir, 'replay', 'round-' + round + '.json');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/* ------------------------------------------------------------------ *
 * 1. 原文层落盘：完整正文（失败轮也能重放的前提）
 * ------------------------------------------------------------------ */

test('原文层：每轮 replay/round-<n>.json 落完整提案正文 + 本轮输入 + 各步结果，且不含 base64', async () => {
  const attempt = makeAttempt('capture');
  const imageBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    (() => {
      const ihdr = Buffer.alloc(25);
      ihdr.write('IHDR', 0, 'latin1');
      ihdr.writeUInt32BE(750, 8);
      ihdr.writeUInt32BE(1334, 12);
      return ihdr;
    })(),
    Buffer.from('tail', 'utf8'),
  ]);
  const result = await runReal(attempt, {
    images: [{ kind: 'reference', mediaType: 'image/png', dataBase64: imageBytes.toString('base64') }],
    instructions: '首屏竖向渐变，左下两行文案',
  });
  assert.equal(result.status, 'PASS');

  assert.equal(fs.existsSync(capturePath(attempt.attemptDir, 1)), true, '每轮都要有原文层文件');
  const capture = readJson(capturePath(attempt.attemptDir, 1));
  assert.equal(capture.schemaVersion, replay.CAPTURE_SCHEMA_VERSION);
  assert.equal(capture.round, 1);
  assert.equal(capture.status, 'PASS');

  // ① 完整提案正文：op/path/content 原样（这是 round.json 里没有的那部分）
  assert.equal(capture.proposal.operations.length, 1);
  assert.equal(capture.proposal.operations[0].op, 'write');
  assert.equal(capture.proposal.operations[0].path, CANDIDATE_RELATIVE);
  assert.equal(capture.proposal.operations[0].content, SOURCE_MARKER, '正文必须原样，不能只留摘要');
  assert.equal(capture.proposal.summary, '竖向渐变与左下两行文案');

  // ② 本轮输入：instructions 原样、targetPages、candidateFiles 的 path+digest、参考图只有指纹
  assert.equal(capture.request.instructions, '首屏竖向渐变，左下两行文案');
  assert.deepEqual(capture.request.targetPages, ['home']);
  assert.equal(capture.request.candidateFiles[0].path, CANDIDATE_RELATIVE);
  assert.match(capture.request.candidateFiles[0].digest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(capture.request.images, [capture.imageDigest], '参考图位置只放 imageDigest');
  assert.equal(capture.imageDigest.mime, 'image/png');
  assert.equal(capture.imageDigest.width, 750);
  assert.equal(capture.imageDigest.height, 1334);
  assert.equal(JSON.stringify(capture).includes(imageBytes.toString('base64').slice(0, 40)), false, '绝不写 base64');

  // ③ 各步结果与对齐摘要都在
  assert.equal(capture.steps.apply.ok, true);
  assert.match(capture.steps.apply.snapshotId, /^snap-/);
  assert.equal(capture.steps.projection.ok, true);
  assert.equal(capture.steps.dryRun.ok, true);
  assert.equal(capture.steps.verify.status, 'PASS');
  assert.equal(capture.steps.observable.ok, true);
  assert.match(capture.proposalDigest, /^sha256:[0-9a-f]{64}$/);

  // ④ 权限：POSIX 上必须是 0700/0600；NTFS 上 mode 语义有限，只要求「尽力设过」
  const dirMode = fs.statSync(path.join(attempt.attemptDir, 'replay')).mode & 0o777;
  const fileMode = fs.statSync(capturePath(attempt.attemptDir, 1)).mode & 0o777;
  if (process.platform !== 'win32') {
    assert.equal(dirMode, 0o700, '目录必须是 0700');
    assert.equal(fileMode, 0o600, '文件必须是 0600');
  } else {
    // Windows：确保没有任何 chmod 报错把落盘搞挂（文件存在即为尽力而为成功）
    assert.ok(fileMode > 0);
  }
  // 终态证据里登记了原文层位置（相对路径）
  const finalEvidence = readJson(path.join(attempt.attemptDir, 'code-loop', 'code-loop.json'));
  assert.deepEqual(finalEvidence.replay, {
    relative: 'replay',
    schemaVersion: replay.CAPTURE_SCHEMA_VERSION,
    rounds: 1,
  });
});

/* ------------------------------------------------------------------ *
 * 2. 零原文守卫：整棵 replay/ 目录扫一遍
 * ------------------------------------------------------------------ */

test('零原文守卫：整棵 replay/ 目录不含 base64 特征串，也不含 data:image', async () => {
  const attempt = makeAttempt('guard');
  const imageBytes = Buffer.alloc(600, 0x41); // 600 字节，base64 会是 800 字符连续段
  imageBytes[0] = 0x89;
  await runReal(attempt, {
    images: [
      { kind: 'reference', mediaType: 'image/png', dataBase64: imageBytes.toString('base64') },
    ],
  });

  const replayDir = path.join(attempt.attemptDir, 'replay');
  const files = fs.readdirSync(replayDir);
  assert.ok(files.includes('round-1.json'));
  const combined = files.map((name) => fs.readFileSync(path.join(replayDir, name), 'utf8')).join('\n');
  assert.equal(/[A-Za-z0-9+/]{200,}={0,2}/.test(combined), false, 'replay/ 不得出现 ≥200 字符 base64 连续段');
  assert.equal(combined.includes('data:image'), false, 'replay/ 不得出现 dataURL');
  assert.equal(combined.includes(imageBytes.toString('base64').slice(0, 32)), false, '参考图正文绝不落盘');
  // 原文层同样不许夹带本机绝对路径（与 round.json 同一条纪律）
  assert.equal(/[A-Za-z]:[\\/]/.test(combined), false, 'replay/ 不得出现盘符路径');
  assert.equal(combined.includes(attempt.root.replace(/\\/g, '/')), false, 'replay/ 不得出现 attempt 根绝对路径');
});

/* ------------------------------------------------------------------ *
 * 3. 失败轮：回滚不得删除原文层
 * ------------------------------------------------------------------ */

test('失败轮：回滚删掉了候选正文，但 replay/round-1.json 里的提案正文仍在', async () => {
  const attempt = makeAttempt('failround');
  const result = await runReal(attempt, {
    verify: async () => ({
      ok: false,
      status: 'FAIL',
      code: 'RUNTIME_FAIL',
      summary: '微信运行时 FAIL：首页交互未通过',
      pages: [{ route: 'pages/home/index', status: 'PASS' }],
      interactions: [{ label: '真实点击·首页选桌', status: 'FAIL' }],
      artifacts: { screenshots: [] },
    }),
  });

  assert.equal(result.status, 'FAIL');
  assert.equal(result.rollback.ok, true);
  // 真实回滚：候选正文被恢复成应用之前
  assert.equal(
    fs.readFileSync(path.join(attempt.candidateDir, CANDIDATE_RELATIVE), 'utf8').trim(),
    '<view>before</view>',
    '回滚必须把候选正文恢复回去',
  );
  // 原文层仍在，且完整正文可读
  const capture = readJson(capturePath(attempt.attemptDir, 1));
  assert.equal(capture.proposal.operations[0].content, SOURCE_MARKER, '失败轮也必须留全文，否则无法重放');
  assert.equal(capture.steps.verify.status, 'FAIL');
  // 注意：round.json 的**逐步**记录是准确的（verify.status=FAIL），但顶层 `status` 在
  // 「已用满轮次」这条路径上仍写 NOT_RUN —— 这是本次改动之前就有的行为（写 FAIL 后没有再
  // 回写 round.json），按「既有行为不变」不动它；原文层与最终 code-loop.json 都是准确的。
  const roundRecord = readJson(path.join(attempt.attemptDir, 'code-loop', 'round-1', 'round.json'));
  assert.equal(roundRecord.verify.status, 'FAIL');
  assert.equal(readJson(path.join(attempt.attemptDir, 'code-loop', 'code-loop.json')).status, 'FAIL');
});

/* ------------------------------------------------------------------ *
 * 4. 重放器自身边界：require 白名单（不可能联网）
 * ------------------------------------------------------------------ */

test('重放模块只 require node:fs/node:path/node:crypto，且源码里没有任何网络/进程入口', () => {
  const source = fs.readFileSync(REPLAY_MODULE, 'utf8');
  const required = [...source.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((match) => match[1]);
  assert.ok(required.length > 0, '至少要读到 require');
  assert.deepEqual(
    [...new Set(required)].sort(),
    ['node:crypto', 'node:fs', 'node:path'],
    'replay 模块的 require 白名单只允许 node:fs/node:path/node:crypto（业务模块一律注入）',
  );
  for (const banned of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dns', 'node:child_process', 'node:worker_threads']) {
    assert.equal(required.includes(banned), false, '不得 require ' + banned);
    assert.equal(source.includes(banned), false, '源码里不得出现 ' + banned);
  }
  assert.equal(/\bfetch\s*\(/.test(source), false, '不得出现 fetch(');
  assert.equal(source.includes('globalThis.fetch'), false, '不得访问 globalThis.fetch');

  // CLI 入口同样不许引入网络模块（它只组装本地依赖）
  const cliSource = fs.readFileSync(CLI, 'utf8');
  for (const banned of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dns']) {
    assert.equal(cliSource.includes(banned), false, 'CLI 不得出现 ' + banned);
  }
  assert.equal(/\bfetch\s*\(/.test(cliSource), false, 'CLI 不得出现 fetch(');
});

/* ------------------------------------------------------------------ *
 * 5. 离线重放：只读 capture、不就地重放、逐步一致
 * ------------------------------------------------------------------ */

function replayDeps(overrides) {
  return Object.assign({
    applyEdit: realApply(),
    rollback: (input) => codeEdit.rollback({ attemptDir: input.attemptDir, snapshot: input.snapshot }),
    reproject: healthyReproject(),
    dryRun: overlayDryRun(),
    verify: verifyPass(),
    compare: compareOk(),
  }, overrides || {});
}

function replayOnce(attempt, deps) {
  return replay.replayRound({
    attemptDir: attempt.attemptDir,
    round: 1,
    runCodeLoop: loop.runCodeLoop,
    deps,
    // 真实写前快照 → 真实 code-edit 回滚，把工作树退回「应用之前」
    revertToSnapshot: (input) => codeEdit.rollback({ attemptDir: input.attemptDir, snapshotId: input.snapshotId }),
  });
}

test('离线重放：只读 capture、不动原 candidate/，并逐步对齐 round.json', async () => {
  const attempt = makeAttempt('replay-ok');
  const real = await runReal(attempt);
  assert.equal(real.status, 'PASS');
  const candidateBefore = replay.treeDigest(attempt.candidateDir);
  const captureBefore = replay.sha256OfFile(capturePath(attempt.attemptDir, 1));

  const summary = await replayOnce(attempt, replayDeps());
  assert.equal(summary.ok, true, JSON.stringify(summary).slice(0, 400));
  // ① 只读自证
  assert.equal(summary.captureUnchanged, true, '重放不得改动 capture');
  assert.equal(replay.sha256OfFile(capturePath(attempt.attemptDir, 1)), captureBefore);
  // ② 不就地重放
  assert.equal(summary.candidateUntouched, true, '重放不得改写原 candidate/');
  assert.equal(replay.treeDigest(attempt.candidateDir), candidateBefore);
  // ③ 逐步对照
  assert.deepEqual(summary.comparison.map((row) => row.step), ['apply', 'projection', 'dryRun', 'verify', 'observable']);
  assert.equal(summary.stepsMatch, true, '重放的各步结果必须与原运行一致：' + JSON.stringify(summary.comparison));
  assert.equal(summary.replay.status, 'PASS');
  assert.equal(summary.replay.stage, null);
  assert.equal(summary.revertedToSnapshot.ok, true);
  assert.equal(summary.revertedToSnapshot.skipped, false, '有写前快照就必须真的回退到应用之前');
});

/* ------------------------------------------------------------------ *
 * 6. 防表演 / 因果判据：同一 capture，逻辑一改就翻结果
 * ------------------------------------------------------------------ */

test('防表演：同一份 capture，投影刷新被改坏 → 复现同一失败形态；还原 → 转绿', async () => {
  const attempt = makeAttempt('causality');
  const real = await runReal(attempt);
  assert.equal(real.status, 'PASS');
  const captureBefore = replay.sha256OfFile(capturePath(attempt.attemptDir, 1));

  /** 同一份 deps 连跑两次：两次结果必须逐字一致（否则「复现」就是碰运气）。 */
  const runTwice = async (deps) => {
    const one = await replayOnce(attempt, deps);
    const two = await replayOnce(attempt, deps);
    assert.deepEqual(one.replay, two.replay, '同一 capture + 同一逻辑，重放结果必须完全一致');
    assert.equal(one.captureUnchanged, true);
    assert.equal(two.captureUnchanged, true);
    assert.equal(one.candidateUntouched, true);
    return one;
  };

  // ① 干净逻辑 → 绿（这是基准，也是「还原后转绿」的同一条路径）
  const healthy = await runTwice(replayDeps());
  assert.equal(healthy.replay.status, 'PASS', '原逻辑重放必须复现 PASS');
  assert.equal(healthy.replay.stage, null);
  assert.equal(healthy.stepsMatch, true);

  // ② 故障 A：投影刷新被「跳过」（声称成功但不重建 overlay）→ dry-run 拿旧副本，必须失败
  const skipped = await runTwice(replayDeps({ reproject: skippedReproject() }));
  assert.equal(skipped.replay.status, 'FAIL', '投影没重建必须失败（不允许假 PASS）');
  assert.equal(skipped.replay.stage, 'dry-run', '失败形态必须落在 dry-run 这一步');
  assert.equal(skipped.stepsMatch, false, '与原记录不一致时不能报「一致」');

  // ③ 故障 B：投影刷新直接报错 → 失败形态跟着换到 projection 这一步
  const projectionBroken = await runTwice(replayDeps({
    reproject: async () => ({ ok: false, code: loop.CODES.PROJECTION_FAILED, message: '投影重建失败（故障注入）' }),
  }));
  assert.equal(projectionBroken.replay.status, 'FAIL');
  assert.equal(projectionBroken.replay.stage, 'projection');
  assert.equal(projectionBroken.replay.code, loop.CODES.PROJECTION_FAILED);

  // ④ 「同 code + 同 stage」才算复现：不同故障 → 形态必须不同；同一故障 → 形态必须相同
  assert.notEqual(skipped.replay.stage, projectionBroken.replay.stage);
  assert.notEqual(skipped.replay.code, projectionBroken.replay.code);

  // ⑤ 还原 → 必须转绿（同一 capture，两次结果相反，才证明重放真的能定因果）
  const restored = await runTwice(replayDeps());
  assert.equal(restored.replay.status, 'PASS');
  assert.notEqual(skipped.replay.status, restored.replay.status);
  assert.deepEqual(restored.replay, healthy.replay, '还原后必须回到与基准完全相同的形态');

  // ⑥ 整个过程 capture 一次都没被改写（重放器不可能靠改证据「变好」）
  assert.equal(replay.sha256OfFile(capturePath(attempt.attemptDir, 1)), captureBefore);
});

/* ------------------------------------------------------------------ *
 * 7. 失败闭合：缺 capture / 形态非法 / 路径非法 / 缺编排入口
 * ------------------------------------------------------------------ */

test('重放器 fail-closed：缺 capture、形态非法、attemptDir 非法、缺编排入口都结构化拒绝', async () => {
  const attempt = makeAttempt('closed');
  // 还没跑过任何一轮 → 没有 capture
  const missing = await replay.replayRound({
    attemptDir: attempt.attemptDir,
    round: 1,
    runCodeLoop: loop.runCodeLoop,
    deps: {},
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'REPLAY_CAPTURE_MISSING');

  // 形态非法（schemaVersion 不对）
  fs.mkdirSync(path.join(attempt.attemptDir, 'replay'), { recursive: true });
  fs.writeFileSync(capturePath(attempt.attemptDir, 1), JSON.stringify({ schemaVersion: 'x', proposal: null }), 'utf8');
  const invalid = await replay.replayRound({ attemptDir: attempt.attemptDir, round: 1, runCodeLoop: loop.runCodeLoop });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'REPLAY_CAPTURE_INVALID');

  // 路径/参数非法
  assert.equal((await replay.replayRound({ attemptDir: 'relative/dir', round: 1, runCodeLoop: loop.runCodeLoop })).code, 'REPLAY_INPUT_INVALID');
  assert.equal((await replay.replayRound({ attemptDir: attempt.attemptDir, round: 0, runCodeLoop: loop.runCodeLoop })).code, 'REPLAY_INPUT_INVALID');
  assert.equal((await replay.replayRound({ attemptDir: attempt.attemptDir, round: 1 })).code, 'REPLAY_INPUT_INVALID');

  // readCapture 本身也拒绝越界参数
  assert.equal(replay.readCapture('relative', 1).code, 'REPLAY_INPUT_INVALID');
  assert.equal(replay.readCapture(attempt.attemptDir, 1.5).code, 'REPLAY_INPUT_INVALID');
});

/* ------------------------------------------------------------------ *
 * 8. CLI：参数纪律（不跑 Composer 的那几条路径）
 * ------------------------------------------------------------------ */

test('CLI：--help 退 0、未知参数退 2、缺 capture 退 3（不联网、不跑模型）', () => {
  const help = execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.match(help, /--attempt/);
  assert.match(help, /--round/);

  const attempt = makeAttempt('cli');
  let usageExit = 0;
  try {
    execFileSync(process.execPath, [CLI, '--nope'], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    usageExit = error.status;
  }
  assert.equal(usageExit, 2, '未知参数必须退 2');

  let missingExit = 0;
  let stderr = '';
  try {
    execFileSync(process.execPath, [CLI, '--attempt', attempt.attemptDir, '--round', '1'], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    missingExit = error.status;
    stderr = String(error.stderr || '');
  }
  assert.equal(missingExit, 3, '没有 capture 时必须退 3');
  assert.match(stderr, /REPLAY_CAPTURE_MISSING/);
});
