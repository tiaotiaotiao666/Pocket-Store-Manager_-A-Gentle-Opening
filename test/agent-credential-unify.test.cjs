'use strict';

/**
 * F2：三条 Agent HTTP 链路（agent-run / template-candidates / template-revise）
 * 在桌面模式下都必须走主进程代理，而不是渲染层匿名 fetch。
 *
 * 断言重点：
 * - 请求确实落到 `agent:http`（payload 只有 url/body/headers）；
*  - 渲染层传入的 Authorization 不会被带到主进程；
 * - 返回的候选/草稿仍走原有校验（不因换通道而绕过候选门禁）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const CONTRACT_RUN = 'agent-run.v1';
const CONTRACT_CAND = 'agent-template-candidates.v1';

function contractDraft(overrides = {}) {
  return {
    storeName: '番茄小馆',
    category: '快餐',
    businessHours: '10:00-21:00',
    fulfillment: { dineIn: true, takeaway: true },
    dishes: [
      { id: 'dish_1', name: '番茄炒蛋', priceCents: 1800, description: '' },
    ],
    ...overrides,
  };
}

function validRunResponse(overrides = {}) {
  return {
    contractVersion: CONTRACT_RUN,
    runId: 'run_f2_1',
    status: 'reviewing',
    reply: '资料整理好了。',
    draft: contractDraft(),
    missingFields: [],
    errors: [],
    nextQuestion: null,
    trace: {
      modelCalls: 1,
      toolCalls: [{ callId: 'c1', name: 'update_store_draft', ok: true, latencyMs: 2, attempts: 1, truncated: false }],
      stopReason: 'final_answer',
      degraded: false,
    },
    meta: { transport: 'http', provider: 'deepseek', mock: false, model: 'deepseek-chat', latencyMs: 10, runId: 'run_f2_1' },
    ...overrides,
  };
}

function validCandidatesResponse() {
  return {
    contractVersion: CONTRACT_CAND,
    turnId: 'turn-f2',
    orderedTemplateIds: ['signature-kitchen', 'warm-bistro', 'modern-coffee'],
    reasons: {
      'signature-kitchen': '有招牌菜，适合主图。',
      'warm-bistro': '家常菜最贴合。',
      'modern-coffee': '可作为备选。',
    },
    meta: { transport: 'http', provider: 'deepseek', mock: false, model: 'deepseek-chat', latencyMs: 11 },
  };
}

function installBridge(responder) {
  const seen = [];
  global.window = {
    smartStore: {
      isDesktop: true,
      agentHttp: async (payload) => {
        seen.push(payload);
        const body = responder(payload);
        if (!body) {
          return { ok: false, code: 'AGENT_HTTP_UNREACHABLE', message: '连不上本机模型服务，请确认后端已启动后重试。' };
        }
        return { ok: true, status: body.status ?? 200, bodyText: JSON.stringify(body.body), contentType: 'application/json' };
      },
    },
  };
  return seen;
}

async function loadConfig() {
  return import('../src/services/agentTurn/agentServiceConfig.js');
}

async function withHttpMode(run) {
  const config = await loadConfig();
  config.applyAgentRuntimeConfig({ transport: 'http', baseUrl: 'http://127.0.0.1:3000', timeoutMs: 8000 });
  try {
    return await run(config);
  } finally {
    config.resetAgentRuntimeConfig();
  }
}

test('F2-RUN-1 agent-run 经主进程代发，且不带渲染层 Authorization', async () => {
  const seen = installBridge(() => ({ status: 200, body: validRunResponse() }));
  try {
    await withHttpMode(async () => {
      const { createAgentRunService } = await import('../src/services/agentTurn/agentRunService.js');
      const service = createAgentRunService({ getAuthorization: () => 'Bearer SHOULD_NOT_APPEAR' });
      const result = await service.requestAgentRun({
        utterance: '菜单：番茄炒蛋 18 元',
        draft: { storeName: '', category: '', businessHours: '', fulfillment: {}, dishes: [] },
      });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, 'http://127.0.0.1:3000/api/v1/agent/run');
      assert.equal(JSON.stringify(seen[0]).includes('SHOULD_NOT_APPEAR'), false);
      assert.equal(seen[0].body.contractVersion, CONTRACT_RUN);
      assert.equal(result.draft.dishes.length, 1);
    });
  } finally {
    delete global.window;
  }
});

test('F2-CAND-1 模板候选经主进程代发，响应仍按既有契约校验', async () => {
  const seen = installBridge(() => ({ status: 200, body: validCandidatesResponse() }));
  try {
    await withHttpMode(async () => {
      const { requestTemplateCandidates } = await import('../src/services/agentTurn/templateCandidatesService.js');
      const result = await requestTemplateCandidates({
        selectedFeatures: ['scan-order', 'product-catalog'],
        customPrompt: '',
      });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, 'http://127.0.0.1:3000/api/v1/agent/template-candidates');
      assert.equal(seen[0].body.contractVersion, CONTRACT_CAND);
      assert.deepEqual(result.orderedTemplateIds, ['signature-kitchen', 'warm-bistro', 'modern-coffee']);
      assert.equal(result.reasons['warm-bistro'], '家常菜最贴合。');
    });
  } finally {
    delete global.window;
  }
});

test('F2-CAND-2 桥不可用/后端不可达时仍降级为本地候选，不冒充模型结果', async () => {
  const seen = installBridge(() => null);
  try {
    await withHttpMode(async () => {
      const { buildTemplateCandidates } = await import('../src/services/agentService.js');
      const candidates = await buildTemplateCandidates({ selectedFeatures: [], customPrompt: '' });
      assert.equal(seen.length, 1);
      assert.equal(candidates.length, 3);
      assert.equal(candidates.meta.degraded, true, '桥不可达必须显式标记降级，不冒充模型结果');
      assert.equal(typeof candidates.meta.degradedReason, 'string');
    });
  } finally {
    delete global.window;
  }
});
