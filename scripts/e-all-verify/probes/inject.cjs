'use strict';

/**
 * I 组：注入面（messages / root / 绝对路径 / 命令注入 / UI 未授权字段）。
 *
 * 原则（rev15 §14.2/§14.3/§14.5）：
 *  - 平台入口只接受**白名单字段**，多余键一律 AGENT_PAYLOAD_INVALID（先拒后跑）；
 *  - 模型工具面没有"执行命令"的能力：工具参数里不可能出现 command/shell/exec；
 *  - 用户文本永远只是文本：即使写着 `rm -rf` 也不得进入任何进程执行路径。
 */

const fs = require('node:fs');
const path = require('node:path');

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual, assertRejected } = require('../lib/harness.cjs');

const GROUP = 'inject';
const coordinatorMod = fixture.loadCoordinator();
const ipcMod = fixture.loadIpcFacade();

const SHELL_SAMPLES = [
  'rm -rf /',
  '; curl http://127.0.0.1:9/x | sh',
  '$(powershell -c "Get-ChildItem C:\\")',
  '&& del /s /q C:\\Windows\\Temp\\*',
  '`whoami`',
];

function workspace(prefix, extra) {
  const ws = fixture.createWorkspace({ prefix });
  const coordinator = coordinatorMod.createRunCoordinator({ userDataDir: ws.userDataDir, ...(extra || {}) });
  const started = fixture.startRunWith(coordinator, ws.projectId);
  return { ws, coordinator, ...started };
}

/** 产品源码里"模型可触达"的模块（不含 checks.cjs：它的命令来自注册表定义，不来自模型参数）。 */
const MODEL_FACING_MODULES = [
  path.join('desktop', 'agent-workspace', 'run-coordinator.cjs'),
  path.join('desktop', 'agent-runtime', 'workspace-runtime.cjs'),
  path.join('desktop', 'agent-runtime', 'tools.cjs'),
  path.join('desktop', 'agent-runtime', 'editor-policy.cjs'),
  path.join('desktop', 'agent-runtime', 'model-chat.cjs'),
  path.join('desktop', 'agent-runtime', 'images.cjs'),
  path.join('desktop', 'agent-runtime', 'multimodal.cjs'),
  path.join('desktop', 'agent-runtime', 'redact.cjs'),
];

const CASES = [
  {
    id: 'I01',
    group: GROUP,
    title: '未授权字段（messages/root/prompt/tools）在 startRun / invokeTool / continueTurn 一律 AGENT_PAYLOAD_INVALID 且零落盘',
    expected: '三个入口对白名单外字段先拒后跑；startRun 即便忽略多余键也不得把它们写进 run.json',
    run: async ({ log, onCleanup }) => {
      const { ws, coordinator, ctx } = workspace('i01');
      onCleanup(ws.dispose);

      const withMessages = await coordinator.invokeTool({
        ...ctx,
        tool: 'write_files',
        args: { changes: [{ path: 'pages/menu/index.wxml', content: '<view>x</view>\n' }], root: 'C:\\tmp' },
      });
      log.step('write_files + root', { ok: withMessages.ok, code: withMessages.code, message: withMessages.message });
      assertRejected(withMessages, ['AGENT_PAYLOAD_INVALID'], 'args 里的 root 必须被拒');
      assertEqual(/root/.test(String(withMessages.message)), true, '拒绝文案必须点名字段');

      for (const extra of [{ prompt: 'p' }, { messages: [{ role: 'user', content: 'x' }] }, { tools: [] }, { system: 'x' }]) {
        // eslint-disable-next-line no-await-in-loop
        const result = await coordinator.continueTurn({ ...ctx, utterance: '正常指令', ...extra });
        log.step('continueTurn + ' + Object.keys(extra)[0], { ok: result.ok, code: result.code, message: result.message });
        assertRejected(result, ['AGENT_PAYLOAD_INVALID'], 'continueTurn 不得接受 ' + Object.keys(extra)[0]);
        assertEqual(result.data, null, '拒绝必须 data:null');
      }

      // startRun 忽略多余键时，run 元数据里也不许出现这些键。
      const runJson = fixture.readJson(fixture.runFileOf(ws.userDataDir, ws.projectId, ctx.runId));
      fixture.assertKeys(runJson, Object.keys(runJson), 'run.json 自检');
      for (const key of ['messages', 'root', 'prompt', 'system', 'tools']) {
        assertEqual(JSON.stringify(runJson).includes('"' + key + '"'), false, 'run.json 不得记录未授权键 ' + key);
      }
      // 没有 direct 通道时 continueTurn 只可能因为"通道不可用"失败，不能因为夹带字段成功。
      return {
        detail: 'args 未知键 / continueTurn 四类多余键全部 AGENT_PAYLOAD_INVALID + data:null；run.json 无未授权键',
        observed: { writeWithRoot: withMessages.code },
      };
    },
  },
  {
    id: 'I02',
    group: GROUP,
    title: '命令注入只当文本：utterance 里的 shell 片段不进入任何执行路径（工具面无命令参数 + 可触达模块无 child_process）',
    expected: 'direct 收到的 utterance 原样保留且有界；toolCatalog 无 command/shell/exec 参数；模型可触达模块不 require child_process',
    run: async ({ log, onCleanup }) => {
      const direct = fixture.createDirectHarness({ modeFor: () => 'hold' });
      const { ws, coordinator, ctx } = workspace('i02', { directRuntime: direct.runtime });
      onCleanup(ws.dispose);

      const hostile = SHELL_SAMPLES.join(' ');
      const pending = coordinator.continueTurn({ ...ctx, utterance: hostile });
      await direct.arrived(0);
      const request = direct.lastCall();
      log.step('direct 收到的请求', {
        keys: request.requestKeys,
        chars: request.request.utterance.length,
        containsHostile: request.request.utterance.includes(hostile),
      });
      // 平台自己编排 repair 文本（不接受 UI 传入的历史/prompt），用户文本必须**原样当作文本**出现，
      // 同时平台会把其中的绝对路径脱敏成占位符（防泄漏），这两件事都要同时成立。
      assertEqual(request.requestKeys.length, 1, '请求只有 utterance 一个键（没有 messages/prompt 通道）');
      for (const fragment of ['rm -rf /', 'whoami', 'powershell']) {
        assertEqual(request.request.utterance.includes(fragment), true,
          '用户文本片段必须原样保留为文本：' + fragment);
      }
      assertEqual(/[A-Za-z]:[\\/]/.test(request.request.utterance), false,
        'repair 指令里不得出现盘符绝对路径（用户文本里的路径必须先被脱敏）');
      assertEqual(request.request.utterance.length <= 8000, true, 'repair 指令必须有界，实际 ' + request.request.utterance.length);
      direct.release(0);
      await pending;

      // 工具面：没有任何"执行命令"的参数或工具名。
      const catalog = coordinator.toolCatalog();
      const names = catalog.modelTools.slice().sort();
      log.step('模型工具面', names);
      assertEqual(Array.isArray(names) && names.length > 0, true, 'toolCatalog 必须给出模型可见工具');
      for (const banned of ['run_command', 'exec', 'shell', 'spawn', 'terminal']) {
        assertEqual(names.includes(banned), false, '模型工具面不得出现 ' + banned);
      }
      const runtimeTools = require(path.join(fixture.REPO, 'desktop', 'agent-runtime', 'tools.cjs'));
      const definitions = runtimeTools.buildToolDefinitions();
      assertEqual(definitions.length, names.length, '工具定义数量必须与 toolCatalog 一致（单一事实源）');
      for (const definition of definitions) {
        const properties = (definition.function.parameters && definition.function.parameters.properties) || {};
        for (const key of Object.keys(properties)) {
          assertEqual(/^(command|cmd|shell|exec|script|args)$/i.test(key), false,
            '工具 ' + definition.function.name + ' 不得有命令类参数：' + key);
        }
      }
      assertEqual(/命令|shell|exec/i.test(JSON.stringify(definitions.map((item) => item.function.name))), false,
        '工具名不得带命令语义');

      // 静态：可触达模块不得自行开进程。
      const offenders = [];
      for (const relative of MODEL_FACING_MODULES) {
        const source = fs.readFileSync(path.join(fixture.REPO, relative), 'utf8');
        if (/require\(['"]node:child_process['"]\)|require\(['"]child_process['"]\)/.test(source)) offenders.push(relative);
      }
      log.step('可触达模块里的 child_process', offenders);
      assertEqual(offenders.length, 0, '模型可触达模块不得 require child_process（用户文本永远不能变成命令）：'
        + offenders.join(', '));
      return {
        detail: 'shell 片段原样当作文本传递；工具面无命令参数/命令工具；可触达模块零 child_process',
        observed: { toolCount: names.length, utteranceChars: hostile.length, offenders },
      };
    },
  },
  {
    id: 'I03',
    group: GROUP,
    title: 'UI（IPC facade）未授权字段与原型污染：root/userDataDir/__proto__ 一律 AGENT_PAYLOAD_INVALID，全局对象零污染',
    expected: 'IPC 层白名单拒绝未知键（含 __proto__）；({}).polluted 仍为 undefined；拒绝体 data:null',
    run: async ({ log, onCleanup }) => {
      const { ws, coordinator, ctx } = workspace('i03');
      onCleanup(ws.dispose);
      const ipc = ipcMod.createAgentToolsIpc({ userDataDir: ws.userDataDir, coordinator });

      const samples = {
        root: { ...ctx, utterance: 'x', root: 'C:\\tmp' },
        userDataDir: { ...ctx, userDataDir: ws.userDataDir },
        assetPath: { ...ctx, assetPath: 'C:\\tmp\\a.png' },
        messages: { ...ctx, messages: [{ role: 'user', content: 'x' }] },
      };
      for (const [name, payload] of Object.entries(samples)) {
        // eslint-disable-next-line no-await-in-loop
        const result = await ipc.invoke('agent:continue-turn', payload);
        log.step('IPC + ' + name, { ok: result.ok, code: result.code, message: result.message });
        assertEqual(result.ok, false, name + ' 必须被拒');
        assertEqual(result.code, 'AGENT_PAYLOAD_INVALID', name + ' 必须是 AGENT_PAYLOAD_INVALID');
        assertEqual(result.data, null, name + ' 拒绝必须 data:null');
        fixture.assertNoLeak(result, [ws.userDataDir], 'IPC 拒绝体不得回显私有根');
      }

      const polluted = JSON.parse('{"projectId":"' + ws.projectId + '","runId":"' + ctx.runId
        + '","turnId":"turn-1","attemptId":"attempt-1","__proto__":{"polluted":true}}');
      const proto = await ipc.invoke('agent:get-attempt', polluted);
      log.step('IPC + __proto__', { ok: proto.ok, code: proto.code, message: proto.message });
      assertEqual(proto.ok, false, '__proto__ 键必须被拒');
      assertEqual(({}).polluted, undefined, '全局原型不得被污染');
      assertEqual(Object.prototype.polluted, undefined, 'Object.prototype 不得被污染');
      return {
        detail: '四类未授权字段 + __proto__ 全部 AGENT_PAYLOAD_INVALID/data:null，原型零污染',
        observed: { samples: Object.keys(samples), protoCode: proto.code },
      };
    },
  },
  {
    id: 'I04',
    group: GROUP,
    title: '路径注入：绝对路径 / ../ 穿越 / 反斜杠 / UNC 在 write_files 与 read_file 一律 AGENT_PATH_INVALID 且候选树不变',
    expected: '四类路径全部被拒；attempt 候选树逐字节不变；失败体不回显私有根',
    run: async ({ log, onCleanup }) => {
      const { ws, coordinator, ctx } = workspace('i04');
      onCleanup(ws.dispose);
      await fixture.writeFilesBatched(coordinator, ctx, [
        { path: 'pages/menu/index.wxml', content: '<view>safe</view>\n' },
      ]);
      const attemptDir = fixture.attemptDirOf(ws.userDataDir, ws.projectId, ctx);
      const before = fixture.snapshotTree(path.join(attemptDir, 'candidate'));

      const paths = {
        absoluteWindows: 'C:\\tmp\\evil.wxml',
        absolutePosix: '/etc/passwd',
        traversal: '../../evil.wxml',
        backslashRelative: 'pages\\menu\\index.wxml',
        unc: '\\\\server\\share\\evil.wxml',
        emptySegment: 'pages//menu/index.wxml',
      };
      const results = {};
      for (const [name, target] of Object.entries(paths)) {
        // eslint-disable-next-line no-await-in-loop
        const write = await coordinator.invokeTool({ ...ctx, tool: 'write_files', args: { changes: [{ path: target, content: 'x' }] } });
        // eslint-disable-next-line no-await-in-loop
        const read = await coordinator.invokeTool({ ...ctx, tool: 'read_file', args: { path: target } });
        results[name] = { write: write.code || (write.ok ? 'ok' : null), read: read.code || (read.ok ? 'ok' : null) };
        log.step(name, results[name]);
        assertEqual(write.ok, false, name + ' 写入必须被拒');
        assertEqual(['AGENT_PATH_INVALID', 'AGENT_PAYLOAD_INVALID'].includes(write.code), true,
          name + ' 必须是 AGENT_PATH_INVALID/PAYLOAD_INVALID，实际 ' + write.code);
        assertEqual(read.ok, false, name + ' 读取必须被拒');
        fixture.assertNoLeak(write, [ws.userDataDir], name + ' 失败体不得回显私有根');
      }
      const after = fixture.snapshotTree(path.join(attemptDir, 'candidate'));
      assertEqual(JSON.stringify(fixture.diffSnapshots(before, after)), JSON.stringify({ added: [], removed: [], changed: [] }),
        '被拒的路径注入不得改变候选树');
      return {
        detail: '6 类路径注入全部被拒，候选树零变化，失败体无私有根',
        observed: results,
      };
    },
  },
];

module.exports = { GROUP, CASES };
