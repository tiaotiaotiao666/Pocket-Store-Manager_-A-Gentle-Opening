'use strict';

/**
 * L 组：生命周期竞态（direct 在途 ⊆ 提交/采用被冻结；direct 返回后重读磁盘）。
 *
 * 冻结语义：
 *  - 同一 attempt 同时最多一个 direct：在途期间 submitAttempt/adoptAttempt/第二个 direct → AGENT_ATTEMPT_BUSY；
 *  - direct 返回后重读磁盘：attempt 已 submitted/adopted → AGENT_ATTEMPT_IMMUTABLE 且零写入；
 *  - 已提交/已采用后 cancelRun → state:"too-late"（cancelled:false，不回滚任何事实）。
 */

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual, assertCode, assertRejected } = require('../lib/harness.cjs');

const GROUP = 'core-negative';
const coordinatorMod = fixture.loadCoordinator();

/** B 实例：模拟"另一个进程"（同 userData，另一份 coordinator），用来在 A 在途时推进事实。 */
function createSecondInstance(ws, checks) {
  return coordinatorMod.createRunCoordinator({
    userDataDir: ws.userDataDir,
    checks: checks.registry,
    directRuntime: { invoke: async () => ({ ok: true, data: { modelCalls: 1, latencyMs: 1 } }) },
  });
}

function assertNoWrites(before, after, label) {
  const metaChanges = fixture.metaChangedKeys(before.meta, after.meta);
  assertEqual(metaChanges.length, 0, label + '：attempt.json 不得被写，却改了 ' + JSON.stringify(metaChanges));
  assertEqual(JSON.stringify(before.candidate), JSON.stringify(after.candidate), label + '：candidate 树必须逐字节不变');
  assertEqual(JSON.stringify(before.verification), JSON.stringify(after.verification),
    label + '：verification 树必须逐字节不变（不得写失效标记/证据）');
}

const CASES = [
  {
    id: 'L01',
    group: GROUP,
    title: 'direct 在途时 submitAttempt 必须 AGENT_ATTEMPT_BUSY（零落盘、状态不推进），IPC agent:submit-candidate 也只能回冻结码',
    expected: 'submitAttempt→AGENT_ATTEMPT_BUSY；attempt.json 逐字节不变、无 submission.json、status 仍 open；IPC 提交回 AGENT_BUSY|AGENT_ATTEMPT_BUSY',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'l01' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const ipc = fixture.loadIpcFacade().createAgentToolsIpc({ userDataDir: ws.userDataDir, coordinator });
      const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);
      const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, run);

      const pending = coordinator.continueTurn({ ...ctx, utterance: '修复一次' });
      await direct.arrived(0);
      const before = fixture.snapshotAttempt(attemptDir);

      const submitted = coordinator.submitAttempt({ ...ctx, targetPage: 'menu' });
      log.step('submitAttempt（在途）', {
        ok: submitted.ok,
        code: submitted.code,
        message: submitted.message,
        hasDataField: Object.prototype.hasOwnProperty.call(submitted, 'data'),
      });
      assertRejected(submitted, ['AGENT_ATTEMPT_BUSY'], '在途 submit 必须被冻结码 AGENT_ATTEMPT_BUSY 拒绝');
      // 失败体不得夹带任何"看起来像成功产物"的字段（§14.2 只管 code/message/issues 这些失败事实）。
      if (Object.prototype.hasOwnProperty.call(submitted, 'data')) {
        assertEqual(submitted.data, null, 'submitAttempt 失败若带 data 字段则必须为 null');
      }
      assertEqual(typeof submitted.message === 'string' && submitted.message.length > 0
        && submitted.message.length <= 240, true, '失败 message 必须有界');
      assertEqual(Array.isArray(submitted.issues), true, '失败必须带 issues 数组');

      const after = fixture.snapshotAttempt(attemptDir);
      assertNoWrites(before, after, '在途提交');
      assertEqual(after.meta.status, 'open', 'status 不得推进');
      assertEqual(Object.keys(after.verification).some((name) => name.startsWith('submission')), false,
        '不得写 submission.json');

      const ipcSubmit = await ipc.invoke('agent:submit-candidate', { ...ctx, targetPage: 'menu' });
      log.step('IPC agent:submit-candidate（在途）', { ok: ipcSubmit.ok, code: ipcSubmit.code });
      assertEqual(ipcSubmit.ok, false, 'IPC 在途提交绝不允许成功：' + JSON.stringify(ipcSubmit));
      assert(['AGENT_BUSY', 'AGENT_ATTEMPT_BUSY'].includes(ipcSubmit.code),
        'IPC 层必须是冻结码（AGENT_BUSY 写锁 / AGENT_ATTEMPT_BUSY 单 direct 锁）：' + ipcSubmit.code);

      direct.release(0);
      const done = await pending;
      assertEqual(done.ok, true, '放行后回合必须正常完成：' + JSON.stringify(done));
      const finalState = await ipc.invoke('agent:get-attempt', ctx);
      assertEqual(finalState.data.status, 'open', '回合结束后仍是 open（没人提交成功）');
      return {
        detail: 'AGENT_ATTEMPT_BUSY + 零落盘；IPC 提交回 ' + ipcSubmit.code + '；status 始终 open',
        observed: { coordinatorCode: submitted.code, ipcCode: ipcSubmit.code },
      };
    },
  },
  {
    id: 'L02',
    group: GROUP,
    title: 'direct 在途时 adoptAttempt 必须 AGENT_ATTEMPT_BUSY（不是 ADOPTION_FAILED，也不回滚/改状态）',
    expected: 'adoptAttempt→AGENT_ATTEMPT_BUSY；attempt.json 零写入；run 状态不变',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'l02' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);
      const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, run);

      const pending = coordinator.continueTurn({ ...ctx, utterance: '修复一次' });
      await direct.arrived(0);
      const before = fixture.snapshotAttempt(attemptDir);
      const runBefore = fixture.readJson(fixture.runFileOf(ws.userDataDir, ws.projectId, run.runId));

      const adopted = coordinator.adoptAttempt({ ...ctx, targetPage: 'menu', partialConfirmed: true });
      log.step('adoptAttempt（在途）', { ok: adopted.ok, code: adopted.code, message: adopted.message });
      assertRejected(adopted, ['AGENT_ATTEMPT_BUSY'], '在途采用必须被 AGENT_ATTEMPT_BUSY 冻结（不得是 ADOPTION_FAILED）');

      const after = fixture.snapshotAttempt(attemptDir);
      assertNoWrites(before, after, '在途采用');
      const runAfter = fixture.readJson(fixture.runFileOf(ws.userDataDir, ws.projectId, run.runId));
      assertEqual(runAfter.state, runBefore.state, 'run 状态不得因被拒绝的采用而变化');

      direct.release(0);
      await pending;
      return {
        detail: 'AGENT_ATTEMPT_BUSY；attempt.json/run.json/candidate 零写入',
        observed: { code: adopted.code, runStateBefore: runBefore.state, runStateAfter: runAfter.state },
      };
    },
  },
  {
    id: 'L03',
    group: GROUP,
    title: 'direct 在途时第二个 continueTurn 与 invokeDirect 都被拒绝（单 attempt 单 direct），模型调用次数不增加',
    expected: '第二个 continueTurn→AGENT_ATTEMPT_BUSY；invokeDirect→AGENT_ATTEMPT_BUSY；direct 调用次数保持 1',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'l03' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const coordinator = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);
      const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, run);

      const first = coordinator.continueTurn({ ...ctx, utterance: '第一个修复回合' });
      await direct.arrived(0);
      const before = fixture.snapshotAttempt(attemptDir);

      const second = await coordinator.continueTurn({ ...ctx, utterance: '并发第二个回合' });
      log.step('第二个 continueTurn', { ok: second.ok, code: second.code });
      assertRejected(second, ['AGENT_ATTEMPT_BUSY'], '并发第二个回合必须 AGENT_ATTEMPT_BUSY');
      const directSecond = await coordinator.invokeDirect({
        ...ctx,
        request: { messages: [{ role: 'user', content: '并发 direct' }] },
      });
      log.step('并发 invokeDirect', { ok: directSecond.ok, code: directSecond.code });
      assertRejected(directSecond, ['AGENT_ATTEMPT_BUSY'], '并发 invokeDirect 必须 AGENT_ATTEMPT_BUSY');

      assertEqual(direct.callCount(), 1, '被拒绝的并发回合不得发起模型调用');
      const after = fixture.snapshotAttempt(attemptDir);
      assertEqual(fixture.metaChangedKeys(before.meta, after.meta).length, 0,
        '被拒绝的并发回合不得写元数据（尤其不得多占一次预算）');
      assertEqual(after.meta.directTurns, 2, '只预留了在途那一个回合');

      direct.release(0);
      const done = await first;
      assertEqual(done.ok, true, '在途回合放行后必须成功：' + JSON.stringify(done));
      return {
        detail: '并发第二个回合与 invokeDirect 均 AGENT_ATTEMPT_BUSY；directTurns 只 +1（=2）',
        observed: { secondCode: second.code, invokeDirectCode: directSecond.code, directCalls: direct.callCount() },
      };
    },
  },
  {
    id: 'L04',
    group: GROUP,
    title: 'direct 返回后若 attempt 已被外部（另一 coordinator 实例）提交 → AGENT_ATTEMPT_IMMUTABLE 且零写入',
    expected: '结果码 AGENT_ATTEMPT_IMMUTABLE；A 实例不写 attempt.json/candidate/verification（无失效标记）',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'l04' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const fake = fixture.createFakeChecks();
      const instanceA = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const instanceB = createSecondInstance(ws, fake);
      const { run, ctx } = fixture.startRunWith(instanceA, ws.projectId);
      const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, run);

      const pending = instanceA.continueTurn({ ...ctx, utterance: '修复一次' });
      await direct.arrived(0);
      const checks = await fixture.runFourChecks(instanceB, ctx);
      assertEqual(checks.every((entry) => entry.result.ok === true), true,
        'B 实例四项检查必须通过：' + JSON.stringify(checks.map((entry) => entry.result.code || entry.result.data.status)));
      const submitted = instanceB.submitAttempt({ ...ctx, targetPage: 'menu' });
      assertEqual(submitted.ok, true, 'B 实例提交必须成功：' + JSON.stringify(submitted));
      log.step('B 实例已提交', { revision: submitted.revision, status: submitted.status });

      const before = fixture.snapshotAttempt(attemptDir);
      direct.release(0);
      const outcome = await pending;
      log.step('A 回合结果', { ok: outcome.ok, code: outcome.code, message: outcome.message });
      assertCode(outcome, 'AGENT_ATTEMPT_IMMUTABLE', 'direct 返回后已提交的 attempt 必须拒绝写回');

      const after = fixture.snapshotAttempt(attemptDir);
      assertNoWrites(before, after, '迟到结果');
      assertEqual(after.meta.status, 'submitted', '状态保持 submitted（不被迟到结果改写）');
      assertEqual(after.meta.revision, before.meta.revision, 'revision 不得推进');
      return {
        detail: 'AGENT_ATTEMPT_IMMUTABLE；提交后的 revision/status/candidate/verification 全部未变',
        observed: { code: outcome.code, status: after.meta.status, revision: after.meta.revision },
      };
    },
  },
  {
    id: 'L05',
    group: GROUP,
    title: 'direct 返回后若 attempt 已被外部采用（adopted）→ AGENT_ATTEMPT_IMMUTABLE 且零写入',
    expected: '结果码 AGENT_ATTEMPT_IMMUTABLE；adopted 状态与版本指针不被迟到结果破坏',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'l05' });
      onCleanup(ws.dispose);
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const fake = fixture.createFakeChecks();
      const instanceA = coordinatorMod.createRunCoordinator({
        userDataDir: ws.userDataDir,
        directRuntime: direct.runtime,
      });
      const instanceB = createSecondInstance(ws, fake);
      const { run, ctx } = fixture.startRunWith(instanceA, ws.projectId);
      const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, run);

      const pending = instanceA.continueTurn({ ...ctx, utterance: '修复一次' });
      await direct.arrived(0);
      await fixture.runFourChecks(instanceB, ctx);
      const submitted = instanceB.submitAttempt({ ...ctx, targetPage: 'menu' });
      assertEqual(submitted.ok, true, 'B 实例提交必须成功：' + JSON.stringify(submitted));
      const adopted = instanceB.adoptAttempt({ ...ctx, targetPage: 'menu', partialConfirmed: true });
      log.step('B 实例已采用', { ok: adopted.ok, code: adopted.code, versionId: adopted.adoptedVersionId });
      assertEqual(adopted.ok, true, 'B 实例采用必须成功（真实 adopt 链）：' + JSON.stringify(adopted));

      const before = fixture.snapshotAttempt(attemptDir);
      direct.release(0);
      const outcome = await pending;
      log.step('A 回合结果', { ok: outcome.ok, code: outcome.code, message: outcome.message });
      assertCode(outcome, 'AGENT_ATTEMPT_IMMUTABLE', 'direct 返回后已采用的 attempt 必须拒绝写回');

      const after = fixture.snapshotAttempt(attemptDir);
      assertNoWrites(before, after, '迟到结果（adopted）');
      assertEqual(after.meta.status, 'adopted', '状态保持 adopted');
      assertEqual(after.meta.adoptedVersionId, before.meta.adoptedVersionId, '采用版本指针不得被改写');
      const runAfter = fixture.readJson(fixture.runFileOf(ws.userDataDir, ws.projectId, run.runId));
      assertEqual(runAfter.state, 'adopted', 'run 必须保持 adopted');
      return {
        detail: 'AGENT_ATTEMPT_IMMUTABLE；adopted 状态/版本指针/候选树全部未变',
        observed: { code: outcome.code, status: after.meta.status, adoptedVersionId: after.meta.adoptedVersionId },
      };
    },
  },
  {
    id: 'L06',
    group: GROUP,
    title: '已提交后 cancelRun → too-late（不冒充失败、不回滚）；continueTurn → AGENT_ATTEMPT_IMMUTABLE',
    expected: 'cancelRun{ok:true,state:"too-late",cancelled:false}；run 仍 submitted；continueTurn 拒绝且零落盘',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'l06' });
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
      await fixture.runFourChecks(coordinator, ctx);
      const submitted = coordinator.submitAttempt({ ...ctx, targetPage: 'menu' });
      assertEqual(submitted.ok, true, '提交必须成功：' + JSON.stringify(submitted));
      const before = fixture.snapshotAttempt(attemptDir);

      const cancel = coordinator.cancelRun({ projectId: ws.projectId, runId: run.runId });
      log.step('提交后 cancelRun', cancel);
      assertEqual(cancel.ok, true, '太晚取消也必须 ok:true（不是失败）：' + JSON.stringify(cancel));
      assertEqual(cancel.state, 'too-late', '提交后取消必须是 too-late：' + JSON.stringify(cancel));
      assertEqual(cancel.cancelled, false, 'too-late 不得声称已取消');

      const runAfter = fixture.readJson(fixture.runFileOf(ws.userDataDir, ws.projectId, run.runId));
      assertEqual(runAfter.state, 'submitted', 'run 必须保持 submitted（不回滚）');
      assertEqual(Boolean(runAfter.cancelRequested), false, 'too-late 不得写 cancelRequested');

      const continued = await coordinator.continueTurn({ ...ctx, utterance: '提交后继续' });
      log.step('提交后 continueTurn', { ok: continued.ok, code: continued.code });
      assertRejected(continued, ['AGENT_ATTEMPT_IMMUTABLE'], '已提交的 attempt 不得继续回合');
      const after = fixture.snapshotAttempt(attemptDir);
      assertNoWrites(before, after, '提交后取消/继续回合');
      assertEqual(direct.callCount(), 0, '已提交后不得发起模型调用');
      return {
        detail: 'too-late + cancelled:false；run 保持 submitted；continueTurn→AGENT_ATTEMPT_IMMUTABLE、零落盘',
        observed: { cancelState: cancel.state, continuedCode: continued.code },
      };
    },
  },
];

module.exports = { GROUP, CASES };
