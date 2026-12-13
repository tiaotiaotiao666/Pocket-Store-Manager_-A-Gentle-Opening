'use strict';

/**
 * 应用设置存储（Electron 主进程）。
 *
 * config.json 与项目目录平级，不属于任何项目（实现方案 4.2）。
 * 写盘前做键白名单 + 取值校验；敏感键一律拒绝，未知键归入 unmappedFields，绝不写到顶层。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { writeFileAtomic, ProjectStoreError, PROJECT_ID_RE } = require('./project-store.cjs');
// C5-A2：显式模型传输模式的唯一取值来源（默认永远是本机直连）。
const {
  MODEL_TRANSPORT_MODES,
  DEFAULT_MODEL_TRANSPORT_MODE,
} = require('./model-transport.cjs');

const SCHEMA_VERSION = 1;
const MAX_CONFIG_BYTES = 16 * 1024;
const SENSITIVE_KEY_RE = /(api[-_]?key|secret|token|password|authorization|openid|cookie)/i;

const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  apiBaseUrl: 'http://127.0.0.1:3000/api/v1',
  // 模型通道由用户选择：deepseek = 直连 DeepSeek 官方 API（用自己的 Key）；
  // server = 使用本机已部署的模型服务。agentTransport 只是派生的内部值，不再暴露给用户。
  modelChannel: 'deepseek',
  modelApiBaseUrl: 'https://api.deepseek.com',
  modelName: 'deepseek-flash',
  modelTimeoutMs: 60000,
  // C5-A2：模型传输模式。默认本机直连；云端代理必须由用户显式选择，绝不静默切换。
  modelTransport: DEFAULT_MODEL_TRANSPORT_MODE,
  agentTransport: 'direct',
  agentEndpoint: '/api/v1/agent/turn',
  agentTimeoutMs: 30000,
  defaultAppid: '',
  autoSaveEnabled: true,
  autoSaveDebounceMs: 800,
  maxBackups: 3,
  lastProjectId: '',
  uiScale: 'default',
});

/** 用户可选的模型通道 → 内部 transport。只支持 DeepSeek 协议。 */
const MODEL_CHANNELS = Object.freeze(['deepseek', 'server']);
const MODEL_CHANNEL_TRANSPORT = Object.freeze({ deepseek: 'direct', server: 'http' });
const MODEL_API_BASE_RE = /^https?:\/\/[^\s]+$/i;
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function transportForChannel(channel) {
  return MODEL_CHANNEL_TRANSPORT[channel] || MODEL_CHANNEL_TRANSPORT.deepseek;
}

const ALLOWED_KEYS = Object.freeze(Object.keys(DEFAULT_CONFIG));
const APPID_RE = /^wx[0-9a-f]{16}$/;

function defaultConfig(overrides) {
  return { ...DEFAULT_CONFIG, ...(overrides || {}) };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertBoolean(value, field, errors) {
  if (typeof value !== 'boolean') errors.push({ field, message: '必须是布尔值' });
}

function validateConfig(input) {
  const errors = [];
  const source = isPlainObject(input) ? input : {};

  if (source.schemaVersion !== undefined && source.schemaVersion !== SCHEMA_VERSION) {
    errors.push({ field: 'schemaVersion', message: '设置版本不受支持' });
  }
  if (typeof source.apiBaseUrl !== 'string' || !/^https?:\/\//.test(source.apiBaseUrl) || source.apiBaseUrl.length > 200) {
    errors.push({ field: 'apiBaseUrl', message: '接口地址必须以 http:// 或 https:// 开头且不超过 200 字符' });
  }
  if (!['mock', 'http', 'direct'].includes(source.agentTransport)) {
    errors.push({ field: 'agentTransport', message: '模型通道取值不受支持' });
  }
  if (!MODEL_CHANNELS.includes(source.modelChannel)) {
    errors.push({ field: 'modelChannel', message: '模型通道只能是直连 DeepSeek 或本机服务' });
  }
  if (
    typeof source.modelApiBaseUrl !== 'string'
    || source.modelApiBaseUrl.length > 200
    || !MODEL_API_BASE_RE.test(source.modelApiBaseUrl)
  ) {
    errors.push({ field: 'modelApiBaseUrl', message: '模型 API 地址必须以 http:// 或 https:// 开头且不超过 200 字符' });
  }
  if (typeof source.modelName !== 'string' || !MODEL_NAME_RE.test(source.modelName)) {
    errors.push({ field: 'modelName', message: '模型名称不合法' });
  }
  if (!MODEL_TRANSPORT_MODES.includes(source.modelTransport)) {
    errors.push({ field: 'modelTransport', message: '模型传输模式只能是本机直连或云端代理' });
  }
  if (!Number.isInteger(source.modelTimeoutMs) || source.modelTimeoutMs < 5000 || source.modelTimeoutMs > 120000) {
    errors.push({ field: 'modelTimeoutMs', message: '模型超时必须是 5000–120000 的整数毫秒' });
  }
  if (typeof source.agentEndpoint !== 'string' || source.agentEndpoint.length > 200 || !source.agentEndpoint.startsWith('/')) {
    errors.push({ field: 'agentEndpoint', message: 'Agent 端点必须以 / 开头且不超过 200 字符' });
  }
  if (!Number.isInteger(source.agentTimeoutMs) || source.agentTimeoutMs < 1000 || source.agentTimeoutMs > 120000) {
    errors.push({ field: 'agentTimeoutMs', message: '超时必须是 1000–120000 的整数毫秒' });
  }
  if (source.defaultAppid !== '' && !APPID_RE.test(String(source.defaultAppid || ''))) {
    errors.push({ field: 'defaultAppid', message: 'AppID 格式不正确（wx + 16 位十六进制）' });
  }
  assertBoolean(source.autoSaveEnabled, 'autoSaveEnabled', errors);
  if (!Number.isInteger(source.autoSaveDebounceMs) || source.autoSaveDebounceMs < 300 || source.autoSaveDebounceMs > 5000) {
    errors.push({ field: 'autoSaveDebounceMs', message: '自动保存间隔必须是 300–5000 的整数毫秒' });
  }
  if (!Number.isInteger(source.maxBackups) || source.maxBackups < 1 || source.maxBackups > 10) {
    errors.push({ field: 'maxBackups', message: '备份份数必须是 1–10 的整数' });
  }
  if (source.lastProjectId !== '' && !PROJECT_ID_RE.test(String(source.lastProjectId || ''))) {
    errors.push({ field: 'lastProjectId', message: '项目标识无效' });
  }
  if (!['default', 'compact'].includes(source.uiScale)) {
    errors.push({ field: 'uiScale', message: '界面尺寸只能是 default 或 compact' });
  }
  return errors;
}

/**
 * 归一化：已知键逐项取值，未知键进 unmappedFields。
 * 敏感键出现即拒绝（不静默吞掉，避免用户以为写进去了）。
 */
function normalizeConfig(input) {
  if (!isPlainObject(input)) {
    throw new ProjectStoreError('SETTINGS_INVALID', '设置数据无效');
  }
  const sensitive = Object.keys(input).filter((key) => SENSITIVE_KEY_RE.test(key));
  if (sensitive.length > 0) {
    throw new ProjectStoreError('SETTINGS_INVALID', '设置中包含不允许保存的敏感字段', { keys: sensitive });
  }
  // agentTransport 是派生值：外部传了未知取值说明文件被改坏或来自不认识的版本，直接拒绝。
  if (input.agentTransport !== undefined && !['mock', 'http', 'direct'].includes(input.agentTransport)) {
    throw new ProjectStoreError('SETTINGS_INVALID', '设置有未通过的项', {
      errors: [{ field: 'agentTransport', message: '模型通道取值不受支持' }],
    });
  }

  const merged = defaultConfig();
  const unknown = isPlainObject(input.unmappedFields) ? { ...input.unmappedFields } : {};
  for (const key of Object.keys(input)) {
    if (key === 'unmappedFields') continue;
    if (!ALLOWED_KEYS.includes(key)) {
      unknown[key] = input[key];
      continue;
    }
    merged[key] = input[key];
  }
  merged.schemaVersion = SCHEMA_VERSION;

  // 旧配置只有 agentTransport：据此推断模型通道，避免升级后把「本机服务」悄悄改成直连。
  if (input.modelChannel === undefined) {
    merged.modelChannel = input.agentTransport === 'http' ? 'server' : 'deepseek';
  }
  // agentTransport 永远是派生值，不信任外部传入，避免通道与 transport 互相矛盾。
  merged.agentTransport = transportForChannel(merged.modelChannel);

  // 旧配置里的 deepseek-chat 是官方别名（实测响应 model 回填为 deepseek-flash），
  // 统一迁移到带图像理解能力的正式模型名，避免升级后仍停在旧名。
  if (merged.modelName === 'deepseek-chat') merged.modelName = 'deepseek-flash';

  const errors = validateConfig(merged);
  if (errors.length > 0) {
    throw new ProjectStoreError('SETTINGS_INVALID', '设置有未通过的项', { errors });
  }
  if (Object.keys(unknown).length > 0) merged.unmappedFields = unknown;
  return merged;
}

function createSettingsStore(options) {
  const opts = options || {};
  if (typeof opts.userDataDir !== 'string' || !opts.userDataDir) {
    throw new Error('createSettingsStore 需要 userDataDir');
  }
  const userDataDir = path.resolve(opts.userDataDir);
  const configPath = path.join(userDataDir, 'config.json');
  const diagnosticsDir = path.join(userDataDir, 'diagnostics');
  const now = typeof opts.now === 'function' ? opts.now : () => new Date();

  /**
   * UX0a-4：内容损坏时先留带时间戳的备份，原文件不动。
   * 备份只复制、不移动，也不记录文件内容，避免把配置/密钥写进日志或界面。
   * UX0b：同一个未变化的损坏文件不重复备份（按内容摘要去重）。
   */
  async function backupUnreadableConfig(raw) {
    const digest = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
    let existing = [];
    try {
      existing = await fsp.readdir(userDataDir);
    } catch (error) {
      existing = [];
    }
    for (const name of existing) {
      if (!name.startsWith('config.json.bak-')) continue;
      try {
        const bytes = await fsp.readFile(path.join(userDataDir, name));
        if (crypto.createHash('sha256').update(bytes).digest('hex') === digest) {
          return { backup: name, reused: true };
        }
      } catch (error) {
        /* 旧备份不可读时跳过，继续尝试新建 */
      }
    }
    const stamp = now().toISOString().replace(/[:.]/g, '-');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const name = attempt === 0 ? `config.json.bak-${stamp}` : `config.json.bak-${stamp}-${attempt}`;
      const target = path.join(userDataDir, name);
      try {
        await fsp.copyFile(configPath, target, fsp.constants.COPYFILE_EXCL);
        return { backup: name, reused: false };
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        return { backup: null, backupError: error.code || 'UNKNOWN' };
      }
    }
    return { backup: null, backupError: 'EEXIST' };
  }

  async function loadConfig() {
    let raw;
    try {
      raw = await fsp.readFile(configPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { config: defaultConfig(), source: 'default', warning: null };
      throw new ProjectStoreError('SETTINGS_INVALID', '设置文件无法读取', { cause: error.code });
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // 情况一：内容损坏（不是合法 JSON）。先备份原文件，再用默认设置继续。
      const { backup } = await backupUnreadableConfig(raw);
      // 技术细节只进日志；界面只给可恢复的说法。
      console.warn('[settings] 设置文件解析失败 reason=unreadable backup=' + (backup ? 'ok' : 'failed'));
      return {
        config: defaultConfig(),
        source: 'default',
        warning: backup
          ? '设置文件读不出来，已经备份原文件并用默认设置继续。想恢复原样可以在「设置与自检」里找到备份。'
          : '设置文件读不出来，已用默认设置继续（原文件备份没写成）。可以在「设置与自检」里导出日志给我们看。',
        details: { reason: 'unreadable', backup },
      };
    }

    try {
      const config = normalizeConfig(parsed);
      return { config, source: 'file', warning: null };
    } catch (error) {
      // 情况二：JSON 合法但配置项不合法。原文件保留不动，只报出字段名，不带取值。
      const fields = error instanceof ProjectStoreError
        && error.details
        && Array.isArray(error.details.errors)
        ? error.details.errors.map((item) => (item && item.field) || null).filter(Boolean)
        : [];
      console.warn('[settings] 配置项不合法 fields=' + fields.join(','));
      return {
        config: defaultConfig(),
        source: 'default',
        warning: '设置里有几项不合法，已暂时用默认设置（原文件保留着）。可以在「设置与自检」里重新保存一次，覆盖掉不合法的项。',
        details: { reason: 'invalid', fields },
      };
    }
  }

  async function saveConfig(input) {
    const config = normalizeConfig(input);
    const text = `${JSON.stringify(config, null, 2)}\n`;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_CONFIG_BYTES) {
      throw new ProjectStoreError('SETTINGS_INVALID', '设置内容超过 16 KB');
    }
    try {
      await writeFileAtomic(configPath, text);
    } catch (error) {
      throw new ProjectStoreError('SETTINGS_INVALID', '设置保存失败，请检查磁盘空间或权限', { cause: error.code });
    }
    return { savedAt: now().toISOString().replace(/\.\d{3}Z$/, 'Z'), bytes, config };
  }

  function configFile() {
    return configPath;
  }

  async function saveDiagnosticsSnapshot(json) {
    if (!isPlainObject(json)) {
      throw new ProjectStoreError('DIAGNOSTICS_FAILED', '诊断内容无效');
    }
    const text = `${JSON.stringify(json, null, 2)}\n`;
    if (Buffer.byteLength(text, 'utf8') > 64 * 1024) {
      throw new ProjectStoreError('DIAGNOSTICS_FAILED', '诊断快照超过 64 KB');
    }
    await fsp.mkdir(diagnosticsDir, { recursive: true });
    const stamp = now().toISOString().replace(/[:.]/g, '-');
    const target = path.join(diagnosticsDir, `${stamp}.json`);
    await writeFileAtomic(target, text);
    await trimSnapshots(10);
    return { path: target };
  }

  async function trimSnapshots(keep) {
    try {
      const files = (await fsp.readdir(diagnosticsDir))
        .filter((name) => /\.json$/.test(name))
        .sort();
      while (files.length > keep) {
        const oldest = files.shift();
        try {
          await fsp.unlink(path.join(diagnosticsDir, oldest));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  return {
    loadConfig,
    saveConfig,
    saveDiagnosticsSnapshot,
    configFile,
    userDataDir,
    diagnosticsDir,
  };
}

module.exports = {
  createSettingsStore,
  normalizeConfig,
  validateConfig,
  defaultConfig,
  DEFAULT_CONFIG,
  ALLOWED_KEYS,
  MAX_CONFIG_BYTES,
  SENSITIVE_KEY_RE,
  MODEL_CHANNELS,
  transportForChannel,
};