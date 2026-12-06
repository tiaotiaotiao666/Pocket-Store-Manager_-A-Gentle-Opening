'use strict';

/**
 * 截图识别的超时与失败复盘（2026-11-19，2026-12-06 对齐 150 秒）。
 *
 * 背景：`frontend:analyze` 曾复用设置的 `agentTimeoutMs`。用户把对话超时设成
 * 12000ms 后，视觉链路（deepseek-flash 单次实测 3–23 秒、至少 2 轮）必然被提前掐断，
 * 界面只显示「识别超时（12000ms）」。这里锁定三个行为：
 * 1. 识别有独立超时，缺省至少 150 秒（服务端 120 秒整轮预算 + 30 秒余量），
 *    且不受 agentTimeoutMs 变小影响；必须大于服务端预算，否则桌面先放弃、
 *    用户看不到服务端真实失败分类。
 * 2. 识别失败把 code/message/时间写进 run.json.lastAnalyze，便于复盘且不落图片。
 * 3. 服务端模型链路失败码（DEEPSEEK_* / FRONTEND_MODEL_*）只按 code + 白名单
 *    reason 映射固定中文提示：说明「本次没有覆盖现有项目」、不回填服务端正文、
 *    不出现裸「HTTP 502」。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO = path.resolve(__dirname, '..');
const IPC_PATH = path.join(REPO, 'desktop', 'frontend-reconstruct-ipc.cjs');
const {
  createFrontendReconstructIpc,
  resolveAnalyzeTimeoutMs,
  ANALYZE_MIN_TIMEOUT_MS,
  ANALYZE_MAX_TIMEOUT_MS,
  CODES,
} = require(IPC_PATH);

function tempUserData(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-timeout-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不影响断言 */
    }
  });
  return dir;
}

function trustedEvent() {
  return {
    senderFrame: { url: 'http://127.0.0.1:5173/' },
    sender: { send: () => {} },
  };
}

function stubCredentials() {
  return {
    getAuthorization: async () => ({ ok: true, authorization: 'Bearer ds_stub', expiresAt: null }),
    invalidate: () => {},
    describe: () => ({ hasToken: true, expiresAt: null, lastFailureCode: null }),
  };
}

function analyzePayload() {
  const dataBase64 = 'aGVsbG8td29ybGQ=';
  return {
    projectId: 'p_abc12345',
    runId: 'frun-ipc-1',
    requestId: 'fr-ipc-1',
    utterance: '按截图重构首页，保留下单',
    image: { mediaType: 'image/png', dataBase64 },
    targetPages: ['home'],
    current: {
      baseTemplate: { id: 'ordering-base', version: '1.0.0' },
      frontendPack: null,
      presentationPatch: {},
    },
    consent: {
      confirmedAt: new Date().toISOString(),
      imageDigest: 'sha256:' + crypto.createHash('sha256').update(dataBase64, 'utf8').digest('hex'),
      host: '127.0.0.1:3000',
      purpose: 'frontend-reconstruct',
    },
  };
}

test('识别超时解析：agentTimeoutMs=12000 时仍给到 150 秒，独立配置优先', () => {
  assert.strictEqual(ANALYZE_MAX_TIMEOUT_MS, 150000, '识别超时上限必须是服务端 120 秒预算 + 30 秒余量');
  assert.strictEqual(resolveAnalyzeTimeoutMs({ agentTimeoutMs: 12000 }), 150000);
  assert.strictEqual(resolveAnalyzeTimeoutMs({ agentTimeoutMs: 30000 }), 150000);
  assert.strictEqual(resolveAnalyzeTimeoutMs({ agentTimeoutMs: 120000 }), ANALYZE_MAX_TIMEOUT_MS);
  assert.strictEqual(resolveAnalyzeTimeoutMs({}), 150000);
  assert.strictEqual(
    resolveAnalyzeTimeoutMs({ analyzeTimeoutMs: 60000, agentTimeoutMs: 12000 }),
    60000,
    '独立配置必须优先于对话超时',
  );
  assert.strictEqual(resolveAnalyzeTimeoutMs({ analyzeTimeoutMs: 1000 }), ANALYZE_MIN_TIMEOUT_MS);
  assert.strictEqual(resolveAnalyzeTimeoutMs({ analyzeTimeoutMs: 999999 }), ANALYZE_MAX_TIMEOUT_MS);
});

test('识别超时：配置为 12000ms 时实际按 150 秒等待，并写入可复盘的 lastAnalyze', async (t) => {
  const userDataDir = tempUserData(t);
  const created = createFrontendReconstructIpc({
    userDataDir,
    credentials: stubCredentials(),
    fetchImpl: async () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    },
    resolveConfig: async () => ({
      apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
      agentTransport: 'http',
      agentTimeoutMs: 12000,
    }),
  });

  const result = await created.handlers['frontend:analyze'](trustedEvent(), analyzePayload());
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, CODES.ANALYZE_TIMEOUT);
  assert.match(result.message, /已等待 150 秒/, '实际等待时间必须是 150 秒而不是 12 秒');
  assert.match(result.message, /本次没有覆盖现有项目/);

  const runFile = path.join(
    userDataDir,
    'projects',
    'p_abc12345',
    'frontend-runs',
    'frun-ipc-1',
    'run.json',
  );
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  assert.strictEqual(run.lastAnalyze.ok, false);
  assert.strictEqual(run.lastAnalyze.code, CODES.ANALYZE_TIMEOUT);
  assert.ok(typeof run.lastAnalyze.at === 'string' && run.lastAnalyze.at.length > 0);
  assert.deepStrictEqual(run.attempts, [], '识别失败不得伪造候选 attempt');
  assert.ok(!JSON.stringify(run).includes('aGVsbG8td29ybGQ='), 'run.json 不得包含图片 base64');
});
test('模型输出不完整：code 与白名单 reason 写入 lastAnalyze，且不落图片', async (t) => {
  const userDataDir = tempUserData(t);
  const created = createFrontendReconstructIpc({
    userDataDir,
    credentials: stubCredentials(),
    fetchImpl: async () => ({
      status: 502,
      text: async () => JSON.stringify({
        code: 'FRONTEND_MODEL_RESPONSE_INVALID',
        message: '模型返回不是合法、完整的 JSON，未产出任何候选。',
        details: { reason: 'truncated', ignored: '不应落盘' },
      }),
    }),
    resolveConfig: async () => ({
      apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
      agentTransport: 'http',
      agentTimeoutMs: 12000,
    }),
  });

  const result = await created.handlers['frontend:analyze'](trustedEvent(), analyzePayload());
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'FRONTEND_MODEL_RESPONSE_INVALID');
  assert.deepStrictEqual(result.details, { reason: 'truncated' });
  assert.match(result.message, /被截断/);
  assert.match(result.message, /本次没有覆盖现有项目/);
  assert.doesNotMatch(result.message, /HTTP \d{3}/, '不能把裸状态码当提示');
  assert.ok(!result.message.includes('模型返回不是合法'), '不回填服务端 message');

  const runFile = path.join(
    userDataDir,
    'projects',
    'p_abc12345',
    'frontend-runs',
    'frun-ipc-1',
    'run.json',
  );
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  assert.deepStrictEqual(run.lastAnalyze, {
    ok: false,
    code: 'FRONTEND_MODEL_RESPONSE_INVALID',
    message: '模型输出被截断，没有拿到完整的结构化页面，本次没有覆盖现有项目。可以稍后重试。',
    reason: 'truncated',
    at: run.lastAnalyze.at,
  });
  assert.ok(typeof run.lastAnalyze.at === 'string' && run.lastAnalyze.at.length > 0);
  assert.deepStrictEqual(run.attempts, []);
  assert.ok(!JSON.stringify(run).includes('aGVsbG8td29ybGQ='));
  assert.ok(!JSON.stringify(run).includes('不应落盘'));
});

/**
 * 服务端模型链路失败 → 桌面固定中文提示。
 *
 * 事实源：server/src/agent/frontend-reconstruct/{service,errors}.ts 与
 * server/src/agent/agent-exception.filter.ts。桌面只认 code（+白名单 reason），
 * 用户看到的必须是「没有覆盖现有项目」的人话，而不是 HTTP 502 或服务端正文。
 */
const UPSTREAM_CASES = [
  {
    name: 'DEEPSEEK_RESPONSE_INVALID',
    status: 502,
    body: { code: 'DEEPSEEK_RESPONSE_INVALID', message: 'DeepSeek 返回内容无法识别，请稍后重试。上游正文 SECRET-BODY' },
    expectCode: 'DEEPSEEK_RESPONSE_INVALID',
    expectText: /内容无法识别/,
  },
  {
    name: 'FRONTEND_MODEL_RESPONSE_INVALID + truncated',
    status: 502,
    body: { code: 'FRONTEND_MODEL_RESPONSE_INVALID', message: '模型返回不是合法、完整的 JSON，未产出任何候选。', details: { reason: 'truncated', path: '$.pages[0]' } },
    expectCode: 'FRONTEND_MODEL_RESPONSE_INVALID',
    expectText: /被截断/,
    expectReason: 'truncated',
  },
  {
    name: 'FRONTEND_MODEL_CALL_LIMIT',
    status: 429,
    body: { code: 'FRONTEND_MODEL_CALL_LIMIT', message: '本次重构运行的模型调用次数已达上限。' },
    expectCode: 'FRONTEND_MODEL_CALL_LIMIT',
    expectText: /调用次数已达上限/,
  },
  {
    name: 'DEEPSEEK_TIMEOUT',
    status: 504,
    body: { code: 'DEEPSEEK_TIMEOUT', message: 'DeepSeek 响应超时，请稍后重试。' },
    expectCode: 'DEEPSEEK_TIMEOUT',
    expectText: /超时/,
  },
  {
    name: 'DEEPSEEK_UPSTREAM_ERROR',
    status: 502,
    body: { code: 'DEEPSEEK_UPSTREAM_ERROR', message: 'DeepSeek 服务暂时不可用，请稍后重试。' },
    expectCode: 'DEEPSEEK_UPSTREAM_ERROR',
    expectText: /暂时不可用/,
  },
  {
    name: 'DEEPSEEK_AUTH_FAILED',
    status: 502,
    body: { code: 'DEEPSEEK_AUTH_FAILED', message: 'DeepSeek 鉴权失败，请检查服务端模型配置。' },
    expectCode: 'DEEPSEEK_AUTH_FAILED',
    expectText: /凭证不可用/,
  },
  {
    name: 'DEEPSEEK_RATE_LIMITED',
    status: 503,
    body: { code: 'DEEPSEEK_RATE_LIMITED', message: 'DeepSeek 请求过于频繁，请稍后重试。' },
    expectCode: 'DEEPSEEK_RATE_LIMITED',
    expectText: /限流/,
  },
  {
    name: 'DEEPSEEK_RATE_LIMITED 即使 HTTP 429 也按上游 code 映射',
    status: 429,
    body: { code: 'DEEPSEEK_RATE_LIMITED', message: 'DeepSeek 请求过于频繁，请稍后重试。' },
    expectCode: 'DEEPSEEK_RATE_LIMITED',
    expectText: /模型服务限流/,
  },
];

test('模型链路失败码：按 code 映射固定中文提示，写明没有覆盖现有项目，且不回填服务端正文', async (t) => {
  for (const item of UPSTREAM_CASES) {
    const userDataDir = tempUserData(t);
    const created = createFrontendReconstructIpc({
      userDataDir,
      credentials: stubCredentials(),
      fetchImpl: async () => ({ status: item.status, text: async () => JSON.stringify(item.body) }),
      resolveConfig: async () => ({
        apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
        agentTransport: 'http',
        agentTimeoutMs: 12000,
      }),
    });

    const result = await created.handlers['frontend:analyze'](trustedEvent(), analyzePayload());
    assert.strictEqual(result.ok, false, item.name);
    assert.strictEqual(result.code, item.expectCode, item.name);
    assert.match(result.message, item.expectText, item.name);
    assert.match(result.message, /本次没有覆盖现有项目/, `${item.name} 必须明确没有覆盖现有项目`);
    assert.doesNotMatch(result.message, /HTTP \d{3}/, `${item.name} 不得出现裸 HTTP 状态码`);
    assert.doesNotMatch(result.message, /SECRET-BODY|DeepSeek 返回内容|鉴权失败，请检查/, `${item.name} 不得回填服务端 message`);
    assert.doesNotMatch(result.message, /没有重复调用模型/, `${item.name} 上游限流不得作本地调用次数保证`);

    const runFile = path.join(
      userDataDir,
      'projects',
      'p_abc12345',
      'frontend-runs',
      'frun-ipc-1',
      'run.json',
    );
    const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    assert.strictEqual(run.lastAnalyze.ok, false, item.name);
    assert.strictEqual(run.lastAnalyze.code, item.expectCode, item.name);
    assert.strictEqual(run.lastAnalyze.message, result.message, `${item.name} 落盘文案必须与返回一致`);
    assert.strictEqual(run.lastAnalyze.reason, item.expectReason, `${item.name} 只保留白名单 reason`);
    assert.deepStrictEqual(run.attempts, [], `${item.name} 失败不得伪造候选 attempt`);
    const serialized = JSON.stringify(run);
    assert.ok(!serialized.includes('aGVsbG8td29ybGQ='), 'run.json 不得包含图片 base64');
    assert.ok(!serialized.includes('SECRET-BODY'), 'run.json 不得回填服务端正文');
    assert.ok(!serialized.includes('$.pages[0]'), 'run.json 不得回填服务端路径');
  }
});

test('未归类上游异常与非白名单 reason：不裸报 HTTP 状态、不落白名单外 reason', async (t) => {
  const userDataDir = tempUserData(t);
  const created = createFrontendReconstructIpc({
    userDataDir,
    credentials: stubCredentials(),
    fetchImpl: async () => ({
      status: 502,
      text: async () => JSON.stringify({ code: 'FRONTEND_UNLISTED_FAILURE', message: '上游 502' }),
    }),
    resolveConfig: async () => ({
      apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
      agentTransport: 'http',
      agentTimeoutMs: 12000,
    }),
  });
  const result = await created.handlers['frontend:analyze'](trustedEvent(), analyzePayload());
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, CODES.ANALYZE_FAILED);
  assert.match(result.message, /本次没有覆盖现有项目/);
  assert.doesNotMatch(result.message, /HTTP \d{3}/);
  assert.ok(!result.message.includes('上游 502'));

  const reasonIpc = createFrontendReconstructIpc({
    userDataDir: tempUserData(t),
    credentials: stubCredentials(),
    fetchImpl: async () => ({
      status: 502,
      text: async () => JSON.stringify({
        code: 'FRONTEND_MODEL_RESPONSE_INVALID',
        message: '模型返回不是合法、完整的 JSON，未产出任何候选。',
        details: { reason: 'not_whitelisted', path: '$.requirement' },
      }),
    }),
    resolveConfig: async () => ({
      apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
      agentTransport: 'http',
      agentTimeoutMs: 12000,
    }),
  });
  const notWhitelisted = await reasonIpc.handlers['frontend:analyze'](trustedEvent(), analyzePayload());
  assert.strictEqual(notWhitelisted.code, 'FRONTEND_MODEL_RESPONSE_INVALID');
  assert.strictEqual(notWhitelisted.details, null, '白名单外 reason 不得透传');
  assert.match(notWhitelisted.message, /本次没有覆盖现有项目/);
});