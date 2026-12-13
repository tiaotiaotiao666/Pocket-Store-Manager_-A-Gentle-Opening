'use strict';

/**
 * C5-A2：Electron 显式模型传输（local-direct / cloud-proxy）测试。
 *
 * 重点证据：
 * - 云代理失败（网络 / 401 / 403 / 429 / 5xx / 超时 / 非法响应）时，本机 direct 的 spy 调用次数为 0；
 * - 云代理只发白名单字段，绝不发送 model / baseUrl / apiKey / provider / url / headers；
 * - 多轮 tools / tool_call_id 原样往返；
 * - 日志不含 Key、Token、Prompt 和 base64。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  createCloudModelTransport,
  CLOUD_PROXY_ERROR_CODES,
} = require(path.join(ROOT, 'desktop', 'model-cloud-transport.cjs'));
const {
  createModelTransportSelector,
  resolveModelTransportMode,
  MODEL_TRANSPORT_MODES,
} = require(path.join(ROOT, 'desktop', 'model-transport.cjs'));
const { createModelIpc } = require(path.join(ROOT, 'desktop', 'model-ipc.cjs'));
const { createModelChat } = require(path.join(ROOT, 'desktop', 'agent-runtime', 'model-chat.cjs'));

const ORIGIN = 'https://cloud.example.com';
const TOKEN = 'session-token-abcdefghijklmnop';
const LOCAL_KEY = 'sk-local-safestorage-key-should-never-appear';

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

function proxyOk(overrides = {}) {
  return {
    contractVersion: 'model-proxy.v1',
    requestId: 'req-1',
    provider: 'deepseek',
    model: 'deepseek-flash',
    message: { role: 'assistant', content: '你好' },
    finishReason: 'stop',
    usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
    truncated: false,
    ...overrides,
  };
}

function createHarness(options = {}) {
  const calls = [];
  const logs = [];
  let invalidated = 0;
  const session = options.session === undefined
    ? { ok: true, origin: ORIGIN, authorization: `Bearer ${TOKEN}` }
    : options.session;
  const fetchImpl = options.fetchImpl || (async () => jsonResponse(200, proxyOk()));
  const transport = createCloudModelTransport({
    getSession: () => session,
    invalidateSession: () => {
      invalidated += 1;
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
      return fetchImpl(url, init);
    },
    onLog: (entry) => logs.push(entry),
    allowInsecureOrigin: options.allowInsecureOrigin === true,
  });
  return {
    transport,
    calls,
    logs,
    get invalidated() {
      return invalidated;
    },
  };
}

const basePayload = () => ({
  messages: [{ role: 'user', content: '你好' }],
});

test('默认模式永远是本机直连，未知取值也回落成本机直连', () => {
  assert.equal(resolveModelTransportMode(undefined), 'local-direct');
  assert.equal(resolveModelTransportMode({}), 'local-direct');
  assert.equal(resolveModelTransportMode({ modelTransport: 'cloud' }), 'local-direct');
  assert.equal(resolveModelTransportMode({ modelTransport: 'cloud-proxy' }), 'cloud-proxy');
  assert.deepEqual([...MODEL_TRANSPORT_MODES], ['local-direct', 'cloud-proxy']);
});

test('local-direct：原行为保持，选择层只调用本机 direct', async () => {
  let directCalls = 0;
  let cloudCalls = 0;
  const selector = createModelTransportSelector({
    direct: async (request) => {
      directCalls += 1;
      assert.equal(request.model, 'deepseek-flash');
      return { model: 'deepseek-flash', content: '本机结果', toolCalls: [], usage: null, finishReason: 'stop' };
    },
    cloud: { chat: async () => { cloudCalls += 1; return {}; } },
    getMode: () => 'local-direct',
  });
  const result = await selector.chat({ model: 'deepseek-flash', messages: basePayload().messages });
  assert.equal(result.content, '本机结果');
  assert.equal(directCalls, 1);
  assert.equal(cloudCalls, 0);
});

test('cloud-proxy：请求体只含白名单字段，不发送 model/baseUrl/apiKey/provider/url/headers', async () => {
  const harness = createHarness();
  await harness.transport.chat({
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    apiKey: LOCAL_KEY,
    provider: 'deepseek',
    url: 'https://evil.example.com',
    headers: { Authorization: `Bearer ${LOCAL_KEY}` },
    profile: 'direct-edit',
    thinking: { type: 'enabled' },
    timeoutMs: 5000,
    maxTokens: 2048,
    temperature: 0.2,
    messages: [{ role: 'user', content: '你好' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
    response_format: { type: 'json_object' },
  });

  assert.equal(harness.calls.length, 1);
  const call = harness.calls[0];
  assert.equal(call.url, `${ORIGIN}/api/v1/model-proxy/chat`);
  assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(Object.keys(call.body).sort(), ['max_tokens', 'messages', 'response_format', 'temperature', 'tool_choice', 'tools']);
  const serialized = JSON.stringify(call.body);
  for (const forbidden of ['baseUrl', 'apiKey', 'provider', 'model', 'url', 'headers', LOCAL_KEY, 'evil.example.com']) {
    assert.equal(serialized.includes(forbidden), false, `请求体不应包含 ${forbidden}`);
  }
  assert.equal(call.body.max_tokens, 2048);
  assert.equal(call.body.temperature, 0.2);
  assert.equal(call.body.tool_choice, 'auto');
  assert.deepEqual(call.body.response_format, { type: 'json_object' });
});

test('cloud-proxy：文本、多模态、tools 与 tool_calls 映射', async () => {
  const harness = createHarness({
    fetchImpl: async () => jsonResponse(200, proxyOk({
      message: {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'call_abc', name: 'read_file', argumentsText: '{"path":"src/App.jsx"}' }],
      },
      finishReason: 'tool_calls',
      usage: null,
    })),
  });

  const result = await harness.transport.chat({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAABBBB' } },
        ],
      },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  });

  assert.deepEqual(result.toolCalls, [{ id: 'call_abc', name: 'read_file', arguments: '{"path":"src/App.jsx"}' }]);
  assert.equal(result.content, '');
  assert.equal(result.finishReason, 'tool_calls');
  assert.equal(result.usage, null);
  assert.equal(result.transport, 'cloud-proxy');
  assert.equal(result.requestId, 'req-1');
  assert.equal(result.provider, 'deepseek');

  const sent = harness.calls[0].body;
  assert.deepEqual(sent.messages[0].content, [
    { type: 'text', text: '看图' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAABBBB' } },
  ]);
});

test('多轮工具往返：assistant.tool_calls 与 tool.tool_call_id 原样带回，不重新生成 id', async () => {
  const harness = createHarness();
  await harness.transport.chat({
    messages: [
      { role: 'user', content: '读文件' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', name: 'read_file', content: 'file-content' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  });

  const sent = harness.calls[0].body;
  assert.equal(sent.messages[1].content, null);
  assert.deepEqual(sent.messages[1].tool_calls, [
    { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
  ]);
  assert.deepEqual(sent.messages[2], {
    role: 'tool',
    content: 'file-content',
    name: 'read_file',
    tool_call_id: 'call_1',
  });
});

test('工具往返约束：缺 id、content=null 且无 tool_calls、未知字段都被拒绝', async () => {
  const harness = createHarness();
  await assert.rejects(
    () => harness.transport.chat({
      messages: [{
        role: 'assistant',
        content: null,
        tool_calls: [{ type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      }],
    }),
    (error) => error.code === CLOUD_PROXY_ERROR_CODES.requestInvalid,
  );
  await assert.rejects(
    () => harness.transport.chat({ messages: [{ role: 'assistant', content: null }] }),
    (error) => error.code === CLOUD_PROXY_ERROR_CODES.requestInvalid,
  );
  await assert.rejects(
    () => harness.transport.chat({ messages: [{ role: 'user', content: 'x', foo: 'bar' }] }),
    (error) => error.code === CLOUD_PROXY_ERROR_CODES.requestInvalid,
  );
  await assert.rejects(
    () => harness.transport.chat({ messages: [{ role: 'tool', content: 'x' }] }),
    (error) => error.code === CLOUD_PROXY_ERROR_CODES.requestInvalid,
  );
  assert.equal(harness.calls.length, 0, '非法的请求不应发出任何网络请求');
});

test('usage / finishReason / truncated 正确映射', async () => {
  const harness = createHarness({
    fetchImpl: async () => jsonResponse(200, proxyOk({
      finishReason: 'length',
      truncated: true,
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    })),
  });
  const result = await harness.transport.chat(basePayload());
  assert.deepEqual(result.usage, { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
  assert.equal(result.finishReason, 'length');
  assert.equal(result.truncated, true);
});

test('云代理失败时本机 direct 的 spy 调用次数为 0（网络 / 401 / 403 / 429 / 5xx / 超时 / 非法响应）', async () => {
  const failures = [
    {
      name: '网络失败',
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
      code: CLOUD_PROXY_ERROR_CODES.unreachable,
    },
    {
      name: '401',
      fetchImpl: async () => jsonResponse(401, { code: 'AUTH_REQUIRED' }),
      code: CLOUD_PROXY_ERROR_CODES.sessionExpired,
    },
    {
      name: '403',
      fetchImpl: async () => jsonResponse(403, { code: 'FORBIDDEN' }),
      code: CLOUD_PROXY_ERROR_CODES.forbidden,
    },
    {
      name: '429 配额',
      fetchImpl: async () => jsonResponse(429, { code: 'MODEL_QUOTA_EXCEEDED' }),
      code: CLOUD_PROXY_ERROR_CODES.rateLimited,
    },
    {
      name: '上游 5xx',
      fetchImpl: async () => jsonResponse(502, { code: 'MODEL_PROXY_UPSTREAM_UNAVAILABLE' }),
      code: CLOUD_PROXY_ERROR_CODES.upstreamError,
    },
    {
      name: '超时',
      fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
      code: CLOUD_PROXY_ERROR_CODES.timeout,
      payload: { timeoutMs: 1000 },
    },
    {
      name: '非法代理响应',
      fetchImpl: async () => jsonResponse(200, { contractVersion: 'model-proxy.v0', message: { role: 'assistant', content: 'x' } }),
      code: CLOUD_PROXY_ERROR_CODES.responseInvalid,
    },
    {
      name: '响应不是 JSON',
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not-json' }),
      code: CLOUD_PROXY_ERROR_CODES.responseInvalid,
    },
  ];

  for (const failure of failures) {
    let directCalls = 0;
    const harness = createHarness({ fetchImpl: failure.fetchImpl });
    const selector = createModelTransportSelector({
      direct: async () => {
        directCalls += 1;
        return { model: 'local', content: '本机结果', toolCalls: [] };
      },
      cloud: harness.transport,
      getMode: () => 'cloud-proxy',
    });

    await assert.rejects(
      () => selector.chat({ ...basePayload(), ...(failure.payload || {}) }),
      (error) => error.code === failure.code,
      `${failure.name} 应抛出 ${failure.code}`,
    );
    assert.equal(directCalls, 0, `${failure.name}：本机 direct 不允许被调用`);
    assert.equal(harness.calls.length, 1, `${failure.name}：只允许一次云端请求，没有回退重试`);
  }
});

test('401 会让云会话失效并要求重新登录，而不是切到 direct', async () => {
  let directCalls = 0;
  const harness = createHarness({ fetchImpl: async () => jsonResponse(401, { code: 'AUTH_REQUIRED' }) });
  const selector = createModelTransportSelector({
    direct: async () => { directCalls += 1; return {}; },
    cloud: harness.transport,
    getMode: () => 'cloud-proxy',
  });
  await assert.rejects(
    () => selector.chat(basePayload()),
    (error) => error.code === CLOUD_PROXY_ERROR_CODES.sessionExpired && /重新登录/.test(error.message),
  );
  assert.equal(harness.invalidated, 1, '401 必须让会话失效');
  assert.equal(directCalls, 0);
});

test('没有云 Session / origin 不是 HTTPS：直接失败，不读本机 Key', async () => {
  const noSession = createHarness({ session: { ok: false, code: 'CLOUD_AUTH_REQUIRED' } });
  await assert.rejects(
    () => noSession.transport.chat(basePayload()),
    (error) => error.code === CLOUD_PROXY_ERROR_CODES.authRequired,
  );
  assert.equal(noSession.calls.length, 0);

  const badOrigin = createHarness({
    session: { ok: true, origin: 'http://cloud.example.com', authorization: `Bearer ${TOKEN}` },
  });
  await assert.rejects(
    () => badOrigin.transport.chat(basePayload()),
    (error) => error.code === CLOUD_PROXY_ERROR_CODES.originInvalid,
  );
  assert.equal(badOrigin.calls.length, 0);
});

test('日志只含脱敏字段：不含 Key、Token、Prompt 和 base64', async () => {
  const harness = createHarness();
  await harness.transport.chat({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '这段提示词不能进日志' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,SECRETBASE64' } },
        ],
      },
    ],
  });
  await assert.rejects(
    () => createHarness({ fetchImpl: async () => jsonResponse(429, { code: 'MODEL_QUOTA_EXCEEDED' }) })
      .transport.chat({ messages: [{ role: 'user', content: '这段提示词不能进日志' }] }),
    (error) => error.code === CLOUD_PROXY_ERROR_CODES.rateLimited,
  );

  const serialized = JSON.stringify(harness.logs);
  assert.equal(harness.logs.length > 0, true);
  for (const forbidden of [LOCAL_KEY, TOKEN, '这段提示词不能进日志', 'SECRETBASE64']) {
    assert.equal(serialized.includes(forbidden), false, `日志不应包含 ${forbidden}`);
  }
  assert.equal(harness.logs.every((entry) => entry.transport === 'cloud-proxy'), true);
});

test('settings:model:chat：cloud-proxy 时不调用 credentials.chat，并在结果里标明传输模式', async () => {
  let directCalls = 0;
  const harness = createHarness();
  const ipc = createModelIpc({
    credentials: {
      chat: async () => { directCalls += 1; return { model: 'local', content: '本机', toolCalls: [] }; },
      test: async () => ({ ok: true }),
    },
    settings: { loadConfig: async () => ({ config: { modelTransport: 'cloud-proxy', modelApiBaseUrl: 'https://api.deepseek.com' } }) },
    transport: createModelTransportSelector({
      direct: async () => { directCalls += 1; return { model: 'local', content: '本机', toolCalls: [] }; },
      cloud: harness.transport,
      getMode: async () => 'cloud-proxy',
    }),
    cloudStatus: () => ({ environment: ORIGIN, signedIn: true }),
  });

  const result = await ipc.handlers['settings:model:chat']({}, {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: '你好' }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.transport, 'cloud-proxy');
  assert.equal(result.data.content, '你好');
  assert.equal(result.data.requestId, 'req-1');
  assert.equal(directCalls, 0);

  const status = await ipc.handlers['settings:model-transport:get']({});
  assert.equal(status.ok, true);
  assert.equal(status.data.mode, 'cloud-proxy');
  assert.equal(status.data.cloud.signedIn, true);
  assert.equal(JSON.stringify(status).includes(TOKEN), false, '状态通道不得返回 Token');

  const testResult = await ipc.handlers['settings:model:test']({}, {});
  assert.equal(testResult.ok, false);
  assert.equal(testResult.code, 'MODEL_TRANSPORT_CLOUD_PROXY');
  assert.equal(directCalls, 0, '云端代理模式下不测试本机 Key');
});

test('settings:model:chat：local-direct 保持原行为', async () => {
  let credentialCalls = 0;
  let selectorDirectCalls = 0;
  let cloudCalls = 0;
  const ipc = createModelIpc({
    credentials: {
      chat: async () => { credentialCalls += 1; return { model: 'local', content: '不该走到这里', toolCalls: [] }; },
      test: async () => ({ ok: true }),
    },
    settings: { loadConfig: async () => ({ config: { modelTransport: 'local-direct' } }) },
    transport: createModelTransportSelector({
      direct: async (args) => {
        selectorDirectCalls += 1;
        assert.equal(args.baseUrl, 'https://api.deepseek.com');
        assert.equal(args.model, 'deepseek-flash');
        return { model: args.model, content: '本机', toolCalls: [], finishReason: 'stop' };
      },
      cloud: { chat: async () => { cloudCalls += 1; throw new Error('cloud 不应被调用'); } },
      getMode: async () => 'local-direct',
    }),
  });
  const result = await ipc.handlers['settings:model:chat']({}, {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: '你好' }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.transport, 'local-direct');
  assert.equal(result.data.content, '本机');
  assert.equal(selectorDirectCalls, 1);
  assert.equal(cloudCalls, 0);
  assert.equal(credentialCalls, 0, '接了选择层之后，本机出口由选择层的 direct 承担');
});

test('settings:model:chat：未接线选择层时保持旧的纯本机 direct 行为', async () => {
  let credentialCalls = 0;
  const ipc = createModelIpc({
    credentials: {
      chat: async (args) => {
        credentialCalls += 1;
        assert.equal(args.model, 'deepseek-flash');
        return { model: args.model, content: '旧行为', toolCalls: [], finishReason: 'stop' };
      },
      test: async () => ({ ok: true }),
    },
    settings: { loadConfig: async () => ({ config: {} }) },
  });
  const result = await ipc.handlers['settings:model:chat']({}, {
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: '你好' }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.content, '旧行为');
  assert.equal(result.data.transport, 'local-direct');
  assert.equal(credentialCalls, 1);
});

test('agent-runtime model-chat：cloud-proxy 时不读本机 Key，工具循环仍拿到 toolCalls', async () => {
  let directCalls = 0;
  const harness = createHarness({
    fetchImpl: async () => jsonResponse(200, proxyOk({
      message: {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'call_9', name: 'read_file', argumentsText: '{"path":"src/App.jsx"}' }],
      },
      finishReason: 'tool_calls',
      usage: null,
    })),
  });
  const modelChat = createModelChat({
    credentials: { chat: async () => { directCalls += 1; return { content: '本机' }; } },
    cloudTransport: harness.transport,
    getTransportMode: () => 'cloud-proxy',
  });

  const completion = await modelChat.chat({
    messages: [{ role: 'user', content: '读文件' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  });
  assert.equal(directCalls, 0);
  assert.deepEqual(completion.toolCalls, [{ id: 'call_9', name: 'read_file', arguments: '{"path":"src/App.jsx"}' }]);
  assert.equal(await modelChat.transportMode(), 'cloud-proxy');
  const sent = harness.calls[0].body;
  assert.equal('model' in sent, false);
  assert.equal('baseUrl' in sent, false);
});

test('agent-runtime model-chat：默认仍是本机 direct（未接线云代理时行为不变）', async () => {
  let directCalls = 0;
  const modelChat = createModelChat({
    credentials: {
      chat: async (args) => {
        directCalls += 1;
        assert.equal(args.model, 'deepseek-flash');
        return { model: 'deepseek-flash', content: '本机', toolCalls: [], finishReason: 'stop' };
      },
    },
  });
  const completion = await modelChat.chat({ model: 'deepseek-flash', messages: [{ role: 'user', content: '你好' }] });
  assert.equal(directCalls, 1);
  assert.equal(completion.content, '本机');
  assert.equal(modelChat.describe().transport, 'direct');
});
