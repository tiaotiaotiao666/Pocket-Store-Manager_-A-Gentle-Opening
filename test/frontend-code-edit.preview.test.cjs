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
  assert.ok(fs.existsSync(dryEvidence), '必须写 dry-run 证据（adopt 的 latestDryRun 读它）');
  assert.ok(fs.existsSync(runtimeEvidence), '必须写 runtime 证据（adopt 的 latestRuntimeEvidence 读它）');
  const runtime = JSON.parse(fs.readFileSync(runtimeEvidence, 'utf8'));
  assert.equal(runtime.status, 'NOT_RUN', 'runtime 证据必须如实为 NOT_RUN（让 adopt 走 partialConfirmed）');
  assert.equal(runtime.previewOnly, true);
});

test('预览模式关闭或非 true 时，完整流程必须照跑（默认行为不变）', async (t) => {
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
