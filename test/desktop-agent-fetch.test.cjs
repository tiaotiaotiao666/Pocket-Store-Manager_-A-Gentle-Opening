'use strict';

/**
 * F2：渲染层只拿「主进程代发结果」，不拿 token；桌面模式下 URL 以配置 base 为准。
 *
 * 这些断言对应正式验收里最容易回归的三条：
 * 1. 渲染层没有 preload 桥时不能假装有凭证（回落全局 fetch 且不拼 Authorization）；
 * 2. 有桥时请求体里不允许出现 Authorization；
 * 3. .env 里写死的绝对 VITE_AGENT_ENDPOINT 不能把请求带离配置 base。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

async function loadModule() {
  return import('../src/services/desktopAgentFetch.js');
}

test('F2-R-1 无 preload 桥：createDesktopAgentFetch 返回 null', async () => {
  const saved = global.window;
  global.window = undefined;
  try {
    const mod = await loadModule();
    assert.equal(mod.hasDesktopAgentBridge(), false);
    assert.equal(mod.createDesktopAgentFetch(), null);
  } finally {
    global.window = saved;
  }
});

test('F2-R-2 有桥：请求体不含 Authorization，响应按 fetch 形状返回', async () => {
  const saved = global.window;
  const seen = [];
  global.window = {
    smartStore: {
      isDesktop: true,
      agentHttp: async (payload) => {
        seen.push(payload);
        return { ok: true, status: 200, bodyText: JSON.stringify({ hello: 'ok' }) };
      },
    },
  };
  try {
    const mod = await loadModule();
    const desktopFetch = mod.createDesktopAgentFetch();
    assert.equal(typeof desktopFetch, 'function');
    const response = await desktopFetch('http://127.0.0.1:3000/api/v1/agent/run', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: 'Bearer MUST_NOT_LEAVE_RENDERER',
        'X-Agent-Contract': 'agent-run.v1',
        'X-Agent-Request-Id': 'req-9',
      },
      body: JSON.stringify({ utterance: '菜单' }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.ok, true);
    assert.deepEqual(await response.json(), { hello: 'ok' });
    assert.equal(seen.length, 1);
    assert.equal(JSON.stringify(seen[0]).includes('MUST_NOT_LEAVE_RENDERER'), false);
    assert.equal(seen[0].headers['X-Agent-Contract'], 'agent-run.v1');
    assert.equal(seen[0].headers['X-Agent-Request-Id'], 'req-9');
    assert.equal(seen[0].body.utterance, '菜单');
  } finally {
    global.window = saved;
  }
});

test('F2-R-3 桌面模式下绝对 endpoint 只贡献 path，base 决定主机与端口', async () => {
  const saved = global.window;
  global.window = { smartStore: { isDesktop: true, agentHttp: async () => ({ ok: true, status: 200, bodyText: '{}' }) } };
  try {
    const mod = await loadModule();
    const url = mod.resolveAgentRequestUrl(
      'http://127.0.0.1:3100/api/v1',
      'http://127.0.0.1:3000/api/v1/agent/turn',
    );
    assert.equal(url, 'http://127.0.0.1:3100/api/v1/agent/turn');
  } finally {
    global.window = saved;
  }
});

test('F2-R-4 桥失败 → AgentTurnError 带真实脱敏文案', async () => {
  const saved = global.window;
  global.window = {
    smartStore: {
      isDesktop: true,
      agentHttp: async () => ({
        ok: false,
        code: 'AGENT_HTTP_CREDENTIAL_UNAVAILABLE',
        message: '本地桌面会话失效，重新连接也失败了；请确认后端已启动后再试。',
      }),
    },
  };
  try {
    const mod = await loadModule();
    const desktopFetch = mod.createDesktopAgentFetch();
    await assert.rejects(
      () => desktopFetch('http://127.0.0.1:3000/api/v1/agent/run', { method: 'POST', body: '{}' }),
      (error) => {
        assert.equal(error.name, 'AgentTurnError');
        assert.equal(error.code, 'AGENT_HTTP_4XX');
        assert.equal(error.serverCode, 'AGENT_HTTP_CREDENTIAL_UNAVAILABLE');
        assert.match(error.message, /本地桌面会话失效/);
        return true;
      },
    );
  } finally {
    global.window = saved;
  }
});

test('F2-R-5 超时桥失败映射 AGENT_TIMEOUT', async () => {
  const saved = global.window;
  global.window = {
    smartStore: {
      isDesktop: true,
      agentHttp: async () => ({ ok: false, code: 'AGENT_HTTP_TIMEOUT', message: '本机模型服务响应超时，请重试。' }),
    },
  };
  try {
    const mod = await loadModule();
    const desktopFetch = mod.createDesktopAgentFetch();
    await assert.rejects(
      () => desktopFetch('http://127.0.0.1:3000/api/v1/agent/run', { method: 'POST', body: '{}' }),
      (error) => error.code === 'AGENT_TIMEOUT',
    );
  } finally {
    global.window = saved;
  }
});
