'use strict';

/**
 * 云端模型代理传输（Electron 主进程，C5-A2）。
 *
 * 边界（与 A1 冻结的 model-proxy.v1 合同一致）：
 * - 只替换**模型传输**：一次 `POST /api/v1/model-proxy/chat` = 一次 ChatCompletion。
 *   本地文件工具、读项目、应用候选、diff、编译/校验、截图与候选验证全部留在桌面端。
 * - 只发送白名单字段：messages / tools / tool_choice / response_format / max_tokens / temperature。
 *   **绝不**发送 model / baseUrl / apiKey / provider / url / headers，也不读取本机 safeStorage Key。
 * - 只使用项目自己的 Bearer Session（复用云导出的登录与会话配置），不依赖 CloudIDE Cookie。
 * - 失败就是失败：网络失败、401/403、429、上游 5xx、超时、非法响应一律返回真实脱敏错误，
 *   **本模块没有任何回退到本机 direct 的代码路径**。
 */

const ALLOWED_TOP_LEVEL_FIELDS = Object.freeze([
  'messages',
  'tools',
  'tool_choice',
  'response_format',
  'max_tokens',
  'temperature',
]);

const ALLOWED_MESSAGE_FIELDS = Object.freeze(['role', 'content', 'name', 'tool_calls', 'tool_call_id']);

const ALLOWED_ROLES = Object.freeze(['system', 'user', 'assistant', 'tool']);

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 120000;
const MIN_TIMEOUT_MS = 1000;
/** 与服务端 MODEL_PROXY_MAX_BODY_BYTES 默认值一致；服务端仍是权威。 */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGES = 64;
const MAX_TOOLS = 32;

const CONTRACT_VERSION = 'model-proxy.v1';

const ERROR_CODES = Object.freeze({
  originInvalid: 'CLOUD_PROXY_ORIGIN_INVALID',
  authRequired: 'CLOUD_PROXY_AUTH_REQUIRED',
  sessionExpired: 'CLOUD_PROXY_SESSION_EXPIRED',
  forbidden: 'CLOUD_PROXY_FORBIDDEN',
  rateLimited: 'CLOUD_PROXY_RATE_LIMITED',
  upstreamError: 'CLOUD_PROXY_UPSTREAM_ERROR',
  requestRejected: 'CLOUD_PROXY_REQUEST_REJECTED',
  payloadTooLarge: 'CLOUD_PROXY_PAYLOAD_TOO_LARGE',
  unreachable: 'CLOUD_PROXY_UNREACHABLE',
  timeout: 'CLOUD_PROXY_TIMEOUT',
  aborted: 'CLOUD_PROXY_ABORTED',
  responseInvalid: 'CLOUD_PROXY_RESPONSE_INVALID',
  requestInvalid: 'CLOUD_PROXY_REQUEST_INVALID',
});

class ModelCloudTransportError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ModelCloudTransportError';
    this.code = code;
    this.details = details || null;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function messageForCode(code) {
  switch (code) {
    case ERROR_CODES.originInvalid:
      return '云端代理地址无效：必须配置有效的 HTTPS API origin。';
    case ERROR_CODES.authRequired:
      return '云端代理需要先登录云端会话。';
    case ERROR_CODES.sessionExpired:
      return '云端会话已失效，请重新登录后再试。';
    case ERROR_CODES.forbidden:
      return '云端拒绝了这次模型调用（403）。';
    case ERROR_CODES.rateLimited:
      return '云端模型配额或频率受限，请稍后再试。';
    case ERROR_CODES.upstreamError:
      return '云端模型服务暂时不可用，请稍后再试。';
    case ERROR_CODES.requestRejected:
      return '云端代理没有接受这次请求。';
    case ERROR_CODES.payloadTooLarge:
      return '这次请求内容超过云端代理上限。';
    case ERROR_CODES.unreachable:
      return '连不上云端代理，请检查网络后重试。';
    case ERROR_CODES.timeout:
      return '云端代理响应超时，请稍后重试。';
    case ERROR_CODES.aborted:
      return '云端代理请求已取消。';
    case ERROR_CODES.responseInvalid:
      return '云端代理返回内容无法识别。';
    case ERROR_CODES.requestInvalid:
      return '这次请求不满足云端代理的字段约束。';
    default:
      return '云端代理调用失败。';
  }
}

function fail(code, details) {
  return new ModelCloudTransportError(code, messageForCode(code), details);
}

function normalizeTimeout(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, value));
}

function isAbortSignalLike(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function';
}

function resolveSignal(callOptions, payload) {
  if (isPlainObject(callOptions) && isAbortSignalLike(callOptions.signal)) return callOptions.signal;
  if (isPlainObject(payload) && isAbortSignalLike(payload.signal)) return payload.signal;
  return null;
}

/** content 片段：只保留 text 与内联 data URL 图片，不透传未知结构。 */
function normalizeContentParts(parts, role) {
  if (role !== 'user' && role !== 'system') {
    throw fail(ERROR_CODES.requestInvalid, { reason: 'only user/system messages may carry content parts' });
  }
  const out = [];
  for (const part of parts) {
    if (!isPlainObject(part)) throw fail(ERROR_CODES.requestInvalid, { reason: 'content part must be object' });
    if (part.type === 'text') {
      if (typeof part.text !== 'string' || !part.text) {
        throw fail(ERROR_CODES.requestInvalid, { reason: 'text part must be non-empty string' });
      }
      out.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'image_url') {
      const url = isPlainObject(part.image_url) ? part.image_url.url : undefined;
      if (typeof url !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) {
        throw fail(ERROR_CODES.requestInvalid, { reason: 'image must be inline data URL' });
      }
      out.push({ type: 'image_url', image_url: { url } });
      continue;
    }
    throw fail(ERROR_CODES.requestInvalid, { reason: 'unsupported content part type' });
  }
  return out;
}

/**
 * 消息归一：白名单字段原样保留（tool_calls 的 id / name / arguments 与 tool 的 tool_call_id
 * 都**原样**带回，绝不重新生成），白名单外字段直接报错而不是静默丢弃。
 */
function normalizeMessage(message, index) {
  if (!isPlainObject(message)) throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}] must be object` });
  for (const key of Object.keys(message)) {
    if (!ALLOWED_MESSAGE_FIELDS.includes(key)) {
      throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}] has unsupported field ${key}` });
    }
  }
  const role = message.role;
  if (!ALLOWED_ROLES.includes(role)) {
    throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}].role not allowed` });
  }

  const toolCalls = message.tool_calls === undefined ? null : normalizeToolCalls(message.tool_calls, index);
  const toolCallId = message.tool_call_id === undefined ? null : message.tool_call_id;
  if (toolCallId !== null && typeof toolCallId !== 'string') {
    throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}].tool_call_id must be string` });
  }
  if (role === 'tool' && toolCallId === null) {
    throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}] tool message requires tool_call_id` });
  }
  if (role !== 'tool' && toolCallId !== null) {
    throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}] only tool messages may carry tool_call_id` });
  }
  if (role !== 'assistant' && toolCalls !== null) {
    throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}] only assistant messages may carry tool_calls` });
  }

  const rawContent = message.content;
  let content;
  if (rawContent === null || rawContent === undefined) {
    // content=null 只允许在带 tool_calls 的 assistant 消息上出现。
    if (toolCalls === null) {
      throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}] content null requires tool_calls` });
    }
    content = null;
  } else if (typeof rawContent === 'string') {
    content = rawContent;
  } else if (Array.isArray(rawContent) && rawContent.length > 0) {
    content = normalizeContentParts(rawContent, role);
  } else {
    throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}].content must be string or parts` });
  }

  const normalized = { role, content };
  if (typeof message.name === 'string') normalized.name = message.name;
  if (toolCalls !== null) normalized.tool_calls = toolCalls;
  if (toolCallId !== null) normalized.tool_call_id = toolCallId;
  return normalized;
}

/** assistant.tool_calls：id / type / function.name / function.arguments 原样保留。 */
function normalizeToolCalls(value, index) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TOOLS) {
    throw fail(ERROR_CODES.requestInvalid, { reason: `messages[${index}].tool_calls must be 1-${MAX_TOOLS} calls` });
  }
  return value.map((call, callIndex) => {
    if (!isPlainObject(call)) {
      throw fail(ERROR_CODES.requestInvalid, { reason: `tool_calls[${callIndex}] must be object` });
    }
    const id = call.id;
    if (typeof id !== 'string' || !id) {
      // 不重新生成 id：缺失就报错，避免 tool 与调用对不上。
      throw fail(ERROR_CODES.requestInvalid, { reason: `tool_calls[${callIndex}].id missing` });
    }
    if (call.type !== undefined && call.type !== 'function') {
      throw fail(ERROR_CODES.requestInvalid, { reason: `tool_calls[${callIndex}].type must be function` });
    }
    const fn = call.function;
    if (!isPlainObject(fn) || typeof fn.name !== 'string' || !fn.name) {
      throw fail(ERROR_CODES.requestInvalid, { reason: `tool_calls[${callIndex}].function.name missing` });
    }
    let args = fn.arguments;
    if (typeof args !== 'string') {
      if (args === undefined || args === null) args = '{}';
      else if (isPlainObject(args)) args = JSON.stringify(args);
      else throw fail(ERROR_CODES.requestInvalid, { reason: `tool_calls[${callIndex}].function.arguments invalid` });
    }
    return { id, type: 'function', function: { name: fn.name, arguments: args } };
  });
}

function normalizeTools(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TOOLS) {
    throw fail(ERROR_CODES.requestInvalid, { reason: `tools must be 1-${MAX_TOOLS} entries` });
  }
  return value.map((tool, index) => {
    if (!isPlainObject(tool) || tool.type !== 'function' || !isPlainObject(tool.function)) {
      throw fail(ERROR_CODES.requestInvalid, { reason: `tools[${index}] must be a function tool` });
    }
    const name = tool.function.name;
    if (typeof name !== 'string' || !name) {
      throw fail(ERROR_CODES.requestInvalid, { reason: `tools[${index}].function.name missing` });
    }
    const normalized = { type: 'function', function: { name } };
    if (typeof tool.function.description === 'string') {
      normalized.function.description = tool.function.description.slice(0, 1024);
    }
    if (tool.function.parameters !== undefined) {
      if (!isPlainObject(tool.function.parameters)) {
        throw fail(ERROR_CODES.requestInvalid, { reason: `tools[${index}].function.parameters must be object` });
      }
      normalized.function.parameters = tool.function.parameters;
    }
    return normalized;
  });
}

/** 只构造白名单请求体；服务端控制项（model/baseUrl/apiKey/provider/url/headers）永不出现。 */
function buildRequestBody(payload) {
  const source = isPlainObject(payload) ? payload : {};
  const rawMessages = source.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > MAX_MESSAGES) {
    throw fail(ERROR_CODES.requestInvalid, { reason: `messages must be 1-${MAX_MESSAGES}` });
  }
  const body = { messages: rawMessages.map(normalizeMessage) };

  if (source.tools !== undefined) body.tools = normalizeTools(source.tools);
  // 渲染进程/运行时用的是 camelCase（maxTokens / responseFormat），线上合同是 snake_case。
  const rawToolChoice = source.tool_choice === undefined ? source.toolChoice : source.tool_choice;
  if (rawToolChoice !== undefined) {
    const choice = rawToolChoice;
    if (choice === 'auto' || choice === 'none' || choice === 'required') body.tool_choice = choice;
    else if (isPlainObject(choice) && choice.type === 'function'
      && isPlainObject(choice.function) && typeof choice.function.name === 'string') {
      body.tool_choice = { type: 'function', function: { name: choice.function.name } };
    } else {
      throw fail(ERROR_CODES.requestInvalid, { reason: 'tool_choice invalid' });
    }
  }
  const rawResponseFormat = source.response_format === undefined ? source.responseFormat : source.response_format;
  if (rawResponseFormat !== undefined) {
    const type = isPlainObject(rawResponseFormat) ? rawResponseFormat.type : undefined;
    if (type !== 'json_object' && type !== 'text') {
      throw fail(ERROR_CODES.requestInvalid, { reason: 'response_format invalid' });
    }
    body.response_format = { type };
  }
  const rawMaxTokens = source.max_tokens === undefined ? source.maxTokens : source.max_tokens;
  if (rawMaxTokens !== undefined && rawMaxTokens !== null) {
    const maxTokens = Number(rawMaxTokens);
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32000) {
      throw fail(ERROR_CODES.requestInvalid, { reason: 'max_tokens invalid' });
    }
    body.max_tokens = maxTokens;
  }
  if (source.temperature !== undefined && source.temperature !== null) {
    const temperature = Number(source.temperature);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      throw fail(ERROR_CODES.requestInvalid, { reason: 'temperature invalid' });
    }
    body.temperature = temperature;
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_TOP_LEVEL_FIELDS.includes(key)) {
      throw fail(ERROR_CODES.requestInvalid, { reason: `unsupported top-level field ${key}` });
    }
  }
  return body;
}

function readServerCode(payload) {
  if (isPlainObject(payload) && typeof payload.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(payload.code)) {
    return payload.code;
  }
  return null;
}

/** 响应映射：把 model-proxy.v1 归一成与本机 direct 对等的形状。 */
function mapResponse(payload) {
  if (!isPlainObject(payload) || payload.contractVersion !== CONTRACT_VERSION) {
    throw fail(ERROR_CODES.responseInvalid, { reason: 'contractVersion mismatch' });
  }
  const message = payload.message;
  if (!isPlainObject(message) || message.role !== 'assistant') {
    throw fail(ERROR_CODES.responseInvalid, { reason: 'message.role invalid' });
  }
  const content = typeof message.content === 'string' ? message.content : '';
  if (message.content !== null && typeof message.content !== 'string') {
    throw fail(ERROR_CODES.responseInvalid, { reason: 'message.content invalid' });
  }
  const rawToolCalls = message.toolCalls;
  if (rawToolCalls !== undefined && !Array.isArray(rawToolCalls)) {
    throw fail(ERROR_CODES.responseInvalid, { reason: 'message.toolCalls invalid' });
  }
  const toolCalls = (rawToolCalls || []).map((call, index) => {
    if (!isPlainObject(call) || typeof call.id !== 'string' || !call.id
      || typeof call.name !== 'string' || !call.name
      || typeof call.argumentsText !== 'string') {
      throw fail(ERROR_CODES.responseInvalid, { reason: `toolCalls[${index}] invalid` });
    }
    // id 原样保留：绝不重新生成 tool_call_id。
    return { id: call.id, name: call.name, arguments: call.argumentsText };
  });

  const usage = isPlainObject(payload.usage) ? payload.usage : null;
  return {
    model: typeof payload.model === 'string' ? payload.model : '',
    content,
    toolCalls,
    usage: usage
      ? {
        promptTokens: Number.isInteger(usage.promptTokens) ? usage.promptTokens : null,
        completionTokens: Number.isInteger(usage.completionTokens) ? usage.completionTokens : null,
        totalTokens: Number.isInteger(usage.totalTokens) ? usage.totalTokens : null,
      }
      : null,
    finishReason: typeof payload.finishReason === 'string' ? payload.finishReason : '',
    truncated: payload.truncated === true,
    provider: typeof payload.provider === 'string' ? payload.provider : '',
    requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
    transport: 'cloud-proxy',
  };
}

/**
 * @param {object} options
 * @param {() => {ok: boolean, origin?: string, authorization?: string, code?: string}} options.getSession
 *   主进程内部会话读取（云导出的 modelProxy.session）；不经过 IPC，不返回给渲染进程。
 * @param {() => void} [options.invalidateSession] 401 时让云会话失效，强制用户重新登录。
 * @param {Function} [options.fetchImpl]
 * @param {boolean} [options.allowInsecureOrigin] 仅测试用：允许 http 回环 origin。
 * @param {(entry: object) => void} [options.onLog] 只记录脱敏字段，不含 Key/Token/Prompt/base64。
 */
function createCloudModelTransport(options) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof opts.getSession !== 'function') {
    throw new Error('createCloudModelTransport 需要 getSession');
  }
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const invalidateSession = typeof opts.invalidateSession === 'function' ? opts.invalidateSession : null;
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : null;
  const allowInsecureOrigin = opts.allowInsecureOrigin === true;

  function log(entry) {
    if (!onLog) return;
    try {
      onLog({ transport: 'cloud-proxy', ...entry });
    } catch (error) {
      /* 日志失败不影响结果 */
    }
  }

  function resolveSession() {
    let session;
    try {
      session = opts.getSession();
    } catch (error) {
      throw fail(ERROR_CODES.authRequired, { reason: 'session lookup failed' });
    }
    if (!isPlainObject(session) || session.ok !== true) {
      const code = isPlainObject(session) && typeof session.code === 'string' ? session.code : ERROR_CODES.authRequired;
      throw fail(code === 'CLOUD_ORIGIN_INVALID' ? ERROR_CODES.originInvalid : ERROR_CODES.authRequired, {
        serverCode: code,
      });
    }
    const origin = typeof session.origin === 'string' ? session.origin.replace(/\/+$/, '') : '';
    const authorization = typeof session.authorization === 'string' ? session.authorization : '';
    if (!origin || !/^https?:\/\//i.test(origin)) throw fail(ERROR_CODES.originInvalid, { reason: 'origin missing' });
    if (!allowInsecureOrigin && !/^https:\/\//i.test(origin)) {
      throw fail(ERROR_CODES.originInvalid, { reason: 'origin must be https' });
    }
    if (!authorization) throw fail(ERROR_CODES.authRequired, { reason: 'authorization missing' });
    return { origin, authorization };
  }

  async function chat(payload, callOptions) {
    const body = buildRequestBody(payload);
    const bodyText = JSON.stringify(body);
    if (Buffer.byteLength(bodyText, 'utf8') > MAX_BODY_BYTES) {
      throw fail(ERROR_CODES.payloadTooLarge, { bytes: Buffer.byteLength(bodyText, 'utf8') });
    }

    const { origin, authorization } = resolveSession();
    const timeoutMs = normalizeTimeout(isPlainObject(payload) ? payload.timeoutMs : undefined);
    const externalSignal = resolveSignal(callOptions, payload);

    const controller = new AbortController();
    let timedOut = false;
    let aborted = false;
    const onExternalAbort = () => {
      aborted = true;
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const startedAt = Date.now();
    let response;
    try {
      response = await fetchImpl(`${origin}/api/v1/model-proxy/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Accept: 'application/json',
          Authorization: authorization,
        },
        body: bodyText,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      if (timedOut) {
        log({ event: 'chat', code: ERROR_CODES.timeout, latencyMs });
        throw fail(ERROR_CODES.timeout);
      }
      if (aborted) {
        log({ event: 'chat', code: ERROR_CODES.aborted, latencyMs });
        throw fail(ERROR_CODES.aborted);
      }
      log({ event: 'chat', code: ERROR_CODES.unreachable, latencyMs });
      throw fail(ERROR_CODES.unreachable);
    } finally {
      clearTimeout(timer);
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }

    const status = Number(response && response.status);
    let raw = '';
    try {
      raw = typeof response.text === 'function' ? await response.text() : '';
    } catch (error) {
      raw = '';
    }
    if (timedOut) {
      log({ event: 'chat', code: ERROR_CODES.timeout, status, latencyMs: Date.now() - startedAt });
      throw fail(ERROR_CODES.timeout);
    }

    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch (error) {
      parsed = null;
    }

    if (response.ok !== true) {
      const serverCode = readServerCode(parsed);
      const latencyMs = Date.now() - startedAt;
      if (status === 401) {
        if (invalidateSession) {
          try {
            invalidateSession();
          } catch (error) {
            /* 失效失败不影响本次错误返回 */
          }
        }
        log({ event: 'chat', code: ERROR_CODES.sessionExpired, status, serverCode, latencyMs });
        throw fail(ERROR_CODES.sessionExpired, { status, serverCode });
      }
      if (status === 403) {
        log({ event: 'chat', code: ERROR_CODES.forbidden, status, serverCode, latencyMs });
        throw fail(ERROR_CODES.forbidden, { status, serverCode });
      }
      if (status === 429) {
        log({ event: 'chat', code: ERROR_CODES.rateLimited, status, serverCode, latencyMs });
        throw fail(ERROR_CODES.rateLimited, { status, serverCode });
      }
      if (status === 413) {
        log({ event: 'chat', code: ERROR_CODES.payloadTooLarge, status, serverCode, latencyMs });
        throw fail(ERROR_CODES.payloadTooLarge, { status, serverCode });
      }
      if (status === 400) {
        log({ event: 'chat', code: ERROR_CODES.requestRejected, status, serverCode, latencyMs });
        throw fail(ERROR_CODES.requestRejected, { status, serverCode });
      }
      if (status >= 500) {
        log({ event: 'chat', code: ERROR_CODES.upstreamError, status, serverCode, latencyMs });
        throw fail(ERROR_CODES.upstreamError, { status, serverCode });
      }
      log({ event: 'chat', code: ERROR_CODES.requestRejected, status, serverCode, latencyMs });
      throw fail(ERROR_CODES.requestRejected, { status, serverCode });
    }

    let mapped;
    try {
      mapped = mapResponse(parsed);
    } catch (error) {
      log({ event: 'chat', code: ERROR_CODES.responseInvalid, status, latencyMs: Date.now() - startedAt });
      throw error instanceof ModelCloudTransportError
        ? error
        : fail(ERROR_CODES.responseInvalid, { reason: 'mapping failed' });
    }
    log({ event: 'chat', code: 'OK', status, requestId: mapped.requestId, latencyMs: Date.now() - startedAt });
    return mapped;
  }

  return {
    chat,
    describe: () => ({ transport: 'cloud-proxy', fallback: false }),
  };
}

module.exports = {
  createCloudModelTransport,
  ModelCloudTransportError,
  CLOUD_PROXY_ERROR_CODES: ERROR_CODES,
  buildRequestBody,
  mapResponse,
  ALLOWED_TOP_LEVEL_FIELDS,
  ALLOWED_MESSAGE_FIELDS,
};
