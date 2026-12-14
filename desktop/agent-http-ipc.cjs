'use strict';

/**
 * F2：本地桌面 Agent 请求的唯一受控出口（主进程）。
 *
 * 为什么需要它：
 * - 桌面短期会话 token 按 B2 的边界**只能存在于主进程**（不落盘、不进 IPC 返回体），
 *   因此渲染层不可能自己拼 `Authorization: Bearer`；
 * - 渲染层的 agent-run / agent-turn / template-candidates / template-revise / app-assistant
 *   过去直接 `fetch()`，在 `AGENT_REQUIRE_AUTH=true` 或云 profile 下必然 401；
 * - 服务端重启会清空进程内会话表，旧 token 立刻变成 `AUTH_INVALID`。
 *
 * 这个模块只做三件事：
 * 1. 把渲染层提交的「本机 agent 路径 + JSON 体」用既有 `desktop-session` 凭证代发；
 * 2. 只在 HTTP 401 且服务端明确给出鉴权错误码时，`invalidate()` → 重领 → **最多重放一次**；
 * 3. 返回原始状态码与 bodyText，错误码/文案由渲染层按既有合同展示。
 *
 * 安全边界（与 B2 / A2 一致）：
 * - 只接受回环地址（127.0.0.1 / localhost / [::1]）+ 白名单路径，不是通用 HTTP 代理；
 * - 不接收、不转发渲染层的 Authorization；凭证一律主进程重新领取；
 * - 日志只记 path/status/耗时/是否重放，不记 body、prompt、token、base64；
 * - 申请不到凭证时如实失败，绝不静默匿名调用；cloud-proxy 的「失败不回退本机 Key」不受影响。
 */

const { isTrustedSender } = require('./composer-ipc.cjs');

const CHANNEL = 'desktop:agent-http';
const MAX_BODY_BYTES = 24 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 75000;

const ALLOWED_PATHS = Object.freeze([
  '/api/v1/agent/run',
  '/api/v1/agent/turn',
  '/api/v1/agent/template-candidates',
  '/api/v1/agent/template-revise',
  '/api/v1/agent/app-assistant',
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** 只有这些 401 码才算「鉴权阶段被拒绝」，才允许重放一次。 */
const AUTH_RETRY_CODES = new Set([
  'AUTH_REQUIRED',
  'AUTH_INVALID',
  'AUTH_SESSION_EXPIRED',
  'AUTH_REMOTE_REQUIRED',
]);

const ERROR_CODES = Object.freeze({
  HOST_NOT_ALLOWED: 'AGENT_HTTP_HOST_NOT_ALLOWED',
  PATH_NOT_ALLOWED: 'AGENT_HTTP_PATH_NOT_ALLOWED',
  PAYLOAD_INVALID: 'AGENT_HTTP_PAYLOAD_INVALID',
  PAYLOAD_TOO_LARGE: 'AGENT_HTTP_PAYLOAD_TOO_LARGE',
  TIMEOUT: 'AGENT_HTTP_TIMEOUT',
  UNREACHABLE: 'AGENT_HTTP_UNREACHABLE',
  CREDENTIAL_UNAVAILABLE: 'AGENT_HTTP_CREDENTIAL_UNAVAILABLE',
  RESPONSE_TOO_LARGE: 'AGENT_HTTP_RESPONSE_TOO_LARGE',
});

const ERROR_MESSAGES = Object.freeze({
  HOST_NOT_ALLOWED: '当前是本地桌面模式，只连接本机后端（127.0.0.1 / localhost）。',
  PATH_NOT_ALLOWED: '这个接口不在桌面 Agent 的白名单里，已拒绝代发。',
  PAYLOAD_INVALID: '请求内容不符合约定，已拒绝代发。',
  PAYLOAD_TOO_LARGE: '请求体积超过上限，已拒绝代发。',
  TIMEOUT: '本机模型服务响应超时，请重试。',
  UNREACHABLE: '连不上本机模型服务，请确认后端已启动后重试。',
  CREDENTIAL_UNAVAILABLE: '拿不到本地桌面会话凭证，请确认后端已启动后重试。',
  RESPONSE_TOO_LARGE: '服务端响应超过上限，已中止本次请求。',
});

function failure(code, extra) {
  const shortKey = typeof code === 'string' ? code.replace(/^AGENT_HTTP_/, '') : '';
  return {
    ok: false,
    code,
    message: ERROR_MESSAGES[code] || ERROR_MESSAGES[shortKey] || '请求没有完成，请重试。',
    ...(extra || {}),
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedText(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function parseJsonBody(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch (error) {
    return null;
  }
}

function authCodeFromBody(text) {
  const parsed = parseJsonBody(text);
  return parsed && typeof parsed.code === 'string' ? parsed.code : null;
}

function normalizeTarget(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || ''));
  } catch (error) {
    return { ok: false, code: ERROR_CODES.PAYLOAD_INVALID };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: ERROR_CODES.HOST_NOT_ALLOWED };
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: false, code: ERROR_CODES.HOST_NOT_ALLOWED };
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  if (!ALLOWED_PATHS.includes(pathname)) {
    return { ok: false, code: ERROR_CODES.PATH_NOT_ALLOWED };
  }
  return { ok: true, url: url.origin + pathname, pathname, baseUrl: url.origin + '/api/v1' };
}

/**
 * @param {{
 *   credentials: {getAuthorization: Function, invalidate?: Function},
 *   fetchImpl?: Function,
 *   timeoutMs?: number,
 *   log?: (line: string) => void,
 * }} options
 */
function createAgentHttpIpc(options) {
  const opts = isPlainObject(options) ? options : {};
  const credentials = opts.credentials;
  if (!credentials || typeof credentials.getAuthorization !== 'function') {
    throw new Error('createAgentHttpIpc 需要桌面凭证提供者');
  }
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (...args) => fetch(...args);
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(1000, opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const log = typeof opts.log === 'function' ? opts.log : (line) => console.warn(line);

  async function perform(url, bodyText, agentHeaders, authorization, signal) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Accept: 'application/json',
          ...agentHeaders,
          ...(authorization ? { Authorization: authorization } : {}),
        },
        body: bodyText,
        signal,
      });
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
        return { transportError: ERROR_CODES.TIMEOUT };
      }
      return { transportError: ERROR_CODES.UNREACHABLE };
    }
    const status = Number(response && response.status) || 0;
    let bodyTextOut = '';
    try {
      bodyTextOut = typeof response.text === 'function' ? await response.text() : '';
    } catch (error) {
      bodyTextOut = '';
    }
    if (typeof bodyTextOut !== 'string' || bodyTextOut.length > MAX_RESPONSE_BYTES) {
      return { transportError: ERROR_CODES.RESPONSE_TOO_LARGE };
    }
    return { status, bodyText: bodyTextOut };
  }

  async function handle(_event, payload) {
    if (!isPlainObject(payload)) return failure(ERROR_CODES.PAYLOAD_INVALID);
    const target = normalizeTarget(payload.url);
    if (!target.ok) return failure(target.code);

    const bodyText = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body ?? {});
    if (typeof bodyText !== 'string') return failure(ERROR_CODES.PAYLOAD_INVALID);
    if (Buffer.byteLength(bodyText, 'utf8') > MAX_BODY_BYTES) return failure(ERROR_CODES.PAYLOAD_TOO_LARGE);

    // 只转发最小合同头；Authorization / Cookie 等一律由主进程决定。
    const agentHeaders = {};
    const contract = payload.headers && payload.headers['X-Agent-Contract'];
    if (typeof contract === 'string' && /^[a-z0-9.\-]{3,40}$/i.test(contract)) {
      agentHeaders['X-Agent-Contract'] = contract;
    }
    const requestId = payload.headers && payload.headers['X-Agent-Request-Id'];
    if (typeof requestId === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(requestId)) {
      agentHeaders['X-Agent-Request-Id'] = requestId;
    }

    const startedAt = Date.now();
    let credential = await credentials.getAuthorization(target.baseUrl);
    if (!credential || credential.ok !== true || typeof credential.authorization !== 'string') {
      const code = isPlainObject(credential) && typeof credential.code === 'string'
        ? credential.code
        : 'DESKTOP_SESSION_UNAVAILABLE';
      log('[agent-http] path=' + target.pathname + ' credential=unavailable code=' + code);
      return failure(ERROR_CODES.CREDENTIAL_UNAVAILABLE, {
        status: 401,
        credentialCode: code,
        bodyText: JSON.stringify({
          code: ERROR_CODES.CREDENTIAL_UNAVAILABLE,
          message: ERROR_MESSAGES.CREDENTIAL_UNAVAILABLE,
          credentialCode: code,
        }),
      });
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let result;
    let retried = false;
    try {
      result = await perform(target.url, bodyText, agentHeaders, credential.authorization, controller ? controller.signal : undefined);
      if (result.transportError) {
        log('[agent-http] path=' + target.pathname + ' transport=' + result.transportError + ' durationMs=' + (Date.now() - startedAt));
        return failure(result.transportError);
      }

      // 只在「鉴权阶段被拒绝」时重放一次：401 + 明确 AUTH 码。
      // 服务器在鉴权守卫处拒绝意味着请求没有进入模型/业务逻辑，不存在副作用。
      const code = result.status === 401 ? authCodeFromBody(result.bodyText) : null;
      if (result.status === 401 && code && AUTH_RETRY_CODES.has(code)) {
        retried = true;
        if (typeof credentials.invalidate === 'function') credentials.invalidate();
        const refreshed = await credentials.getAuthorization(target.baseUrl);
        if (!refreshed || refreshed.ok !== true || typeof refreshed.authorization !== 'string') {
          const refreshCode = isPlainObject(refreshed) && typeof refreshed.code === 'string'
            ? refreshed.code
            : 'DESKTOP_SESSION_UNAVAILABLE';
          log('[agent-http] path=' + target.pathname + ' status=401 reissue=failed code=' + refreshCode);
          return failure(ERROR_CODES.CREDENTIAL_UNAVAILABLE, {
            status: 401,
            credentialCode: refreshCode,
            bodyText: JSON.stringify({
              code: ERROR_CODES.CREDENTIAL_UNAVAILABLE,
              message: ERROR_MESSAGES.CREDENTIAL_UNAVAILABLE,
              credentialCode: refreshCode,
            }),
          });
        }
        result = await perform(target.url, bodyText, agentHeaders, refreshed.authorization, controller ? controller.signal : undefined);
        if (result.transportError) {
          log('[agent-http] path=' + target.pathname + ' replayTransport=' + result.transportError);
          return failure(result.transportError);
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
    }

    const durationMs = Date.now() - startedAt;
    if (result.status >= 300 || retried) {
      log('[agent-http] path=' + target.pathname + ' status=' + result.status + ' retried=' + retried + ' durationMs=' + durationMs);
    }
    return {
      ok: true,
      status: result.status,
      bodyText: result.bodyText,
      contentType: 'application/json',
      retried,
      authStageRetry: retried,
      durationMs,
    };
  }

  function register(ipcMain) {
    ipcMain.handle(CHANNEL, async (event, payload) => {
      if (!isTrustedSender(event)) {
        return { ok: false, code: 'UNTRUSTED_SENDER', message: '请求来源不受信任' };
      }
      return handle(event, payload);
    });
  }

  return { handle, register };
}

module.exports = {
  CHANNEL,
  ALLOWED_PATHS,
  AUTH_RETRY_CODES,
  ERROR_CODES,
  ERROR_MESSAGES,
  createAgentHttpIpc,
};
