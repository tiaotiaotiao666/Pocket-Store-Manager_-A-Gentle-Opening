'use strict';

/**
 * C 组：取消竞态（direct 在途 → cancelRun → 放行 direct）。
 *
 * 冻结语义（docs/handoff/Workspace-Agent-B阶段接口冻结.md rev15 + contracts/workspace-agent.v1.json#directLifecycle）：
 *  - 在途取消：run 先记 requested，在途回合结果丢弃并返回 AGENT_CANCELLED；
 *  - 一律不写回合元数据、不写检查证据、不写失效标记，候选文件摘要不变。
 *
 * 全部用可控 Promise 制造"在途"，不用 sleep。
 */

const path = require('node:path');

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual, assertCode, assertRejected } = require('../lib/harness.cjs');

const GROUP = 'core-negative';
const coordinatorMod = fixture.loadCoordinator();

/** 取消之后允许变化的 attempt 字段：只有"已预留回合数"和写盘时间戳。 */
const CANCEL_ALLOWED_META_KEYS = ['directTurns', 'updatedAt'];

function setup(labels) {
  const ws = fixture.createWorkspace({ prefix: labels });
  const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
  const coordinator = coordinatorMod.createRunCoordinator({
    userDataDir: ws.userDataDir,
    directRuntime: direct.runtime,
  });
  const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);
  const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, run);
  return { ws, direct, coordinator, run, ctx, attemptDir };
}

const CASES = [
  {
    id: 'C01',
    group: GROUP,
    title: 'continueTurn 在途取消：结果丢弃为 AGENT_CANCELLED，且回合元数据/证据/失效标记/候选摘要零写入',
    expected: 'continueTurn→AGENT_CANCELLED；attempt 仍 open、revision/treeDigest 不变；verification 树无新增（无 evidence-invalidated.json/checks）；candidate 树逐字节不变；run=cancelled',
    run: async ({ log, onCleanup }) => {
      const { ws, direct, coordinator, run, ctx, attemptDir } = setup('c01');
      onCleanup(ws.dispose);
      const before = fixture.snapshotAttempt(attemptDir);
      const filesBefore = coordinator.getCandidateView(ctx);

      const pending = coordinator.continueTurn({ ...ctx, utterance: '修复菜单页商品卡为两列' });
      await direct.arrived(0);
      log.step('direct 已发起并挂起（可控 Promise）', { calls: direct.callCount() });
      assertEqual(direct.callCount(), 1, '在途回合必须已发起且只发起一次 direct 调用');

      const cancel = coordinator.cancelRun({ projectId: ws.projectId, runId: run.runId });
      log.step('cancelRun', cancel);
      assertEqual(cancel.ok, true, 'cancelRun 必须成功：' + JSON.stringify(cancel));
      assertEqual(cancel.state, 'requested', '有在途调用时 cancelRun 只能先记 requested：' + JSON.stringify(cancel));

      direct.release(0);
      const outcome = await pending;
      log.step('continueTurn 结果', outcome);
      assertCode(outcome, 'AGENT_CANCELLED', '在途取消后 continueTurn 必须 AGENT_CANCELLED');
      assertEqual(outcome.data, null, '失败时 data 必须为 null');

      const runAfter = fixture.readJson(fixture.runFileOf(ws.userDataDir, ws.projectId, run.runId));
      log.step('run.json', { state: runAfter.state, cancelRequested: runAfter.cancelRequested });
      assertEqual(runAfter.state, 'cancelled', '在途调用结束后 run 必须落成 cancelled');
      assertEqual(runAfter.cancelRequested, true, 'run.json 必须保留 cancelRequested');

      const after = fixture.snapshotAttempt(attemptDir);
      const changedKeys = fixture.metaChangedKeys(before.meta, after.meta);
      log.step('attempt.json 变化的键', changedKeys);
      const forbidden = changedKeys.filter((key) => !CANCEL_ALLOWED_META_KEYS.includes(key));
      assertEqual(forbidden.length, 0, '取消不得改任何回合元数据，却改了：' + JSON.stringify(forbidden));
      assertEqual(after.meta.status, 'open', 'attempt 必须仍是 open');
      assertEqual(after.meta.revision, before.meta.revision, 'revision 不得推进');
      assertEqual(after.meta.treeDigest, before.meta.treeDigest, 'treeDigest 不得变化');
      assertEqual(after.meta.directTurns, 2, '预算在发起调用前已预留并落盘（F3），取消不回退');

      const verificationDiff = fixture.diffSnapshots(before.verification, after.verification);
      log.step('verification 树差异', verificationDiff);
      assertEqual(verificationDiff.added.length + verificationDiff.changed.length + verificationDiff.removed.length, 0,
        '取消后不得写任何检查证据/失效标记：' + JSON.stringify(verificationDiff));
      assertEqual(Object.keys(after.verification).some((name) => name.includes('evidence-invalidated')), false,
        '不得出现 evidence-invalidated.json');

      const candidateDiff = fixture.diffSnapshots(before.candidate, after.candidate);
      assertEqual(candidateDiff.added.length + candidateDiff.changed.length + candidateDiff.removed.length, 0,
        '候选文件摘要必须不变：' + JSON.stringify(candidateDiff));

      const filesAfter = coordinator.getCandidateView(ctx);
      assertEqual(filesAfter.ok, true, '取消后候选视图仍可读：' + JSON.stringify(filesAfter));
      assertEqual(JSON.stringify(filesAfter.files), JSON.stringify(filesBefore.files), '候选视图 files 必须与取消前一致');
      assertEqual(filesAfter.revision, before.meta.revision, '候选视图 revision 不得推进');

      return {
        detail: 'AGENT_CANCELLED；attempt 仍 open、revision/treeDigest 不变、verification/candidate 零写入；预算仍记 2',
        observed: { changedMetaKeys: changedKeys, cancelState: cancel.state, runState: runAfter.state },
      };
    },
  },
  {
    id: 'C02',
    group: GROUP,
    title: 'invokeDirect 在途取消：同样 AGENT_CANCELLED，且 attempt.json 逐字节不变（invokeDirect 不占预算）',
    expected: 'invokeDirect→AGENT_CANCELLED；attempt.json/candidate/verification 全部零写入；run=cancelled',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'c02' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);
      const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, run);
      const before = fixture.snapshotAttempt(attemptDir);

      const pending = coordinator.invokeDirect({
        ...ctx,
        request: { messages: [{ role: 'user', content: '探针：在途取消' }] },
      });
      await direct.arrived(0);
      log.step('direct 已发起并挂起', { calls: direct.callCount() });
      const cancel = coordinator.cancelRun({ projectId: ws.projectId, runId: run.runId });
      log.step('cancelRun', cancel);
      assertEqual(cancel.state, 'requested', 'invokeDirect 在途时必须记 requested');

      direct.release(0);
      const outcome = await pending;
      log.step('invokeDirect 结果', outcome);
      assertCode(outcome, 'AGENT_CANCELLED', 'invokeDirect 在途取消必须 AGENT_CANCELLED');

      const after = fixture.snapshotAttempt(attemptDir);
      const changedKeys = fixture.metaChangedKeys(before.meta, after.meta);
      log.step('attempt.json 变化的键', changedKeys);
      assertEqual(changedKeys.length, 0, 'invokeDirect 不占预算、取消后也不得改元数据，却改了：' + JSON.stringify(changedKeys));
      assertEqual(JSON.stringify(before.candidate), JSON.stringify(after.candidate), 'candidate 树必须逐字节不变');
      assertEqual(JSON.stringify(before.verification), JSON.stringify(after.verification), 'verification 树必须逐字节不变');

      const runAfter = fixture.readJson(fixture.runFileOf(ws.userDataDir, ws.projectId, run.runId));
      assertEqual(runAfter.state, 'cancelled', 'run 必须落成 cancelled');
      return {
        detail: 'AGENT_CANCELLED；attempt.json/candidate/verification 零写入；directTurns 仍为 1',
        observed: { changedMetaKeys: changedKeys, runState: runAfter.state },
      };
    },
  },
  {
    id: 'C03',
    group: GROUP,
    title: '先取消再调用：continueTurn/invokeDirect/submitAttempt 一律 AGENT_CANCELLED 且零模型调用',
    expected: 'cancelled run 上三个入口全部 AGENT_CANCELLED；direct 调用次数 0；零落盘',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'c03' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'ok' });
      const fake = fixture.createFakeChecks();
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
        checks: fake.registry,
      });
      const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);
      const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, run);
      const before = fixture.snapshotAttempt(attemptDir);

      const cancel = coordinator.cancelRun({ projectId: ws.projectId, runId: run.runId });
      assertEqual(cancel.state, 'cancelled', '无在途调用时 cancelRun 必须直接落 cancelled：' + JSON.stringify(cancel));

      const continued = await coordinator.continueTurn({ ...ctx, utterance: '取消后还想继续' });
      log.step('continueTurn', continued.code);
      assertCode(continued, 'AGENT_CANCELLED');
      const directCall = await coordinator.invokeDirect({ ...ctx, request: { messages: [{ role: 'user', content: 'x' }] } });
      log.step('invokeDirect', directCall.code);
      assertRejected(directCall, ['AGENT_CANCELLED'], 'invokeDirect 在已取消 run 上必须拒绝');
      const submitted = coordinator.submitAttempt({ ...ctx, targetPage: 'menu' });
      log.step('submitAttempt', submitted.code);
      assertRejected(submitted, ['AGENT_CANCELLED'], 'submitAttempt 在已取消 run 上必须拒绝');
      const toolResult = await coordinator.invokeTool({ ...ctx, tool: 'write_files', args: { changes: [{ path: 'app.json', content: '{}' }] } });
      log.step('invokeTool write_files', toolResult.code);
      assertRejected(toolResult, ['AGENT_CANCELLED'], '已取消 run 上的写工具必须拒绝');

      assertEqual(direct.callCount(), 0, '取消后绝不发起模型调用');
      assertEqual(fake.state.calls.length, 0, '取消后绝不运行检查');
      const after = fixture.snapshotAttempt(attemptDir);
      assertEqual(JSON.stringify(before.candidate), JSON.stringify(after.candidate), 'candidate 必须零写入');
      assertEqual(JSON.stringify(before.verification), JSON.stringify(after.verification), 'verification 必须零写入');
      assertEqual(fixture.metaChangedKeys(before.meta, after.meta).length, 0, 'attempt.json 必须零写入');
      return {
        detail: '三个入口全部 AGENT_CANCELLED；direct 调用 0 次、检查 0 次、零落盘',
        observed: { directCalls: direct.callCount(), checkCalls: fake.state.calls.length },
      };
    },
  },
  {
    id: 'C04',
    group: GROUP,
    title: 'IPC facade（agent:continue-turn）：在途取消同样回落 AGENT_CANCELLED，且 get-attempt 如实显示 cancelled/inFlight=false',
    expected: 'agent:continue-turn 在途取消 → envelope{ok:false,code:AGENT_CANCELLED}；随后 get-attempt runState=cancelled、turnBudget.inFlight=false；envelope 不含绝对路径',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'c04' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const ipc = fixture.loadIpcFacade().createAgentToolsIpc({ userDataDir: ws.userDataDir, coordinator });
      const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);

      const pending = ipc.invoke('agent:continue-turn', { ...ctx, utterance: '渲染层修复一次' });
      await direct.arrived(0);
      log.step('IPC 在途', { calls: direct.callCount() });
      const cancel = coordinator.cancelRun({ projectId: ws.projectId, runId: run.runId });
      assertEqual(cancel.state, 'requested', 'IPC 在途时 cancelRun 必须记 requested');
      direct.release(0);
      const outcome = await pending;
      log.step('agent:continue-turn 结果', { ok: outcome.ok, code: outcome.code, meta: outcome.meta });
      assertRejected(outcome, ['AGENT_CANCELLED'], 'IPC 层必须原样透出 AGENT_CANCELLED');
      assertEqual(outcome.data, null, 'IPC 失败必须 data:null');
      assertEqual(Array.isArray(outcome.issues), true, 'IPC 失败必须带 issues 数组');
      assertEqual(outcome.meta && outcome.meta.projectId, ws.projectId, 'IPC 失败必须带 meta.projectId');

      const state = await ipc.invoke('agent:get-attempt', ctx);
      log.step('agent:get-attempt', {
        ok: state.ok,
        runState: state.data && state.data.runState,
        cancelRequested: state.data && state.data.cancelRequested,
        inFlight: state.data && state.data.turnBudget && state.data.turnBudget.inFlight,
      });
      assertEqual(state.ok, true, 'get-attempt 必须可读：' + JSON.stringify(state));
      assertEqual(state.data.runState, 'cancelled', 'IPC 状态视图必须显示取消已落盘');
      assertEqual(state.data.cancelRequested, true, 'IPC 状态视图必须显示 cancelRequested');
      assertEqual(state.data.turnBudget.inFlight, false, '回合结束后不得残留 inFlight');
      assertEqual(state.data.status, 'open', '取消不改变 attempt 状态（仍 open）');
      fixture.assertNoLeak(state, [ws.userDataDir, fixture.REPO], 'get-attempt 不得泄漏绝对路径');
      return {
        detail: 'IPC 层 AGENT_CANCELLED；runState=cancelled、inFlight=false、status=open；无路径泄漏',
        observed: { runState: state.data.runState, inFlight: state.data.turnBudget.inFlight },
      };
    },
  },
];

module.exports = { GROUP, CASES };
