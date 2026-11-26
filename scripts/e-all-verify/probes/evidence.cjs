'use strict';

/**
 * E 组：证据面（提交后写入 / 陈旧证据 / partial 未确认 / 导出树篡改 / 证据诚实性）。
 *
 * 冻结口径（rev15 §14.5 + F3/F4）：
 *  - 写(可多次) → derive bundle → source.check → composer.dry-run → mini/output → submit → (wechat) → adopt；
 *  - 提交/采用后再写 = `AGENT_ATTEMPT_IMMUTABLE`；重复提交 = `AGENT_RUN_ALREADY_SUBMITTED`；
 *  - 证据与当前 revision/treeDigest 不一致 = `AGENT_EVIDENCE_STALE` + issue `EVIDENCE_STALE_RERUN_CHECKS`
 *    + nextAction `rerun-checks`，不得自动补 bundle、不得静默放行；
 *  - 运行时证据 BLOCKED/NOT_RUN 时 adopt 必须显式 partialConfirmed（否则 `AGENT_PARTIAL_CONFIRM_REQUIRED`）。
 */

const fs = require('node:fs');
const path = require('node:path');

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual, assertRejected } = require('../lib/harness.cjs');

const GROUP = 'evidence';
const coordinatorMod = fixture.loadCoordinator();

function workspace(prefix, options) {
  const opts = options || {};
  const ws = fixture.createWorkspace({ prefix });
  const checks = opts.checks === undefined ? fixture.createFakeChecks() : opts.checks;
  const coordinator = coordinatorMod.createRunCoordinator({
    userDataDir: ws.userDataDir,
    ...(checks ? { checks: checks.registry || checks } : {}),
  });
  const started = fixture.startRunWith(coordinator, ws.projectId);
  const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, started.ctx);
  return { ws, checks, coordinator, attemptDir, ...started };
}

/** 写一版 + 跑完四项检查，得到一个"可提交"的现场。 */
async function readyToSubmit(stack) {
  await fixture.writeFilesBatched(stack.coordinator, stack.ctx, [
    { path: 'pages/menu/index.wxml', content: '<view class="probe">menu v2</view>\n' },
  ]);
  await fixture.runFourChecks(stack.coordinator, stack.ctx);
}

const CASES = [
  {
    id: 'E01',
    group: GROUP,
    title: '已提交后写入 / 重复提交 / 继续回合：一律冻结码拒绝，候选树与元数据零写入',
    expected: 'write_files → AGENT_ATTEMPT_IMMUTABLE；submit 二次 → AGENT_RUN_ALREADY_SUBMITTED；continueTurn → AGENT_ATTEMPT_IMMUTABLE',
    run: async ({ log, onCleanup }) => {
      const stack = workspace('e01');
      onCleanup(stack.ws.dispose);
      await readyToSubmit(stack);
      const submitted = stack.coordinator.submitAttempt({ ...stack.ctx, targetPage: 'menu' });
      assertEqual(submitted.ok, true, '首次提交必须成功：' + JSON.stringify(submitted).slice(0, 300));
      assertEqual(submitted.status, 'submitted', '提交成功体必须如实给出 status=submitted');
      assertEqual(typeof submitted.exportRelative === 'string' && !path.isAbsolute(submitted.exportRelative), true,
        '提交返回的 exportRelative 必须是相对路径');
      const before = fixture.snapshotAttempt(stack.attemptDir);

      const write = await stack.coordinator.invokeTool({
        ...stack.ctx, tool: 'write_files', args: { changes: [{ path: 'pages/menu/index.wxml', content: 'x' }] },
      });
      log.step('提交后写入', { ok: write.ok, code: write.code });
      assertRejected(write, ['AGENT_ATTEMPT_IMMUTABLE'], '提交后写入必须 AGENT_ATTEMPT_IMMUTABLE');

      const twice = stack.coordinator.submitAttempt({ ...stack.ctx, targetPage: 'menu' });
      log.step('重复提交', { ok: twice.ok, code: twice.code });
      assertEqual(twice.ok, false, '重复提交不得冒充成功');
      assertEqual(twice.code, 'AGENT_RUN_ALREADY_SUBMITTED', '重复提交必须是 AGENT_RUN_ALREADY_SUBMITTED');

      const turn = await stack.coordinator.continueTurn({ ...stack.ctx, utterance: '再改一版' });
      log.step('提交后继续回合', { ok: turn.ok, code: turn.code });
      assertRejected(turn, ['AGENT_ATTEMPT_IMMUTABLE'], '提交后不得再开回合');

      const after = fixture.snapshotAttempt(stack.attemptDir);
      const diff = fixture.diffSnapshots(
        { ...before.candidate },
        { ...after.candidate },
      );
      assertEqual(JSON.stringify(diff), JSON.stringify({ added: [], removed: [], changed: [] }), '候选树不得被改写');
      assertEqual(fixture.metaChangedKeys(before.meta, after.meta).join(','), '',
        '被拒的写入不得改 attempt.json：' + fixture.metaChangedKeys(before.meta, after.meta).join(','));
      return {
        detail: '提交后写入 IMMUTABLE、重复提交 ALREADY_SUBMITTED、继续回合 IMMUTABLE；候选树与元数据零变化',
        observed: { exportRelative: submitted.exportRelative },
      };
    },
  },
  {
    id: 'E02',
    group: GROUP,
    title: '陈旧证据：检查后写入 → submit 必须 AGENT_EVIDENCE_STALE + EVIDENCE_STALE_RERUN_CHECKS + rerun-checks（重跑后才放行）',
    expected: 'stale submit 被拒并给出 issue/nextAction；重跑四项检查后 submit 成功',
    run: async ({ log, onCleanup }) => {
      const stack = workspace('e02');
      onCleanup(stack.ws.dispose);
      await fixture.writeFilesBatched(stack.coordinator, stack.ctx, [
        { path: 'pages/menu/index.wxml', content: '<view>v1</view>\n' },
      ]);
      await fixture.runFourChecks(stack.coordinator, stack.ctx);

      // 检查之后又写一次 → revision/treeDigest 变了，证据立刻过期。
      const write = await stack.coordinator.invokeTool({
        ...stack.ctx, tool: 'write_files', args: { changes: [{ path: 'pages/menu/index.wxml', content: '<view>v2</view>\n' }] },
      });
      assertEqual(write.ok, true, '检查后写入本身是允许的（写入即失效）');

      const stale = stack.coordinator.submitAttempt({ ...stack.ctx, targetPage: 'menu' });
      log.step('陈旧证据提交', { ok: stale.ok, code: stale.code, nextAction: stale.nextAction, issues: stale.issues });
      assertRejected(stale, ['AGENT_EVIDENCE_STALE'], '陈旧证据提交必须 AGENT_EVIDENCE_STALE');
      assertEqual(stale.nextAction, 'rerun-checks', 'nextAction 必须是 rerun-checks');
      assertEqual(Array.isArray(stale.issues) && stale.issues.some((item) => item.code === 'EVIDENCE_STALE_RERUN_CHECKS'), true,
        '必须带 issue code EVIDENCE_STALE_RERUN_CHECKS');

      await fixture.runFourChecks(stack.coordinator, stack.ctx);
      const fresh = stack.coordinator.submitAttempt({ ...stack.ctx, targetPage: 'menu' });
      log.step('重跑后提交', { ok: fresh.ok, code: fresh.code });
      assertEqual(fresh.ok, true, '重跑检查后必须能提交：' + JSON.stringify(fresh).slice(0, 200));
      return {
        detail: '陈旧证据被 AGENT_EVIDENCE_STALE 拦下（issue + rerun-checks），重跑检查后提交成功',
        observed: { issues: stale.issues, nextAction: stale.nextAction },
      };
    },
  },
  {
    id: 'E03',
    group: GROUP,
    title: 'partial 未确认：运行时证据 BLOCKED/NOT_RUN 时 adopt 必须 AGENT_PARTIAL_CONFIRM_REQUIRED，确认后才推进版本',
    expected: '无 partialConfirmed → AGENT_PARTIAL_CONFIRM_REQUIRED/confirm-partial；partialConfirmed:true → 采用成功且版本指针推进',
    run: async ({ log, onCleanup }) => {
      const stack = workspace('e03');
      onCleanup(stack.ws.dispose);
      await readyToSubmit(stack);
      const submitted = stack.coordinator.submitAttempt({ ...stack.ctx, targetPage: 'menu' });
      assertEqual(submitted.ok, true, '提交必须成功');
      assertEqual(submitted.partial, true, '替身检查的运行时证据是 BLOCKED，提交必须如实标 partial=true');

      const blocked = stack.coordinator.adoptAttempt({ ...stack.ctx, targetPage: 'menu' });
      log.step('未确认 partial 的采用', { ok: blocked.ok, code: blocked.code, nextAction: blocked.nextAction });
      assertRejected(blocked, ['AGENT_PARTIAL_CONFIRM_REQUIRED'], '未确认 partial 必须 AGENT_PARTIAL_CONFIRM_REQUIRED');
      assertEqual(blocked.nextAction, 'confirm-partial', 'nextAction 必须是 confirm-partial');
      const stillSubmitted = fixture.readJson(fixture.attemptFileOf(stack.ws.userDataDir, stack.ws.projectId, stack.ctx));
      assertEqual(stillSubmitted.status, 'submitted', '被拒的采用不得改动 attempt 状态');

      const adopted = stack.coordinator.adoptAttempt({ ...stack.ctx, targetPage: 'menu', partialConfirmed: true });
      log.step('确认 partial 后采用', { ok: adopted.ok, code: adopted.code, version: adopted.adoptedVersionId });
      assertEqual(adopted.ok, true, '显式确认后必须能采用：' + JSON.stringify(adopted).slice(0, 300));
      assertEqual(adopted.previousVersionId, 'v1', '采用必须记录之前的版本');
      assertEqual(adopted.adoptedVersionId, 'v2', '采用必须推进到新版本');
      const afterMeta = fixture.readJson(fixture.attemptFileOf(stack.ws.userDataDir, stack.ws.projectId, stack.ctx));
      assertEqual(afterMeta.status, 'adopted', 'attempt 状态必须变为 adopted');
      return {
        detail: '未确认 partial 被拒（confirm-partial）、状态不动；确认后 v1→v2 采用成功',
        observed: { blocked: blocked.code, nextAction: blocked.nextAction, adoptedVersionId: adopted.adoptedVersionId },
      };
    },
  },
  {
    id: 'E04',
    group: GROUP,
    title: '导出树被篡改：adopt 必须 AGENT_EVIDENCE_STALE（导出摘要校验生效），且不得静默采用',
    expected: '提交后改动导出目录文件 → adopt（即便 partialConfirmed:true）仍 AGENT_EVIDENCE_STALE + rerun-checks',
    run: async ({ log, onCleanup }) => {
      const stack = workspace('e04');
      onCleanup(stack.ws.dispose);
      await readyToSubmit(stack);
      const submitted = stack.coordinator.submitAttempt({ ...stack.ctx, targetPage: 'menu' });
      assertEqual(submitted.ok, true, '提交必须成功');
      const exportDir = path.join(stack.attemptDir, submitted.exportRelative);
      assertEqual(fs.existsSync(exportDir), true, '提交必须在候选树内产出导出目录：' + submitted.exportRelative);
      const files = fs.readdirSync(exportDir);
      log.step('导出目录', { relative: submitted.exportRelative, files });

      // 篡改导出树（只改一个字节也算）。
      const victim = path.join(exportDir, files[0]);
      const original = fs.readFileSync(victim);
      fs.writeFileSync(victim, Buffer.concat([original, Buffer.from('\n/* tampered by e-all probe */\n')]));
      const tamperedDigestMismatch = true;

      const adopted = stack.coordinator.adoptAttempt({ ...stack.ctx, targetPage: 'menu', partialConfirmed: true });
      log.step('篡改后采用', { ok: adopted.ok, code: adopted.code, nextAction: adopted.nextAction });
      assertEqual(adopted.ok, false, '导出树被篡改后不得采用成功');
      assertRejected(adopted, ['AGENT_EVIDENCE_STALE', 'AGENT_ADOPTION_FAILED'], '篡改必须被摘要校验拦住');
      const meta = fixture.readJson(fixture.attemptFileOf(stack.ws.userDataDir, stack.ws.projectId, stack.ctx));
      assertEqual(meta.status, 'submitted', '被拒的采用不得把 attempt 改成 adopted');

      // 还原后（重新跑检查）应能恢复，证明拒绝来自"摘要不一致"而不是别的偶发错误。
      fs.writeFileSync(victim, original);
      assertEqual(tamperedDigestMismatch, true, '篡改标记');
      await fixture.runFourChecks(stack.coordinator, stack.ctx);
      // 提交记录本身已存在（重复提交会被 AGENT_RUN_ALREADY_SUBMITTED 拒），所以直接走采用。
      const recovered = stack.coordinator.adoptAttempt({ ...stack.ctx, targetPage: 'menu', partialConfirmed: true });
      log.step('还原后恢复', { ok: recovered.ok, code: recovered.code, version: recovered.adoptedVersionId });
      assertEqual(recovered.ok, true, '导出树还原并重跑检查后必须能恢复：' + JSON.stringify(recovered).slice(0, 200));
      return {
        detail: '导出树篡改 → AGENT_EVIDENCE_STALE 且 attempt 仍 submitted；还原+重跑检查后可正常采用',
        observed: { tamperCode: adopted.code, nextAction: adopted.nextAction || null, recoveredVersion: recovered.adoptedVersionId },
      };
    },
  },
  {
    id: 'E05',
    group: GROUP,
    title: '证据诚实性：无证据时 checks 全 NOT_RUN + partial=true；verify_wechat 先于 dry-run 必须先拒（runner 零调用）',
    expected: 'checks 四项 NOT_RUN、partial=true；verify_wechat 在无导出树时 AGENT_CHECK_UNKNOWN 且 checks.verifyWechat 调用 0 次',
    run: async ({ log, onCleanup }) => {
      const stack = workspace('e05');
      onCleanup(stack.ws.dispose);
      const view = stack.coordinator.getCandidateView(stack.ctx);
      assertEqual(view.ok, true, '视图必须可读');
      assertEqual(view.partial, true, '没有运行时证据必须 partial=true');
      assertEqual(view.checks.every((item) => item.status === 'NOT_RUN'), true,
        '没有证据时四项检查必须是 NOT_RUN（不得冒充 PASS）');

      const wechat = await stack.coordinator.invokeTool({
        ...stack.ctx, tool: 'verify_wechat', args: { appId: 'wxe2eprobe0000000' },
      });
      log.step('无导出树时 verify_wechat', { ok: wechat.ok, code: wechat.code, message: wechat.message });
      assertEqual(wechat.ok, false, '没有导出树时 verify_wechat 必须被拒');
      assertEqual(['AGENT_CHECK_UNKNOWN', 'AGENT_RUNTIME_TOOL_MISSING', 'AGENT_PAYLOAD_INVALID'].includes(wechat.code), true,
        '必须是冻结码，实际 ' + wechat.code);
      assertEqual(stack.checks.state.calls.filter((item) => item === 'wechat.verify').length, 0,
        '先拒后跑：runner 的 wechat.verify 调用次数必须为 0');

      const afterView = stack.coordinator.getCandidateView(stack.ctx);
      assertEqual(afterView.checks.every((item) => item.status === 'NOT_RUN'), true,
        '被拒的微信验证不得留下任何 PASS 证据');
      return {
        detail: '无证据 → 四项 NOT_RUN + partial=true；verify_wechat 被冻结码拒绝且 runner 零调用',
        observed: { code: wechat.code, calls: stack.checks.state.calls },
      };
    },
  },
  {
    id: 'E06',
    group: GROUP,
    title: '同源导出绑定（t9/F2）：adopt 重算的 exportTreeDigest 落盘并经 getAttemptState 只读暴露，且与源码树 treeDigest 不混同',
    expected: 'adopt 返回 exportTreeDigest/exportRelative；attempt.json 与 getAttemptState 三处一致；exportTreeDigest ≠ treeDigest；无路径泄漏',
    run: async ({ log, onCleanup }) => {
      const stack = workspace('e06');
      onCleanup(stack.ws.dispose);
      await readyToSubmit(stack);
      const submitted = stack.coordinator.submitAttempt({ ...stack.ctx, targetPage: 'menu' });
      assertEqual(submitted.ok, true, '提交必须成功');
      assertEqual(typeof submitted.exportTreeDigest === 'string', true, '提交证据必须带 exportTreeDigest');
      assertEqual(typeof submitted.exportRelative === 'string', true, '提交证据必须带 exportRelative');

      const adopted = stack.coordinator.adoptAttempt({ ...stack.ctx, targetPage: 'menu', partialConfirmed: true });
      assertEqual(adopted.ok, true, '采用必须成功：' + JSON.stringify(adopted).slice(0, 240));
      log.step('采用结果摘要', {
        adoptedVersionId: adopted.adoptedVersionId,
        treeDigest: String(adopted.treeDigest).slice(0, 20),
        exportTreeDigest: String(adopted.exportTreeDigest).slice(0, 20),
      });
      assertEqual(typeof adopted.exportTreeDigest === 'string' && adopted.exportTreeDigest.length > 0, true,
        'adopt 必须回传重算后的 exportTreeDigest');
      assertEqual(adopted.exportTreeDigest === submitted.exportTreeDigest, true,
        'adopt 重算值必须与提交证据一致（同源导出判据）');
      assertEqual(adopted.exportTreeDigest !== adopted.treeDigest, true,
        '导出树摘要必须与源码树 treeDigest 不混同（两者语义不同）');

      const meta = fixture.readJson(fixture.attemptFileOf(stack.ws.userDataDir, stack.ws.projectId, stack.ctx));
      const metaExport = meta.exportTreeDigest || (meta.submission && meta.submission.exportTreeDigest);
      assertEqual(metaExport === adopted.exportTreeDigest, true, 'attempt.json 必须落盘同一 exportTreeDigest');

      const state = stack.coordinator.getAttemptState(stack.ctx);
      const view = state && state.attempt ? state.attempt : state;
      log.step('getAttemptState 顶层字段', {
        exportTreeDigest: String(view.exportTreeDigest || '').slice(0, 20),
        exportRelative: view.exportRelative,
        status: view.status,
      });
      assertEqual(view.exportTreeDigest === adopted.exportTreeDigest, true,
        'getAttemptState 必须只读暴露 adopt 重算的 exportTreeDigest');
      assertEqual(typeof view.exportRelative === 'string' && view.exportRelative.length > 0, true,
        'getAttemptState 必须暴露 exportRelative（UI 才能指向导出目录）');
      fixture.assertNoLeak(state, [stack.ws.userDataDir, fixture.REPO], 'attempt 只读视图不得含绝对路径');

      // 独立重算（不信字段存在）：按同一 treeSha256 口径、排除 compose 自身的 Lock/报告三件套，
      // 自己在磁盘上算一遍，必须与落盘值一致；不排除时摘要必须不同（证明排除项是真的，不是巧合相同）。
      const composerDigest = require(path.join(fixture.REPO, 'scripts', 'composer', 'digest.cjs'));
      const exportRoot = path.join(stack.attemptDir, adopted.exportRelative);
      assertEqual(fs.existsSync(exportRoot), true, '导出根必须真实存在：' + adopted.exportRelative);
      const excludes = ['composition.lock.json', 'generation-report.json', '生成报告.md'];
      const recomputed = composerDigest.treeSha256(exportRoot, { exclude: excludes });
      const naive = composerDigest.treeSha256(exportRoot, {});
      log.step('独立重算导出摘要', {
        persisted: String(adopted.exportTreeDigest).slice(0, 16),
        recomputed: String(recomputed).slice(0, 16),
        naive: String(naive).slice(0, 16),
      });
      assertEqual(recomputed === adopted.exportTreeDigest, true,
        '独立按同口径重算的 exportTreeDigest 必须等于落盘值（' + String(recomputed).slice(0, 16) + '）');
      const hasExcluded = excludes.some((name) => fs.existsSync(path.join(exportRoot, name)));
      assertEqual(hasExcluded ? naive !== recomputed : true, true,
        hasExcluded
          ? '不排除 Lock/报告时摘要必须不同，证明排除清单真实生效而非巧合一致'
          : '导出树里没有 Lock/报告（compose 未写），排除清单此时不影响摘要');
      const dryRunFile = fixture.readJsonOrNull(path.join(stack.attemptDir, 'verification', 'checks', 'composer.dry-run.json'));
      assertEqual(!!dryRunFile, true, '必须有 checks/composer.dry-run.json 证据');
      assertEqual(dryRunFile.exportTreeDigest === adopted.exportTreeDigest, true,
        'dry-run 证据摘要必须与 adopt 重算值一致（四方之一），实际 '
        + String(dryRunFile.exportTreeDigest).slice(0, 24));
      const submission = fixture.readJsonOrNull(path.join(stack.attemptDir, 'verification', 'submission.json'));
      assertEqual(!!submission, true, '必须有 verification/submission.json 提交证据');
      assertEqual(submission.exportTreeDigest === adopted.exportTreeDigest, true,
        '提交证据摘要必须与 adopt 重算值一致（四方之二）');
      return {
        detail: '四方一致（提交证据/dry-run 证据/adopt 重算/attempt.json+getAttemptState），且独立重算命中、排除清单生效、与源码树摘要不混同',
        observed: {
          exportTreeDigest: String(adopted.exportTreeDigest).slice(0, 24),
          treeDigest: String(adopted.treeDigest).slice(0, 24),
          exportRelative: adopted.exportRelative,
          excludesApplied: naive !== recomputed,
        },
      };
    },
  },
];

module.exports = { GROUP, CASES };
