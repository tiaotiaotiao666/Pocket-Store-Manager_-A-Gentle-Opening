/**
 * F2：渲染层的「桌面 Agent 请求」适配器。
 *
 * 唯一的授权来源是主进程（`window.smartStore.agentHttp` → `agent:http`）：
 * - 渲染层不保存、不拼接、不缓存任何 Bearer Token；
 * - 主进程负责在回环地址上代发白名单路径，并在 401 鉴权拒绝时重领 + 最多重放一次；
 * - 这里只把 IPC 回执包装成 `fetch()` 兼容的 Response 形状，让既有 transport 全部复用，
 *   不必为每个服务各写一套鉴权逻辑。
 *
 * 浏览器预览（没有 preload 桥）继续回落到全局 fetch：浏览器本来就没有主进程凭证，
 * 且不会把「拿不到凭证」伪装成成功。
 */

import { buildAgentRequestUrl } from './agentTurn/agentServiceConfig.js';
import { createAgentTurnError } from './agentTurn/agentTurnError.js';

const BRIDGE_FAILURE_MESSAGES = Object.freeze({
  AGENT_HTTP_TIMEOUT: '本机模型服务响应超时，请重试。',
  AGENT_HTTP_UNREACHABLE: '连不上本机模型服务，请确认后端已启动后重试。',
  AGENT_HTTP_CREDENTIAL_UNAVAILABLE: '本地桌面会话失效，重新连接也失败了；请确认后端已启动后再试。',
  AGENT_HTTP_HOST_NOT_ALLOWED: '当前是本地桌面模式，只连接本机后端（127.0.0.1 / localhost）。',
  AGENT_HTTP_PATH_NOT_ALLOWED: '这个接口不在桌面 Agent 的白名单里，已拒绝发送。',
  AGENT_HTTP_PAYLOAD_INVALID: '请求内容不符合约定，已拒绝发送。',
  AGENT_HTTP_PAYLOAD_TOO_LARGE: '请求体积超过上限，已拒绝发送。',
  AGENT_HTTP_RESPONSE_TOO_LARGE: '服务端响应超过上限，已中止本次请求。',
  UNTRUSTED_SENDER: '请求来源不受信任，已拒绝发送。',
});

function readBridge() {
  if (typeof window === 'undefined') return null;
  const api = window.smartStore;
  if (!api || api.isDesktop !== true || typeof api.agentHttp !== 'function') return null;
  return (payload) => api.agentHttp(payload);
}

export function hasDesktopAgentBridge() {
  return readBridge() !== null;
}

function failureToError(code, message) {
  const safeCode = typeof code === 'string' && code ? code : 'AGENT_HTTP_UNREACHABLE';
  const text = typeof message === 'string' && message.trim()
    ? message
    : (BRIDGE_FAILURE_MESSAGES[safeCode] || '请求没有完成，请重试。');
  if (safeCode === 'AGENT_HTTP_TIMEOUT') {
    return createAgentTurnError('AGENT_TIMEOUT', { message: text, serverCode: safeCode });
  }
  if (safeCode === 'AGENT_HTTP_UNREACHABLE') {
    return createAgentTurnError('AGENT_NETWORK', { message: text, serverCode: safeCode });
  }
  return createAgentTurnError('AGENT_HTTP_4XX', {
    message: text,
    httpStatus: 401,
    serverCode: safeCode,
  });
}

function createResponseLike(result) {
  const status = Number(result && result.status) || 0;
  const bodyText = typeof (result && result.bodyText) === 'string' ? result.bodyText : '';
  const contentType = typeof (result && result.contentType) === 'string'
    ? result.contentType
    : 'application/json';
  let cached = null;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: {
      get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null),
    },
    async text() {
      return bodyText;
    },
    async json() {
      if (cached) return cached;
      cached = JSON.parse(bodyText);
      return cached;
    },
    clone() {
      return createResponseLike(result);
    },
  };
}

function delayRejection(signal) {
  if (!signal || typeof signal.addEventListener !== 'function') return null;
  return new Promise((_resolve, reject) => {
    const abort = () => {
      const error = new Error('请求已取消。');
      error.name = 'AbortError';
      reject(error);
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

/**
 * 构造一个只在桌面桥存在时可用的 fetch 实现。
 * @param {{bridge?: Function, toPayload?: Function}} [options]
 * @returns {Function|null}
 */
export function createDesktopAgentFetch(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolveBridge = typeof opts.bridge === 'function' ? opts.bridge : readBridge;
  const bridge = resolveBridge();
  if (typeof bridge !== 'function') return null;

  return async function desktopAgentFetch(url, init = {}) {
    const method = String((init && init.method) || 'GET').toUpperCase();
    if (method !== 'POST') {
      throw createAgentTurnError('AGENT_HTTP_4XX', {
        message: '桌面 Agent 通道只允许 POST。',
        serverCode: 'AGENT_HTTP_METHOD_NOT_ALLOWED',
      });
    }
    const rawBody = init && init.body;
    let body = rawBody;
    if (typeof rawBody === 'string') {
      try {
        body = JSON.parse(rawBody);
      } catch (error) {
        throw createAgentTurnError('AGENT_HTTP_4XX', {
          message: '请求体不是合法 JSON。',
          serverCode: 'AGENT_HTTP_PAYLOAD_INVALID',
        });
      }
    }
    const headers = {};
    const incoming = (init && init.headers) || {};
    if (incoming && typeof incoming === 'object') {
      for (const key of ['X-Agent-Contract', 'X-Agent-Request-Id']) {
        if (typeof incoming[key] === 'string') headers[key] = incoming[key];
      }
    }

    const payload = typeof opts.toPayload === 'function'
      ? opts.toPayload({ url: String(url), body, headers, init })
      : { url: String(url), body, headers };

    const race = delayRejection(init && init.signal);
    let result;
    try {
      result = race
        ? await Promise.race([bridge(payload), race])
        : await bridge(payload);
    } catch (error) {
      if (error && error.name === 'AgentTurnError') throw error;
      if (error && error.name === 'AbortError') throw error;
      throw createAgentTurnError('AGENT_NETWORK', {
        message: BRIDGE_FAILURE_MESSAGES.AGENT_HTTP_UNREACHABLE,
      });
    }

    if (!result || result.ok !== true) {
      throw failureToError(result && result.code, result && result.message);
    }
    return createResponseLike(result);
  };
}

/**
 * 服务层统一入口：显式注入优先（测试），其次桌面桥，最后全局 fetch。
 * @param {Function} [fetchImpl]
 */
export function resolveAgentFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl;
  const desktop = createDesktopAgentFetch();
  if (desktop) return desktop;
  if (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis);
  }
  return null;
}

/**
 * 桌面模式下把「绝对 VITE_AGENT_ENDPOINT」还原成「配置 base + 端点路径」。
 *
 * 这样正式修复不依赖 .env 里那个写死的 3000 地址：base 由设置/配置决定，
 * 端点只贡献 path；主进程仍会再校验一次回环与路径白名单。
 */
export function resolveAgentRequestUrl(baseUrl, endpoint) {
  const resolved = buildAgentRequestUrl(baseUrl, endpoint);
  if (!hasDesktopAgentBridge()) return resolved;
  const base = typeof baseUrl === 'string' && /^https?:\/\//i.test(baseUrl.trim())
    ? baseUrl.trim().replace(/\/+$/, '')
    : '';
  if (!base) return resolved;
  try {
    const parsed = new URL(resolved);
    const origin = new URL(base).origin;
    return origin + parsed.pathname + parsed.search;
  } catch (error) {
    return resolved;
  }
}
