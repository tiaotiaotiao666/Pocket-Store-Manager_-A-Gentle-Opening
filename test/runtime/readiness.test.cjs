'use strict';

/**
 * W01 回归：`directRuntime.describe().ready` 只读自检 + 未接线时的能力缺失语义。
 *
 * 背景（verifier 独立 wiring 探针 W01）：验证器要能在**花真实上游额度之前**只读判断
 * 「这条真实入口现在能不能跑」。所以：
 * - `describe().ready === false`（无凭据/未接线）时，`invoke/runTurn` 必须**在发起上游调用前**
 *   返回 `AGENT_RUNTIME_TOOL_MISSING`（零上游调用、零候选写入），而不是包成 `AGENT_TXN_ABORTED`；
 * - `ready === true`（接线齐全）时才允许真正进入模型调用；
 * - 网络/超时/上游 5xx 仍然走 `AGENT_TXN_ABORTED`（W02 语义不许被这次修复冲掉）；
 * - `describe()` 只回布尔与稳定短码，不回密钥、baseUrl 或任何本机路径。
 *
 * 本文件零真实上游：模型通道要么是 createModelChat（未接线时就地抛 DEEPSEEK_NOT_CONFIGURED），
 * 要么是注入的脚本化 fake；Coordinator 也全是 fake（只计调用次数，不碰磁盘）。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const runtime = require(path.join(ROOT, 'desktop', 'agent-runtime'));
const { createModelChat } = require(path.join(ROOT, 'desktop', 'agent-runtime', 'model-chat.cjs'));

const { createDirectWorkspaceRuntime, RUNTIME_CODES } = runtime;

const CONTEXT = Object.freeze({
  projectId: 'proj-ready',
  runId: 'frun-ready',
  turnId: 'fturn-ready',
  attemptId: 'att-ready',
  subject: { kind: 'attempt', attemptId: 'att-ready' },
});

const REQUEST = { utterance: '把菜单页副标题改短一点' };

/** fake Coordinator：只计数，不写盘（用来证明「零候选写入」）。 */
function makeCoordinator() {
  const calls = [];
  return {
    calls,
    invokeTool: async (input) => {
      calls.push(input);
      return { ok: true, data: { echoed: input.tool } };
    },
    assertRunActive: () => ({ ok: true }),
  };
}

/** 脚本化 fake 模型通道：可声明 wired 状态，可计数，可注入抛错。 */
function makeModelChat(options) {
  const opts = options || {};
  const calls = [];
  return {
    calls,
    describe: () => ({ transport: 'direct', wired: opts.wired !== false, supportsVision: true }),
    chat: async (payload) => {
      calls.push(payload);
      if (opts.throwError) throw opts.throwError;
      return {
        model: 'fake-model',
        content: '好的，副标题改成“今天想吃什么？”。',
        toolCalls: [],
        usage: { promptTokens: 8, completionTokens: 4 },
        finishReason: 'stop',
        truncated: false,
        maxTokens: 6000,
        profile: 'direct-edit',
      };
    },
  };
}

function notReadyRuntime(extra) {
  const coordinator = makeCoordinator();
  const run = createDirectWorkspaceRuntime(Object.assign({ coordinator }, extra));
  return { run, coordinator };
}

/* --------------------------- ready=false --------------------------- */

test('ready=false：真实装配（createModelChat 无凭据）→ 只读自检明确说不可跑', async () => {
  const coordinator = makeCoordinator();
  // 与产品一致：modelChat 由 createModelChat 承运，但没有 credentials.chat → describe().wired === false
  const modelChat = createModelChat({});
  assert.equal(modelChat.describe().wired, false, '前置：未接线时 modelChat 必须自报 wired=false');
  const run = createDirectWorkspaceRuntime({ coordinator, modelChat });

  const described = run.describe();
  assert.equal(described.ready, false, 'ready 必须是 false（不是 undefined）');
  assert.equal(described.hasCoordinator, true);
  assert.equal(described.hasTransport, false);
  assert.equal(described.defaultTransport, false);
  assert.equal(described.notReadyReason, 'model_channel_not_wired');
  assert.equal(described.available, true, 'available 仍只表示 Coordinator 是否在场（兼容既有口径）');

  // 只读自检不得泄漏密钥/路径
  const serialized = JSON.stringify(described);
  assert.ok(!/sk-[A-Za-z0-9]{8,}/.test(serialized), 'describe() 不得含密钥');
  assert.ok(!/[A-Za-z]:[\\/]/.test(serialized), 'describe() 不得含绝对路径');
  assert.ok(!serialized.includes('data:image'), 'describe() 不得含 data URL');
});

test('ready=false：连 Coordinator 都没有 → notReadyReason=coordinator_missing', async () => {
  const run = createDirectWorkspaceRuntime({ coordinator: () => null, modelChat: makeModelChat({}) });
  const described = run.describe();
  assert.equal(described.ready, false);
  assert.equal(described.hasCoordinator, false);
  assert.equal(described.hasTransport, true, '模型通道本身是接好的，只是没有工具执行入口');
  assert.equal(described.notReadyReason, 'coordinator_missing');
});

test('未接线时 invoke → AGENT_RUNTIME_TOOL_MISSING，且零上游调用、零候选写入', async () => {
  const coordinator = makeCoordinator();
  const modelChat = createModelChat({});
  const run = createDirectWorkspaceRuntime({ coordinator, modelChat });

  const result = await run.invoke({ context: CONTEXT, request: REQUEST });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, RUNTIME_CODES.RUNTIME_TOOL_MISSING, '缺凭据必须是能力缺失，不是 AGENT_TXN_ABORTED');
  assert.equal(result.code, 'AGENT_RUNTIME_TOOL_MISSING');
  assert.equal(result.nextAction, 'configure-model-credentials', '要给出可执行的下一步');
  assert.equal(result.data.status, 'needs_input');
  assert.equal(result.data.stopReason, 'runtime_tool_missing');
  assert.equal(result.data.modelCalls, 0, '没有凭据时不得发起上游调用');
  assert.deepEqual(result.data.toolCalls, []);
  assert.equal(coordinator.calls.length, 0, '零候选写入：一个工具都没执行');
  assert.ok(!JSON.stringify(result).includes('data:image'));
});

test('显式声明 wired=false 的注入通道同样在调用前 fail-fast（一次 chat 都不能发生）', async () => {
  const coordinator = makeCoordinator();
  const modelChat = makeModelChat({ wired: false });
  const run = createDirectWorkspaceRuntime({ coordinator, modelChat });
  assert.equal(run.describe().ready, false);
  const result = await run.invoke({ context: CONTEXT, request: REQUEST });
  assert.equal(result.code, RUNTIME_CODES.RUNTIME_TOOL_MISSING);
  assert.equal(modelChat.calls.length, 0, 'fail-fast 必须发生在 chat 之前');
  assert.equal(coordinator.calls.length, 0);
});

test('凭据层就地抛 DEEPSEEK_NOT_CONFIGURED → 仍映射成 AGENT_RUNTIME_TOOL_MISSING（旧 direct 适配器同口径）', async () => {
  const coordinator = makeCoordinator();
  const notConfigured = new Error('未配置模型凭据');
  notConfigured.code = 'DEEPSEEK_NOT_CONFIGURED';
  // describe 谎报 wired=true（凭据对象在、但里面没有 key）→ 只能靠错误码兜底
  const modelChat = makeModelChat({ throwError: notConfigured });
  const run = createDirectWorkspaceRuntime({ coordinator, modelChat });
  assert.equal(run.describe().ready, true, '前置：声明为已接线');

  const result = await run.invoke({ context: CONTEXT, request: REQUEST });
  assert.equal(result.ok, false);
  assert.equal(result.code, RUNTIME_CODES.RUNTIME_TOOL_MISSING);
  assert.equal(result.data.status, 'needs_input');
  assert.equal(result.nextAction, 'configure-model-credentials');
  assert.equal(coordinator.calls.length, 0);
});

/* --------------------------- ready=true --------------------------- */

test('ready=true：接线齐全（有 chat）→ describe() 说可跑，且回合真的跑起来', async () => {
  const coordinator = makeCoordinator();
  const modelChat = makeModelChat({});
  const run = createDirectWorkspaceRuntime({ coordinator, modelChat });

  const described = run.describe();
  assert.equal(described.ready, true);
  assert.equal(described.hasCoordinator, true);
  assert.equal(described.hasTransport, true);
  assert.equal(described.notReadyReason, null);

  const result = await run.invoke({ context: CONTEXT, request: REQUEST });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.status, 'completed');
  assert.equal(modelChat.calls.length, 1, '接线齐全时才发起上游调用');
  // 模型通道来自 credentials 时 defaultTransport 为 true（真实装配口径）
  const withCredentials = createDirectWorkspaceRuntime({
    coordinator,
    credentials: { chat: async () => ({ content: 'ok', finishReason: 'stop', toolCalls: [] }) },
  });
  assert.equal(withCredentials.describe().ready, true);
  assert.equal(withCredentials.describe().hasTransport, true);
  assert.equal(withCredentials.describe().defaultTransport, true, 'credentials.chat 在场时 defaultTransport=true');
});

test('W02 语义未被冲掉：网络/上游故障仍是 AGENT_TXN_ABORTED + model_call_failed', async () => {
  const coordinator = makeCoordinator();
  const networkError = new Error('network unreachable');
  networkError.code = 'DEEPSEEK_NETWORK';
  const modelChat = makeModelChat({ throwError: networkError });
  const run = createDirectWorkspaceRuntime({ coordinator, modelChat });
  assert.equal(run.describe().ready, true, '接线是好的，坏的是网络');

  const result = await run.invoke({ context: CONTEXT, request: REQUEST });
  assert.equal(result.ok, false);
  assert.equal(result.code, RUNTIME_CODES.TXN_ABORTED, '网络故障不是能力缺失');
  assert.equal(result.data.status, 'failed');
  assert.equal(result.issues[0].code, 'model_call_failed');
  assert.equal(result.data.modelCalls, 1, '失败调用要如实记账');
});

test('ready 是活的自检：coordinator 惰性接线后 describe() 立刻变 true', async () => {
  const coordinator = makeCoordinator();
  const holder = { current: null };
  const run = createDirectWorkspaceRuntime({ coordinator: () => holder.current, modelChat: makeModelChat({}) });
  assert.equal(run.describe().ready, false);
  assert.equal(run.describe().notReadyReason, 'coordinator_missing');
  holder.current = coordinator;
  assert.equal(run.describe().ready, true);
  assert.equal(run.describe().notReadyReason, null);
});
