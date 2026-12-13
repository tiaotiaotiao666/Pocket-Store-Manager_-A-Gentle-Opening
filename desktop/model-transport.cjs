'use strict';

/**
 * 模型传输选择层（Electron 主进程，C5-A2）。
 *
 * 只有两种**显式**模式：
 * - `local-direct`：本机直连（保留 safeStorage 与既有 direct 行为）；
 * - `cloud-proxy`：云端代理（只用云 Session 与服务端模型配置，不读本机 Key）。
 *
 * 不变量：
 * - 默认值永远是 `local-direct`；任何未知的配置值都回落成 `local-direct`，
 *   **绝不**把默认本机直连静默改成云端。
 * - cloud-proxy 失败时**不会**调用 direct：本模块没有任何降级、重试或切换分支。
 *   用户手动改模式是一次新的用户操作，不是失败后的自动降级。
 */

const { ModelCloudTransportError, CLOUD_PROXY_ERROR_CODES } = require('./model-cloud-transport.cjs');

const MODEL_TRANSPORT_MODES = Object.freeze(['local-direct', 'cloud-proxy']);
const DEFAULT_MODEL_TRANSPORT_MODE = 'local-direct';

class ModelTransportError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ModelTransportError';
    this.code = code;
    this.details = details || null;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 读取显式模式；未配置或取值不合法一律按本机直连处理（安全默认）。 */
function resolveModelTransportMode(source) {
  const raw = isPlainObject(source) ? source.modelTransport : source;
  if (typeof raw !== 'string') return DEFAULT_MODEL_TRANSPORT_MODE;
  const trimmed = raw.trim();
  return MODEL_TRANSPORT_MODES.includes(trimmed) ? trimmed : DEFAULT_MODEL_TRANSPORT_MODE;
}

/**
 * @param {object} options
 * @param {(payload: object, callOptions?: object) => Promise<object>} [options.direct]
 *   本机直连传输（`modelCredentials.chat`）。
 * @param {{chat: Function}} [options.cloud] 云端代理传输。
 * @param {() => (string|object|Promise<string|object>)} [options.getMode]
 *   返回当前模式或包含 `modelTransport` 的配置对象。
 */
function createModelTransportSelector(options) {
  const opts = isPlainObject(options) ? options : {};
  const direct = typeof opts.direct === 'function' ? opts.direct : null;
  const cloud = opts.cloud && typeof opts.cloud.chat === 'function' ? opts.cloud : null;
  const getMode = typeof opts.getMode === 'function' ? opts.getMode : null;

  async function currentMode() {
    if (!getMode) return DEFAULT_MODEL_TRANSPORT_MODE;
    try {
      return resolveModelTransportMode(await getMode());
    } catch (error) {
      // 读配置失败时保持安全默认：本机直连，绝不误切到云端。
      return DEFAULT_MODEL_TRANSPORT_MODE;
    }
  }

  async function chat(payload, callOptions) {
    const mode = await currentMode();
    if (mode === 'cloud-proxy') {
      if (!cloud) {
        throw new ModelTransportError(
          'MODEL_TRANSPORT_NOT_WIRED',
          '云端代理传输未接线；请检查云端会话配置。',
          { mode },
        );
      }
      // 唯一出口：云代理。失败直接抛给上层，不调用 direct。
      return cloud.chat(payload, callOptions);
    }
    if (!direct) {
      throw new ModelTransportError('MODEL_TRANSPORT_NOT_WIRED', '本机直连传输未接线。', { mode });
    }
    return direct(payload, callOptions);
  }

  return {
    chat,
    mode: currentMode,
    describe: async () => ({ mode: await currentMode(), fallback: false }),
  };
}

module.exports = {
  createModelTransportSelector,
  resolveModelTransportMode,
  ModelTransportError,
  MODEL_TRANSPORT_MODES,
  DEFAULT_MODEL_TRANSPORT_MODE,
  ModelCloudTransportError,
  CLOUD_PROXY_ERROR_CODES,
};
