'use strict';

/**
 * 模型与 API 的受信 IPC（Electron 主进程）。
 *
 * 渲染进程只能调用这几个语义通道，拿不到 Key 明文，也不能对任意 URL 发请求：
 * - settings:model-key:status → { configured, updatedAt }
 * - settings:model-key:save   → 保存（safeStorage 加密）后只回状态
 * - settings:model-key:clear  → 清除
 * - settings:model:test       → 用当前地址/模型发一条最小请求验证可用性
 * - settings:model:chat       → 一次对话（messages + tools），按**显式传输模式**路由
 * - settings:model-transport:get → 当前传输模式与云会话状态（不含 Token）
 *
 * C5-A2：传输选择只在 `settings:model:chat` 这一层接线。
 * - `local-direct`：保持既有 direct 行为（safeStorage Key、调度器、上游直连）；
 * - `cloud-proxy`：只走云端代理，不读本机 Key、不发送 model/baseUrl/apiKey/provider；
 *   失败原样返回脱敏错误，**绝不**回退到本机 direct。
 *
 * 统一返回体：{ ok: true, data } / { ok: false, code, message }。
 */

const { isTrustedSender } = require('./composer-ipc.cjs');
const { ModelCredentialError } = require('./model-credentials.cjs');
const { ModelCloudTransportError, ModelTransportError } = require('./model-transport.cjs');

function ok(data) {
  return { ok: true, data };
}

function fail(code, message) {
  return { ok: false, code, message };
}

/** 只透传本模块自己定义的稳定错误码，避免把任意内部错误码泄漏给渲染进程。 */
function isTransportError(error) {
  if (error instanceof ModelCredentialError) return true;
  if (error instanceof ModelCloudTransportError || error instanceof ModelTransportError) return true;
  return Boolean(error)
    && typeof error.code === 'string'
    && /^(?:CLOUD_PROXY_|MODEL_TRANSPORT_)/.test(error.code);
}

function toResult(error, fallbackCode, fallbackMessage) {
  if (isTransportError(error)) {
    return fail(error.code, error.message);
  }
  return fail(fallbackCode, fallbackMessage);
}

/**
 * 直连对话返回体归一（rev15 §14.7 modelChat 对等）：
 * `finishReason` 与 `truncated` **必须**存在，`finish_reason=length` 一律是 truncated，
 * 即便正文为空也不能被上层当成“无响应”。既有字段（model/content/toolCalls/usage）保持不变。
 */
function normalizeChatResult(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const finishReason = typeof source.finishReason === 'string' ? source.finishReason : '';
  return {
    model: typeof source.model === 'string' ? source.model : '',
    content: typeof source.content === 'string' ? source.content : '',
    toolCalls: Array.isArray(source.toolCalls) ? source.toolCalls : [],
    usage: source.usage && typeof source.usage === 'object' ? source.usage : null,
    finishReason,
    truncated: source.truncated === true || finishReason === 'length',
    maxTokens: Number.isInteger(source.maxTokens) ? source.maxTokens : null,
    profile: source.profile === 'direct-edit' ? 'direct-edit' : 'chat',
    // C5-A2：云端代理返回的台账标识（纯追加字段；本机直连时为空串）。
    requestId: typeof source.requestId === 'string' ? source.requestId : '',
    provider: typeof source.provider === 'string' ? source.provider : '',
  };
}

function createModelIpc(options) {
  const opts = options || {};
  const credentials = opts.credentials;
  const settings = opts.settings;
  if (!credentials || !settings) {
    throw new Error('createModelIpc 需要 credentials / settings');
  }
  /** 显式传输选择层；缺省（测试/旧装配）时保持纯本机 direct 行为。 */
  const transport = opts.transport && typeof opts.transport.chat === 'function' ? opts.transport : null;
  const cloudStatus = typeof opts.cloudStatus === 'function' ? opts.cloudStatus : null;

  async function readDefaults() {
    try {
      const loaded = await settings.loadConfig();
      const config = loaded && loaded.config ? loaded.config : {};
      return {
        baseUrl: config.modelApiBaseUrl || 'https://api.deepseek.com',
        model: config.modelName || 'deepseek-flash',
        timeoutMs: Number.isInteger(config.modelTimeoutMs) ? config.modelTimeoutMs : 60000,
      };
    } catch (error) {
      return { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', timeoutMs: 60000 };
    }
  }

  async function currentMode() {
    if (!transport || typeof transport.mode !== 'function') return 'local-direct';
    try {
      return await transport.mode();
    } catch (error) {
      return 'local-direct';
    }
  }

  const handlers = {
    'settings:model-key:status': async () => {
      try {
        return ok(await credentials.status());
      } catch (error) {
        return toResult(error, 'MODEL_KEY_UNREADABLE', 'API Key 状态读取失败，请重新填写一次。');
      }
    },

    'settings:model-key:save': async (_event, payload) => {
      const key = payload && typeof payload.key === 'string' ? payload.key : '';
      try {
        return ok(await credentials.setKey(key));
      } catch (error) {
        return toResult(error, 'MODEL_KEY_WRITE_FAILED', 'API Key 保存失败，请稍后重试。');
      }
    },

    'settings:model-key:clear': async () => {
      try {
        return ok(await credentials.clearKey());
      } catch (error) {
        return toResult(error, 'MODEL_KEY_WRITE_FAILED', 'API Key 清除失败，请稍后重试。');
      }
    },

    'settings:model:test': async (_event, payload) => {
      const source = payload && typeof payload === 'object' ? payload : {};
      const mode = await currentMode();
      if (mode === 'cloud-proxy') {
        // 云端代理模式下不读本机 Key，也不发本机测试请求：避免两套通道互相矛盾。
        return fail(
          'MODEL_TRANSPORT_CLOUD_PROXY',
          '当前是云端代理模式：不测试本机 Key，模型配置由服务端控制。',
        );
      }
      const defaults = await readDefaults();
      const result = await credentials.test({
        baseUrl: typeof source.baseUrl === 'string' && source.baseUrl ? source.baseUrl : defaults.baseUrl,
        model: typeof source.model === 'string' && source.model ? source.model : defaults.model,
      });
      return result.ok === true ? ok(result) : fail(result.code, result.message);
    },

    'settings:model-transport:get': async () => {
      const mode = await currentMode();
      let cloud = { environment: null, signedIn: false };
      if (cloudStatus) {
        try {
          const status = cloudStatus();
          cloud = {
            environment: status && typeof status.environment === 'string' ? status.environment : null,
            signedIn: Boolean(status && status.signedIn === true),
          };
        } catch (error) {
          cloud = { environment: null, signedIn: false };
        }
      }
      return ok({ mode, cloud });
    },

    'settings:model:chat': async (_event, payload) => {
      const source = payload && typeof payload === 'object' ? payload : {};
      const defaults = await readDefaults();
      const args = {
        baseUrl: typeof source.baseUrl === 'string' && source.baseUrl ? source.baseUrl : defaults.baseUrl,
        model: typeof source.model === 'string' && source.model ? source.model : defaults.model,
        timeoutMs: Number.isInteger(source.timeoutMs) ? source.timeoutMs : defaults.timeoutMs,
        maxTokens: source.maxTokens,
        // 'direct-edit' 走 §14.7 的 6000/8000 预算；省略等同普通对话（1200/4096）。
        profile: source.profile === 'direct-edit' ? 'direct-edit' : 'chat',
        temperature: source.temperature,
        messages: source.messages,
        tools: source.tools,
        thinking: source.thinking,
      };
      const mode = await currentMode();
      try {
        // cloud-proxy 模式下，传输层只取白名单字段构造请求体：
        // 上面的 baseUrl / model 等本机参数不会被发往服务端。
        const result = transport ? await transport.chat(args) : await credentials.chat(args);
        return ok({ ...normalizeChatResult(result), transport: mode });
      } catch (error) {
        return toResult(error, 'DEEPSEEK_UPSTREAM_ERROR', '模型服务暂时不可用，请稍后重试。');
      }
    },
  };

  return { handlers };
}

function registerModelIpc(ipcMain, options) {
  const created = createModelIpc(options);
  Object.entries(created.handlers).forEach(([channel, handler]) => {
    ipcMain.handle(channel, async (event, payload) => {
      if (!isTrustedSender(event)) {
        return fail('UNTRUSTED_SENDER', '请求来源不受信任');
      }
      return handler(event, payload);
    });
  });
  return created;
}

module.exports = {
  createModelIpc,
  registerModelIpc,
  normalizeChatResult,
};
