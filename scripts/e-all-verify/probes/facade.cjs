'use strict';

/**
 * F 组：呈现面（facade 失败 envelope / 未知 stage / BLOCKED-NOT_RUN-MISSING）。
 *
 * UI 只读 facade 的 envelope，所以"失败长什么样"也是契约的一部分：
 *  - `{ok:false, code, message(≤240), data:null, issues:[], meta:{...}}`；
 *  - 进度事件的 `stage` 必须落在冻结 stage 枚举里（UI 才能按 stage 渲染阶段卡）；
 *  - 能力缺失（direct 通道 / 检查注册表 / 微信验证器）必须是 `AGENT_RUNTIME_TOOL_MISSING`，
 *    而不是抛异常或静默当成功；没有证据时状态只能是 `NOT_RUN`。
 */

const path = require('node:path');
const fs = require('node:fs');

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual } = require('../lib/harness.cjs');

const GROUP = 'facade';
const coordinatorMod = fixture.loadCoordinator();
const ipcMod = fixture.loadIpcFacade();
const CODES = coordinatorMod.CODES;
const PROGRESS_STAGES = coordinatorMod.PROGRESS_STAGES;

function workspace(prefix, options) {
  const opts = options || {};
  const ws = fixture.createWorkspace({ prefix });
  const coordinator = coordinatorMod.createRunCoordinator({ userDataDir: ws.userDataDir, ...(opts.coordinator || {}) });
  const started = fixture.startRunWith(coordinator, ws.projectId);
  return { ws, coordinator, ...started };
}

const ENVELOPE_CHANNELS = [
  'agent:get-attempt',
  'agent:get-candidate-view',
  'agent:continue-turn',
  'agent:submit-candidate',
  'agent:run-turn',
  'agent:get-diff',
];

const CASES = [
  {
    id: 'F01',
    group: GROUP,
    title: '失败 envelope 形状固定：ok:false / code / message≤240 / data:null / issues[] / meta 齐全，且不含本机路径',
    expected: '有码失败体字段齐备（IPC 与 coordinator 两种出口都如此）；未知 channel 也给冻结码而不是抛异常',
    run: async ({ log, onCleanup }) => {
      const stack = workspace('f01');
      onCleanup(stack.ws.dispose);
      const ipc = ipcMod.createAgentToolsIpc({ userDataDir: stack.ws.userDataDir, coordinator: stack.coordinator });

      const unknownRun = await ipc.invoke('agent:get-attempt', { ...stack.ctx, runId: 'frun-00000000-000000' });
      log.step('未知 run 的 IPC 信封', {
        ok: unknownRun.ok, code: unknownRun.code, keys: Object.keys(unknownRun), meta: Object.keys(unknownRun.meta || {}),
      });
      assertEqual(unknownRun.ok, false, '未知 run 必须失败');
      assertEqual(unknownRun.code, CODES.RUN_NOT_FOUND, '未知 run 必须 AGENT_RUN_NOT_FOUND');
      for (const key of ['ok', 'code', 'message', 'data', 'issues', 'meta']) {
        assertEqual(Object.prototype.hasOwnProperty.call(unknownRun, key), true, 'envelope 必须带字段 ' + key);
      }
      assertEqual(unknownRun.data, null, '失败必须 data:null');
      assertEqual(Array.isArray(unknownRun.issues), true, '失败必须带 issues 数组');
      assertEqual(typeof unknownRun.message === 'string' && unknownRun.message.length > 0
        && unknownRun.message.length <= 240, true, 'message 必须 1..240 字');
      assertEqual(typeof unknownRun.meta.durationMs, 'number', 'meta.durationMs 必须存在');
      assertEqual(typeof unknownRun.meta.truncated, 'boolean', 'meta.truncated 必须显式（UI 不用判 undefined）');
      fixture.assertNoLeak(unknownRun, [stack.ws.userDataDir, fixture.REPO], 'IPC 失败信封不得泄漏本机路径');

      const unknownChannel = await ipc.invoke('agent:no-such-channel', stack.ctx);
      log.step('未知 channel', { ok: unknownChannel.ok, code: unknownChannel.code, message: unknownChannel.message });
      assertEqual(unknownChannel.ok, false, '未知 channel 不得抛异常');
      assertEqual(unknownChannel.data, null, '未知 channel 失败必须 data:null');

      const coordinatorFail = stack.coordinator.submitAttempt({ ...stack.ctx, targetPage: 'menu' });
      log.step('coordinator 直调失败（未跑检查就提交）', {
        ok: coordinatorFail.ok, code: coordinatorFail.code, issues: coordinatorFail.issues,
      });
      assertEqual(coordinatorFail.ok, false, '未跑检查就提交必须失败');
      assertEqual(Array.isArray(coordinatorFail.issues), true, 'coordinator 失败体必须带 issues 数组');
      assertEqual(typeof coordinatorFail.message === 'string' && coordinatorFail.message.length <= 240, true,
        'coordinator 失败 message 必须 ≤240 字');
      fixture.assertNoLeak(coordinatorFail, [stack.ws.userDataDir, fixture.REPO], 'coordinator 失败体不得泄漏本机路径');
      return {
        detail: '两处出口的失败体字段齐备（ok/code/message≤240/data:null/issues/meta），未知 channel 也给冻结码',
        observed: { unknownRunKeys: Object.keys(unknownRun), unknownChannel: unknownChannel.code },
      };
    },
  },
  {
    id: 'F02',
    group: GROUP,
    title: '每个失败信封都必须带冻结 code（UI 要按码分支）：六个 facade 通道逐一探测',
    expected: '六个通道在项目句柄非法时都返回 ok:false 且 code 形如 AGENT_*；缺 code 的通道即为阻断 UI 分支的缺陷',
    run: async ({ log, onCleanup }) => {
      const stack = workspace('f02');
      onCleanup(stack.ws.dispose);
      const ipc = ipcMod.createAgentToolsIpc({ userDataDir: stack.ws.userDataDir, coordinator: stack.coordinator });

      const observed = {};
      for (const channel of ENVELOPE_CHANNELS) {
        // 故意给空句柄：项目非法，必须在动手前就被拒。
        // eslint-disable-next-line no-await-in-loop
        const result = await ipc.invoke(channel, {});
        observed[channel] = { ok: result.ok, code: result.code || null, message: result.message };
        log.step(channel + '（空句柄）', observed[channel]);
        assertEqual(result.ok, false, channel + ' 空句柄必须失败');
        assertEqual(typeof result.code === 'string' && /^AGENT_[A-Z_]+$/.test(result.code), true,
          channel + ' 的失败体缺少冻结 code（实际 ' + JSON.stringify(result.code) + '，'
          + 'message=' + JSON.stringify(result.message) + '）：UI 无法按码分支，'
          + '且 coordinator 同场景返回 ' + CODES.PROJECT_ID_INVALID);
      }
      return {
        detail: '六个通道在非法句柄下都给出 AGENT_* 冻结码',
        observed,
      };
    },
  },
  {
    id: 'F03',
    group: GROUP,
    title: '进度事件 stage 恒在冻结枚举内（UI 才能渲染阶段卡），事件不含路径/密钥',
    expected: 'PROGRESS_STAGES 是冻结集合且包含 workspace/write 等阶段；写一轮产生的每个事件 stage 都合法且字段固定',
    run: async ({ log, onCleanup }) => {
      const events = [];
      const stack = workspace('f03', { coordinator: { emitProgress: (event) => events.push(event) } });
      onCleanup(stack.ws.dispose);

      const stages = Array.from(PROGRESS_STAGES);
      log.step('冻结 stage 数', stages.length);
      assertEqual(PROGRESS_STAGES instanceof Set, true, 'PROGRESS_STAGES 必须是 Set（单一事实源）');
      assertEqual(stages.length > 5, true, 'stage 枚举不能为空壳');
      for (const required of ['workspace', 'write', 'validate', 'submit', 'adopt']) {
        assertEqual(PROGRESS_STAGES.has(required), true, 'stage 枚举必须包含 ' + required);
      }

      await stack.coordinator.invokeTool({
        ...stack.ctx, tool: 'write_files', args: { changes: [{ path: 'pages/menu/index.wxml', content: '<view>p</view>\n' }] },
      });
      log.step('进度事件', events.map((event) => event.stage));
      assertEqual(events.length > 0, true, '写一轮必须发出进度事件');
      for (const event of events) {
        assertEqual(PROGRESS_STAGES.has(event.stage), true, 'stage 必须是冻结枚举值，实际 ' + JSON.stringify(event.stage));
        for (const key of Object.keys(event)) {
          assertEqual(['projectId', 'runId', 'turnId', 'attemptId', 'phase', 'stage', 'status', 'at', 'message'].includes(key), true,
            '进度事件出现契约外字段：' + key);
        }
        fixture.assertNoLeak(event, [stack.ws.userDataDir, fixture.REPO], '进度事件不得含本机路径');
      }
      return {
        detail: 'stage 枚举 ' + stages.length + ' 项且事件字段固定；' + events.length + ' 个事件全部合法、无路径泄漏',
        observed: { stages: events.map((event) => event.stage), stageEnumSize: stages.length },
      };
    },
  },
  {
    id: 'F04',
    group: GROUP,
    title: '能力缺失呈现：direct 通道 / 检查注册表 / 微信验证器缺失时一律 AGENT_RUNTIME_TOOL_MISSING，不抛异常不冒充成功',
    expected: '三处缺失各自返回 AGENT_RUNTIME_TOOL_MISSING；视图不因此声称已验证（checks 仍 NOT_RUN、partial=true）',
    run: async ({ log, onCleanup }) => {
      // 1) 无 direct 通道
      const noDirect = workspace('f04a');
      onCleanup(noDirect.ws.dispose);
      const turn = await noDirect.coordinator.continueTurn({ ...noDirect.ctx, utterance: '改一版' });
      log.step('无 direct 通道', { ok: turn.ok, code: turn.code });
      assertEqual(turn.ok, false, '没有 direct 通道时回合必须失败');
      assertEqual(turn.code, CODES.RUNTIME_TOOL_MISSING, '必须是 AGENT_RUNTIME_TOOL_MISSING');
      const direct = await noDirect.coordinator.invokeDirect({ ...noDirect.ctx, request: { utterance: 'x' } });
      log.step('无 direct 通道（invokeDirect）', { ok: direct.ok, code: direct.code });
      assertEqual(direct.code, CODES.RUNTIME_TOOL_MISSING, 'invokeDirect 缺通道也必须 AGENT_RUNTIME_TOOL_MISSING');

      // 2) 检查注册表缺失（给了对象但没有 runCheck）
      const noChecks = workspace('f04b', { coordinator: { checks: {} } });
      onCleanup(noChecks.ws.dispose);
      const check = await noChecks.coordinator.invokeTool({
        ...noChecks.ctx, tool: 'run_check', args: { checkId: 'source.check' },
      });
      log.step('无检查注册表', { ok: check.ok, code: check.code });
      assertEqual(check.ok, false, '没有注册表时 run_check 必须失败');
      assertEqual(check.code, CODES.RUNTIME_TOOL_MISSING, '必须是 AGENT_RUNTIME_TOOL_MISSING');
      const view = noChecks.coordinator.getCandidateView(noChecks.ctx);
      assertEqual(view.checks.every((item) => item.status === 'NOT_RUN'), true, '注册表缺失时不得声称任何检查已通过');
      assertEqual(view.partial, true, '注册表缺失时 partial 必须为 true');

      // 3) 微信验证器缺失（注册表有 runCheck，但没有 verifyWechat）
      const withoutWechat = fixture.createFakeChecks();
      const { verifyWechat, ...registryWithoutWechat } = withoutWechat.registry;
      assertEqual(typeof verifyWechat, 'function', '替身默认提供 verifyWechat（用于对照）');
      const noWechat = workspace('f04c', { coordinator: { checks: registryWithoutWechat } });
      onCleanup(noWechat.ws.dispose);
      await fixture.writeFilesBatched(noWechat.coordinator, noWechat.ctx, [
        { path: 'pages/menu/index.wxml', content: '<view>w</view>\n' },
      ]);
      await fixture.runFourChecks(noWechat.coordinator, noWechat.ctx);
      const wechat = await noWechat.coordinator.invokeTool({
        ...noWechat.ctx, tool: 'verify_wechat', args: { appId: 'wxe2eprobe0000000' },
      });
      log.step('无微信验证器', { ok: wechat.ok, code: wechat.code, message: wechat.message });
      assertEqual(wechat.ok, false, '没有微信验证器时 verify_wechat 必须失败');
      assertEqual(wechat.code, CODES.RUNTIME_TOOL_MISSING, '必须是 AGENT_RUNTIME_TOOL_MISSING');
      assertEqual(/微信/.test(String(wechat.message)), true, '文案必须说明是微信验证不可用（不是"检查通过"）');
      const afterView = noWechat.coordinator.getCandidateView(noWechat.ctx);
      const wechatCheck = afterView.checks.find((item) => item.checkId === 'mini.check' || item.checkId === 'output.consistency');
      assert(wechatCheck, '视图必须仍列出四项检查');
      assertEqual(afterView.partial, true, '微信运行时未验证时 partial 必须为 true');
      return {
        detail: 'direct/注册表/微信验证器三处缺失都返回 AGENT_RUNTIME_TOOL_MISSING；视图仍 NOT_RUN + partial=true',
        observed: { turn: turn.code, check: check.code, wechat: wechat.code },
      };
    },
  },
  {
    id: 'F05',
    group: GROUP,
    title: '静态面：facade 代码里引用的每个 CODES.<X> 常量都必须真实存在（否则失败信封会丢码）',
    expected: 'desktop/agent-tools-ipc.cjs 源码中所有 CODES.X 引用都能在该模块的 CODES 表里找到',
    run: async ({ log }) => {
      const source = fs.readFileSync(path.join(fixture.REPO, 'desktop', 'agent-tools-ipc.cjs'), 'utf8');
      const used = new Map();
      // 只统计**本模块**的 CODES 表引用：`EXPORT_CODES.X` 这类前缀别名有自己的表（下一段单独校验），
      // 不能被 `CODES\.` 的子串匹配误算成本模块缺失（E-CLOSE：修掉这处误报，同时把别名也纳入校验）。
      for (const match of source.matchAll(/(?<![A-Z_])CODES\.([A-Z_]+)/g)) {
        const line = source.slice(0, match.index).split('\n').length;
        if (!used.has(match[1])) used.set(match[1], line);
      }
      const declared = new Set(Object.keys(ipcMod.CODES));
      const missing = Array.from(used.entries()).filter(([name]) => !declared.has(name));
      log.step('CODES 引用数', { referenced: used.size, declared: declared.size, missing: missing.length });
      assertEqual(missing.length, 0, 'IPC facade 引用了不存在的 CODES 常量（失败体会丢码）：'
        + missing.map(([name, line]) => name + '（第 ' + line + ' 行）').join('、'));
      // 别名表同样必须存在：`EXPORT_CODES.<X>` 得能在 export-adopted 模块自己的表里找到。
      const exportCodes = require(path.join(fixture.REPO, 'desktop', 'agent-workspace', 'export-adopted.cjs')).EXPORT_CODES;
      const exportKeys = new Set(Object.keys(exportCodes || {}));
      const exportUsed = new Map();
      for (const match of source.matchAll(/EXPORT_CODES\.([A-Z_]+)/g)) {
        const line = source.slice(0, match.index).split('\n').length;
        if (!exportUsed.has(match[1])) exportUsed.set(match[1], line);
      }
      const exportMissing = Array.from(exportUsed.entries()).filter(([name]) => !exportKeys.has(name));
      log.step('EXPORT_CODES 引用数', { referenced: exportUsed.size, declared: exportKeys.size, missing: exportMissing.length });
      assertEqual(exportMissing.length, 0, 'IPC facade 引用了不存在的 EXPORT_CODES 常量：'
        + exportMissing.map(([name, line]) => name + '（第 ' + line + ' 行）').join('、'));
      // 只要求 facade 自己产出的码必须在表内（RUN_NOT_FOUND 等由 coordinator 透传，不属于本模块的常量）。
      for (const required of ['PROJECT_ID_INVALID', 'PAYLOAD_INVALID', 'RUNTIME_TOOL_MISSING', 'CHECK_UNKNOWN']) {
        assertEqual(declared.has(required), true, 'CODES 表缺少 facade 自用的冻结码 ' + required);
      }
      return {
        detail: 'agent-tools-ipc.cjs 的 ' + used.size + ' 个 CODES 引用与 '
          + exportUsed.size + ' 个 EXPORT_CODES 引用全部存在',
        observed: { referenced: used.size, declared: declared.size, exportReferenced: exportUsed.size },
      };
    },
  },
];

module.exports = { GROUP, CASES };
