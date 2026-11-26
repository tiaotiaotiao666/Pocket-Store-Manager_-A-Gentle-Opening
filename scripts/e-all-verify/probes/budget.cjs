'use strict';

/**
 * B 组：direct 回合预算（F3）——"没有免费重试"。
 *
 * 冻结事实（contracts/workspace-agent.v1.json#directLifecycle.budget）：
 *  - 预算单位是"已预留回合数"，持久化在 attempt.json#directTurns；
 *  - startRun 占第 1 个，最多一次成功的 continueTurn（第 2 个），第 3 次起恒为 AGENT_TURN_LIMIT；
 *  - 失败/取消/进程重开（新建 coordinator 实例）都不回退；
 *  - 预留写盘失败 → 直接拒绝（AGENT_IO_FAILED/AGENT_TXN_ABORTED），且**零模型调用**。
 */

const fs = require('node:fs');

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual, assertCode, assertRejected } = require('../lib/harness.cjs');

const GROUP = 'core-negative';
const coordinatorMod = fixture.loadCoordinator();

function newStack(prefix, modeFor) {
  const ws = fixture.createWorkspace({ prefix });
  const direct = fixture.createDirectHarness({ modeFor: modeFor || (() => 'ok') });
  const coordinator = coordinatorMod.createRunCoordinator({
    userDataDir: ws.userDataDir,
    directRuntime: direct.runtime,
  });
  const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);
  return { ws, direct, coordinator, run, ctx };
}

/** 预算只读事实（走公开状态视图，不读实现内部）。 */
function budgetOf(coordinator, ctx) {
  const state = coordinator.getAttemptState(ctx);
  if (!state || state.ok !== true) throw new Error('getAttemptState 失败：' + JSON.stringify(state));
  return state.turnBudget;
}

const CASES = [
  {
    id: 'B01',
    group: GROUP,
    title: 'direct 失败也占预算：失败后重试 → AGENT_TURN_LIMIT，且不再发起模型调用',
    expected: '第 1 次 continueTurn 失败(direct ok:false) → directTurns=2；重试 → AGENT_TURN_LIMIT；direct 调用次数停在 1',
    run: async ({ log, onCleanup }) => {
      const { ws, direct, coordinator, ctx } = newStack('b01', (index) => (index === 0 ? 'fail' : 'ok'));
      onCleanup(ws.dispose);

      const first = await coordinator.continueTurn({ ...ctx, utterance: '第一次修复（会失败）' });
      log.step('第一次 continueTurn', { ok: first.ok, code: first.code });
      assertRejected(first, ['AGENT_TXN_ABORTED'], 'direct 失败必须原样透出失败码');
      assertEqual(direct.callCount(), 1, '第一次必须真的调用了模型');
      const budgetAfterFail = budgetOf(coordinator, ctx);
      log.step('失败后的预算', budgetAfterFail);
      assertEqual(budgetAfterFail.directTurns, 2, '失败的回合已预留并落盘，不得回退');
      assertEqual(budgetAfterFail.turnLimitReached, true, '用尽后 turnLimitReached 必须为 true');
      assertEqual(budgetAfterFail.remainingTurns, 0, 'remainingTurns 必须为 0');

      const retry = await coordinator.continueTurn({ ...ctx, utterance: '重试' });
      log.step('失败后重试', { ok: retry.ok, code: retry.code });
      assertCode(retry, 'AGENT_TURN_LIMIT', '失败后重试必须 AGENT_TURN_LIMIT（不存在免费重试）');
      assertEqual(direct.callCount(), 1, '被预算拒绝的请求不得发起模型调用');
      return {
        detail: '失败占用预算：directTurns=2、turnLimitReached=true；重试 AGENT_TURN_LIMIT 且零模型调用',
        observed: { budget: budgetAfterFail, retryCode: retry.code, directCalls: direct.callCount() },
      };
    },
  },
  {
    id: 'B02',
    group: GROUP,
    title: '在途取消也占预算：取消后重试 → AGENT_TURN_LIMIT（取消不是免费重试）',
    expected: '在途取消 → AGENT_CANCELLED 且 directTurns=2；同一实例重试 → AGENT_TURN_LIMIT；direct 调用次数停在 1',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'b02' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);

      const pending = coordinator.continueTurn({ ...ctx, utterance: '在途被取消' });
      await direct.arrived(0);
      coordinator.cancelRun({ projectId: ws.projectId, runId: run.runId });
      direct.release(0);
      const outcome = await pending;
      log.step('在途取消结果', { ok: outcome.ok, code: outcome.code });
      assertCode(outcome, 'AGENT_CANCELLED');
      const budget = budgetOf(coordinator, ctx);
      log.step('取消后的预算', budget);
      assertEqual(budget.directTurns, 2, '取消的回合已预留，不得回退');

      // 取消不是"免费重试"：即便 run 已取消，预算事实仍必须如实；这里用 run 级取消后的拒绝码确认。
      const retry = await coordinator.continueTurn({ ...ctx, utterance: '取消后重试' });
      log.step('取消后重试', { ok: retry.ok, code: retry.code });
      assertRejected(retry, ['AGENT_CANCELLED', 'AGENT_TURN_LIMIT'],
        '取消后重试必须被拒绝（run 已取消或预算已用尽，两者都是冻结码）');
      assertEqual(direct.callCount(), 1, '被拒绝的重试不得发起模型调用');
      return {
        detail: '取消占用预算：directTurns=2；重试被拒（' + retry.code + '）且零模型调用',
        observed: { budget, retryCode: retry.code, directCalls: direct.callCount() },
      };
    },
  },
  {
    id: 'B03',
    group: GROUP,
    title: '新建 coordinator 实例（模拟进程重开）后仍不能绕过预算：AGENT_TURN_LIMIT',
    expected: '同 userData 新实例读回 directTurns=2，continueTurn → AGENT_TURN_LIMIT；模型调用 0 次',
    run: async ({ log, onCleanup }) => {
      const { ws, direct, coordinator, ctx } = newStack('b03', () => 'ok');
      onCleanup(ws.dispose);
      const used = await coordinator.continueTurn({ ...ctx, utterance: '第一次修复' });
      assertEqual(used.ok, true, '第一次兜底回合必须成功：' + JSON.stringify(used));
      assertEqual(direct.callCount(), 1, '第一次必须调用一次模型');

      // 进程重开：全新实例 + 全新 direct 替身（模型调用计数从 0 开始，便于证明"零调用"）。
      const reopenedDirect = fixture.createDirectHarness({ modeFor: () => 'ok' });
      const reopened = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: reopenedDirect.runtime,
      });
      const budget = budgetOf(reopened, ctx);
      log.step('重开后读到的预算', budget);
      assertEqual(budget.directTurns, 2, '预算必须持久化在 attempt.json#directTurns');
      assertEqual(budget.inFlight, false, '重开后不得有"僵尸在途"标记');

      const retry = await reopened.continueTurn({ ...ctx, utterance: '重开后重试' });
      log.step('重开后重试', { ok: retry.ok, code: retry.code });
      assertCode(retry, 'AGENT_TURN_LIMIT', '进程重开不得绕过预算');
      assertEqual(reopenedDirect.callCount(), 0, '被预算拒绝时不得发起模型调用');
      return {
        detail: '重开后 directTurns=2、inFlight=false；重试 AGENT_TURN_LIMIT、零模型调用',
        observed: { budget, retryCode: retry.code },
      };
    },
  },
  {
    id: 'B04',
    group: GROUP,
    title: '预留写盘失败（注入只读 attempt.json）→ 先拒绝且零模型调用；恢复后预算仍只被用一次',
    expected: '写盘失败 → AGENT_IO_FAILED/AGENT_TXN_ABORTED 且 direct 调用 0 次、directTurns 不变；恢复后可成功一次，第 3 次 AGENT_TURN_LIMIT',
    run: async ({ log, onCleanup }) => {
      const { ws, direct, coordinator, ctx, run } = newStack('b04', () => 'ok');
      onCleanup(ws.dispose);
      const attemptFile = fixture.attemptFileOf(ws.userDataDir, ws.projectId, run);
      const budgetBefore = budgetOf(coordinator, ctx);
      assertEqual(budgetBefore.directTurns, 1, '初始只占 startRun 的 1 个回合');

      // 注入真实写盘失败：把 attempt.json 设为只读 → 原子写 rename 覆盖会 EPERM（不是 mock，不是打桩返回值）。
      fs.chmodSync(attemptFile, 0o444);
      let blockedResult;
      try {
        blockedResult = await coordinator.continueTurn({ ...ctx, utterance: '预留会失败' });
      } finally {
        fs.chmodSync(attemptFile, 0o666);
      }
      log.step('写盘失败时的结果', {
        ok: blockedResult.ok, code: blockedResult.code, message: blockedResult.message,
      });
      assertRejected(blockedResult, ['AGENT_IO_FAILED', 'AGENT_TXN_ABORTED'],
        '预留写盘失败必须先拒绝（不得先调模型后记账）');
      assertEqual(direct.callCount(), 0, '预留失败时不得发起任何模型调用');
      assertEqual(budgetOf(coordinator, ctx).directTurns, 1, '预留失败不得占用预算');

      const afterRestore = await coordinator.continueTurn({ ...ctx, utterance: '恢复后正式修复' });
      log.step('恢复后的回合', { ok: afterRestore.ok, code: afterRestore.code, turnNumber: afterRestore.turnNumber });
      assertEqual(afterRestore.ok, true, '恢复写权限后必须能正常完成一次回合：' + JSON.stringify(afterRestore));
      assertEqual(afterRestore.turnNumber, 2, '恢复后的回合必须是第 2 个 direct 回合');
      assertEqual(direct.callCount(), 1, '只有成功的那次调用了模型');

      const third = await coordinator.continueTurn({ ...ctx, utterance: '第 3 个回合' });
      assertCode(third, 'AGENT_TURN_LIMIT', '第 3 个 direct 回合必须是 AGENT_TURN_LIMIT');
      return {
        detail: '注入 EPERM 写盘失败 → ' + blockedResult.code + ' 且 0 次模型调用；恢复后成功 1 次、第 3 次 AGENT_TURN_LIMIT',
        observed: {
          blockedCode: blockedResult.code,
          blockedMessage: blockedResult.message,
          directCallsAfterBlock: 0,
          thirdCode: third.code,
        },
      };
    },
  },
  {
    id: 'B05',
    group: GROUP,
    title: '并发回合不能双重扣预算：在途第二个回合 AGENT_ATTEMPT_BUSY，directTurns 只 +1',
    expected: '并发第二个回合被拒；directTurns 从 1 → 2（不是 3）；随后第 3 次 AGENT_TURN_LIMIT',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'b05' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const { ctx } = fixture.startRunWith(coordinator, ws.projectId);

      const first = coordinator.continueTurn({ ...ctx, utterance: '在途回合' });
      await direct.arrived(0);
      const concurrent = await coordinator.continueTurn({ ...ctx, utterance: '并发回合' });
      log.step('并发回合', { ok: concurrent.ok, code: concurrent.code });
      assertRejected(concurrent, ['AGENT_ATTEMPT_BUSY'], '并发回合必须 AGENT_ATTEMPT_BUSY');
      const budgetDuring = budgetOf(coordinator, ctx);
      log.step('在途时预算', budgetDuring);
      assertEqual(budgetDuring.directTurns, 2, '并发被拒不得额外扣预算');
      assertEqual(budgetDuring.inFlight, true, '在途时 inFlight 必须为 true');

      direct.release(0);
      const done = await first;
      assertEqual(done.ok, true, '在途回合必须成功：' + JSON.stringify(done));
      const budgetAfter = budgetOf(coordinator, ctx);
      assertEqual(budgetAfter.directTurns, 2, '结算后仍是 2');
      assertEqual(budgetAfter.inFlight, false, '结算后 inFlight 必须为 false');

      const third = await coordinator.continueTurn({ ...ctx, utterance: '第三个回合' });
      assertCode(third, 'AGENT_TURN_LIMIT', '第 3 次必须 AGENT_TURN_LIMIT');
      assertEqual(direct.callCount(), 1, '整个用例只允许 1 次真实模型调用');
      return {
        detail: '并发回合 AGENT_ATTEMPT_BUSY；directTurns 只 +1；第 3 次 AGENT_TURN_LIMIT；模型调用 1 次',
        observed: { concurrentCode: concurrent.code, budgetAfter, thirdCode: third.code },
      };
    },
  },
  {
    id: 'B06',
    group: GROUP,
    title: 'turnBudget 状态视图字段与冻结契约一致（directTurns/maxDirectTurns/remainingTurns/turnLimitReached/reservedBeforeCall/inFlight）',
    expected: '六个字段恒存在且类型正确；startRun 后 directTurns=1、remainingTurns=1、turnLimitReached=false、inFlight=false',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'b06' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const ipc = fixture.loadIpcFacade().createAgentToolsIpc({ userDataDir: ws.userDataDir, coordinator });
      const { ctx } = fixture.startRunWith(coordinator, ws.projectId);

      const budget = budgetOf(coordinator, ctx);
      log.step('startRun 后预算', budget);
      const expectedKeys = ['directTurns', 'maxDirectTurns', 'remainingTurns', 'turnLimitReached', 'reservedBeforeCall', 'inFlight'];
      fixture.assertKeys(budget, expectedKeys, 'turnBudget 字段集合');
      assertEqual(budget.directTurns, 1, 'startRun 占第 1 个 direct 回合');
      assertEqual(budget.maxDirectTurns, 2, 'maxDirectTurns 契约值 2');
      assertEqual(budget.remainingTurns, 1, 'remainingTurns 必须为 1');
      assertEqual(budget.turnLimitReached, false, '首回合后尚未到上限');
      assertEqual(budget.reservedBeforeCall, true, 'reservedBeforeCall 必须为 true（调用前预留）');
      assertEqual(budget.inFlight, false, '无在途回合时 inFlight=false');

      const pending = coordinator.continueTurn({ ...ctx, utterance: '在途回合' });
      await direct.arrived(0);
      const inFlight = (await ipc.invoke('agent:get-attempt', ctx));
      log.step('IPC 在途预算', inFlight.data && inFlight.data.turnBudget);
      assertEqual(inFlight.ok, true, 'IPC 状态读取必须成功');
      assertEqual(inFlight.data.turnBudget.inFlight, true, '在途时 IPC 必须显示 inFlight=true');
      assertEqual(inFlight.data.turnBudget.directTurns, 2, '在途时预算已落盘（调用前预留）');
      assertEqual(inFlight.data.turnBudget.turnLimitReached, true, '在途时已达上限');
      direct.release(0);
      await pending;

      const settled = budgetOf(coordinator, ctx);
      assertEqual(settled.inFlight, false, '结算后 inFlight 回落');
      assertEqual(settled.remainingTurns, 0, '结算后无剩余回合');
      return {
        detail: '六字段恒存在且取值符合契约；inFlight 在途 true / 结算 false',
        observed: { initial: budget, settled },
      };
    },
  },
];

module.exports = { GROUP, CASES };
