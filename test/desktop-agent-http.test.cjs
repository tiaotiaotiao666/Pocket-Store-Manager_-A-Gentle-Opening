'use strict';

/**
 * F2 / BUG-2、BUG-3：本地桌面 Agent 请求的唯一受控出口。
 *
 * 钉住六件事：
 * 1. 每次代发都带主进程领取的 Authorization，且回执里绝不出现 token；
 * 2. 401 + AUTH_REQUIRED/AUTH_INVALID → invalidate → 重领 → **只重放一次**；
 * 3. 第二次仍 401 → 不再重放，如实返回 401 给上层（由 UI 展示真实脱敏错误）；
 * 4. 重领失败 → 明确 AGENT_HTTP_CREDENTIAL_UNAVAILABLE，不静默匿名重试；
 * 5. 5xx / 403 / 非鉴权 401 不触发重放（防重复副作用）；
 * 6. 只接受回环 + 白名单路径，日志不含 token / prompt / base64。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentHttpIpc, AUTH_RETRY_CODES, ERROR_CODES } = require('../desktop/agent-http-ipc.cjs');

const RUN_PATH = '/api/v1/agent/run';
const URL_RUN = 'http://127.0.0.1:3000/api/v1/agent/run';

function payload(overrides = {}) {
  return {
    url: URL_RUN,
    body: {
      contractVersion: 'agent-run.v1',
      utterance: 'SECRET_PROMPT_不要出现在日志里',
      draft: { storeName: null, dishes: [] },
    },
    headers: { 'X-Agent-Contract': 'agent-run.v1', 'X-Agent-Request-Id': 'req-1' },
    ...overrides,
  };
}

function fakeCredentials(sequence) {
  const state = { calls: 0, invalidated: 0 };
  return {
    state,
    async getAuthorization() {
      const index = Math.min(state.calls, sequence.length - 1);
      const item = sequence[index];
      state.calls += 1;
      return typeof item === 'string'
        ? { ok: true, authorization: `Bearer ${item}` }
        : item;
    },
    invalidate() {
      state.invalidated += 1;
    },
  };
}

function jsonResponse(body, status = 200) {
  return {
    status,
    text: async () => JSON.stringify(body),
  };
}

test('F2-HTTP-1 代发带 Authorization，回执不泄露 token', async () => {
  const calls = [];
  const credentials = fakeCredentials(['tok_live_1']);
  const logs = [];
  const ipc = createAgentHttpIpc({
    credentials,
    log: (line) => logs.push(line),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ ok: true });
    },
  });

  const result = await ipc.handle({}, payload());
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok_live_1');
  assert.equal(calls[0].init.headers['X-Agent-Contract'], 'agent-run.v1');
  assert.equal(JSON.stringify(result).includes('tok_live_1'), false, '回执里不能出现 token');
  assert.equal(logs.join('\n').includes('SECRET_PROMPT'), false, '日志里不能出现 prompt');
});

test('F2-HTTP-2 401 AUTH_REQUIRED → invalidate + 重领 → 只重放一次', async () => {
  const calls = [];
  const credentials = fakeCredentials(['tok_stale', 'tok_fresh']);
  const ipc = createAgentHttpIpc({
    credentials,
    log: () => {},
    fetchImpl: async (url, init) => {
      calls.push(init.headers.Authorization);
      if (calls.length === 1) return jsonResponse({ code: 'AUTH_REQUIRED', message: '请先登录' }, 401);
      return jsonResponse({ contractVersion: 'agent-run.v1', status: 'reviewing' });
    },
  });

  const result = await ipc.handle({}, payload());
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.authStageRetry, true);
  assert.equal(credentials.state.invalidated, 1);
  assert.deepEqual(calls, ['Bearer tok_stale', 'Bearer tok_fresh']);
});

test('F2-HTTP-3 服务端重启后的 AUTH_INVALID 同样自动恢复', async () => {
  const seen = [];
  const credentials = fakeCredentials(['tok_before_restart', 'tok_after_restart']);
  const ipc = createAgentHttpIpc({
    credentials,
    log: () => {},
    fetchImpl: async (url, init) => {
      seen.push(init.headers.Authorization);
      if (seen.length === 1) return jsonResponse({ code: 'AUTH_INVALID', message: '登录状态已失效' }, 401);
      return jsonResponse({ ok: true });
    },
  });

  const result = await ipc.handle({}, payload());
  assert.equal(result.status, 200);
  assert.equal(result.authStageRetry, true);
  assert.equal(seen.length, 2);
});

test('F2-HTTP-4 第二次仍 401 → 不再重放（最多一次）', async () => {
  let calls = 0;
  const credentials = fakeCredentials(['tok_a', 'tok_b', 'tok_c']);
  const ipc = createAgentHttpIpc({
    credentials,
    log: () => {},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ code: 'AUTH_INVALID', message: '登录状态已失效' }, 401);
    },
  });

  const result = await ipc.handle({}, payload());
  assert.equal(result.ok, true);
  assert.equal(result.status, 401);
  assert.equal(calls, 2, '必须恰好两次：原始 + 一次重放');
  assert.equal(credentials.state.invalidated, 1);
});

test('F2-HTTP-5 重领失败 → 明确报错，不匿名继续', async () => {
  let calls = 0;
  const credentials = {
    state: { invalidated: 0 },
    async getAuthorization() {
      return { ok: false, code: 'DESKTOP_SESSION_HTTP_401' };
    },
    invalidate() { this.state.invalidated += 1; },
  };
  const ipc = createAgentHttpIpc({
    credentials,
    log: () => {},
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ code: 'AUTH_REQUIRED' }, 401);
    },
  });

  const result = await ipc.handle({}, payload());
  assert.equal(calls, 0, '拿不到凭证时不能发出匿名请求');
  assert.equal(result.ok, false);
  assert.equal(result.code, ERROR_CODES.CREDENTIAL_UNAVAILABLE);
  assert.match(result.message, /桌面会话/);
  assert.equal(JSON.parse(result.bodyText).credentialCode, 'DESKTOP_SESSION_HTTP_401');
});

test('F2-HTTP-6 非鉴权失败不重放：500 / 403 / 无 code 的 401', async () => {
  for (const scenario of [
    { status: 500, body: { code: 'INTERNAL' } },
    { status: 403, body: { code: 'FORBIDDEN' } },
    { status: 401, body: { message: '未分类的 401' } },
    { status: 401, body: { code: 'OTHER_CODE' } },
  ]) {
    let calls = 0;
    let invalidated = 0;
    const credentials = {
      async getAuthorization() { return { ok: true, authorization: 'Bearer tok' }; },
      invalidate() { invalidated += 1; },
    };
    const ipc = createAgentHttpIpc({
      credentials,
      log: () => {},
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse(scenario.body, scenario.status);
      },
    });
    const result = await ipc.handle({}, payload());
    assert.equal(result.status, scenario.status);
    assert.equal(calls, 1, `status=${scenario.status} 不应重放`);
    assert.equal(invalidated, 0);
    assert.equal(result.authStageRetry, false);
  }
});

test('F2-HTTP-7 仅回环 + 白名单路径', async () => {
  const credentials = fakeCredentials(['tok']);
  let called = 0;
  const ipc = createAgentHttpIpc({
    credentials,
    log: () => {},
    fetchImpl: async () => {
      called += 1;
      return jsonResponse({ ok: true });
    },
  });

  const external = await ipc.handle({}, payload({ url: 'http://10.0.0.8:3000/api/v1/agent/run' }));
  assert.equal(external.code, ERROR_CODES.HOST_NOT_ALLOWED);
  const notAllowed = await ipc.handle({}, payload({ url: 'http://127.0.0.1:3000/api/v1/admin/users' }));
  assert.equal(notAllowed.code, ERROR_CODES.PATH_NOT_ALLOWED);
  const badScheme = await ipc.handle({}, payload({ url: 'file:///c:/secret.json' }));
  assert.equal(badScheme.code, ERROR_CODES.HOST_NOT_ALLOWED);
  assert.equal(called, 0, '未通过校验的请求不能出网');
});

test('F2-HTTP-8 日志不含 token / 请求体', async () => {
  const logs = [];
  const credentials = fakeCredentials(['tok_secret_value']);
  const ipc = createAgentHttpIpc({
    credentials,
    log: (line) => logs.push(line),
    fetchImpl: async () => jsonResponse({ code: 'AUTH_REQUIRED' }, 401),
  });

  await ipc.handle({}, payload({
    body: { utterance: 'SECRET_PROMPT', image: 'data:image/png;base64,AAAA' },
  }));
  const joined = logs.join('\n');
  assert.equal(joined.includes('tok_secret_value'), false);
  assert.equal(joined.includes('SECRET_PROMPT'), false);
  assert.equal(joined.includes('base64'), false);
  assert.match(joined, /path=\/api\/v1\/agent\/run/);
});

test('F2-HTTP-9 鉴权重放码集合必须收敛', async () => {
  assert.deepEqual(
    Array.from(AUTH_RETRY_CODES).sort(),
    ['AUTH_INVALID', 'AUTH_REQUIRED', 'AUTH_REMOTE_REQUIRED', 'AUTH_SESSION_EXPIRED'].sort(),
  );
});
