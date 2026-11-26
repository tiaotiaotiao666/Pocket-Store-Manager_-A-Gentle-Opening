'use strict';

/**
 * 真实链接线（E4 / t7）。**这是产品真实路径的装配，不是验证器自造的一套模型调用**：
 *
 *   IPC facade(agent:*) → RunCoordinator → directRuntime(agent-runtime 的多轮工具/多模态 Runtime)
 *                                        → modelChat → desktop/model-credentials.cjs#chat（唯一上游出口）
 *
 * 与 `desktop/main.cjs` 的装配逐项对齐（同样的工厂、同样的 check 注册表、同样的 vision 设置）：
 *   createRunCoordinator({ userDataDir, checks: createCheckRegistry({ userDataDir }), directRuntime })
 *   createDirectWorkspaceRuntime({ coordinator: () => coordinator, credentials|modelChat, userDataDir, vision })
 *
 * 验证器只额外做两件**透明**的事（不改请求体、不改判定）：
 *  1) 调用预算闸门：每次上游调用前计数、超限直接抛（不静默），并记录 purpose/model/图片 part 摘要；
 *  2) 图片 part 取证：从**发出去的请求**里数 `image_url` part 与解码后字节数（只记数字，绝不记 data URL）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..', '..');

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 从 messages 里数图片 part 与字节数（只回数字）。 */
function imagePartsOf(messages) {
  let parts = 0;
  let bytes = 0;
  let texts = 0;
  for (const message of messages || []) {
    if (!message) continue;
    if (typeof message.content === 'string') {
      texts += 1;
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'image_url') {
        parts += 1;
        const url = part.image_url && typeof part.image_url.url === 'string' ? part.image_url.url : '';
        const base64 = url.startsWith('data:') ? url.slice(url.indexOf(',') + 1) : '';
        if (base64) bytes = Buffer.from(base64, 'base64').length;
      } else if (part.type === 'text') {
        texts += 1;
      }
    }
  }
  return { parts, bytes, texts };
}

/**
 * 上游调用预算闸门。默认上限 24（含重试），在**调用前**判，超限直接失败。
 */
function createCallBudget(limit, onCall) {
  const calls = [];
  const max = Number.isInteger(limit) && limit > 0 ? limit : 24;
  const state = { pending: null };
  const notify = typeof onCall === 'function' ? onCall : null;
  return {
    calls,
    limit: max,
    get used() { return calls.length; },
    get remaining() { return Math.max(0, max - calls.length); },
    /** 下一次上游调用的目的（调用前标注，写进 raw.log 的 `call n/24 | 目的`）。 */
    aboutTo(purpose) {
      state.pending = String(purpose || '').slice(0, 120);
    },
    setPurpose(purpose) {
      if (calls.length > 0) calls[calls.length - 1].purpose = String(purpose || '').slice(0, 120);
    },
    wrap(chat) {
      return async (args) => {
        if (calls.length >= max) {
          const error = new Error('上游调用预算已用尽（上限 ' + max + ' 次），拒绝继续发起');
          error.code = 'E_ALL_BUDGET_EXCEEDED';
          throw error;
        }
        const images = imagePartsOf(args && args.messages);
        const entry = {
          n: calls.length + 1,
          at: new Date().toISOString(),
          purpose: state.pending,
          model: (args && typeof args.model === 'string' && args.model) || null,
          tools: Array.isArray(args && args.tools) ? args.tools.length : 0,
          imageParts: images.parts,
          imageBytes: images.bytes,
          textParts: images.texts,
          messages: Array.isArray(args && args.messages) ? args.messages.length : 0,
        };
        state.pending = null;
        calls.push(entry);
        if (notify) notify('begin', entry);
        try {
          const result = await chat(args);
          entry.ok = true;
          if (result && typeof result.model === 'string' && result.model) entry.model = result.model;
          entry.finishReason = (result && result.finishReason) || null;
          entry.toolCalls = Array.isArray(result && result.toolCalls)
            ? result.toolCalls.map((call) => String(call && call.name || '')).slice(0, 12)
            : [];
          if (notify) notify('end', entry);
          return result;
        } catch (error) {
          entry.ok = false;
          entry.error = String((error && (error.code || error.message)) || 'model_call_failed').slice(0, 160);
          if (notify) notify('end', entry);
          throw error;
        }
      };
    },
  };
}

/**
 * 装配一整套真实链（IPC facade 为入口）。
 *
 * @param {object} options
 * @param {string} options.userDataDir 私有临时 userData（项目/候选/证据都写在这里）
 * @param {string} options.projectId
 * @param {object} options.credentials  `createModelCredentials()` 的返回值（真实模式）
 * @param {function} [options.chat]     测试注入（自检模式；**不用于真实证据**）
 * @param {boolean} [options.vision]    与产品一致：main.cjs 传 true
 * @param {number} [options.budget]     上游调用上限
 */
function createRealWiring(options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir;
  if (typeof userDataDir !== 'string' || !userDataDir) throw new Error('createRealWiring 需要 userDataDir');
  const projectId = opts.projectId || 'p_eallreal01';
  const limits = opts.limits || { maxModelCalls: 4, maxToolCalls: 24, maxWallClockMs: 240_000 };

  const versionsMod = require(path.join(REPO, 'desktop', 'agent-workspace', 'versions.cjs'));
  const { createRunCoordinator } = require(path.join(REPO, 'desktop', 'agent-workspace', 'run-coordinator.cjs'));
  const { createCheckRegistry } = require(path.join(REPO, 'desktop', 'agent-workspace', 'checks.cjs'));
  const runtimeMod = require(path.join(REPO, 'desktop', 'agent-runtime'));
  const { createModelChat } = require(path.join(REPO, 'desktop', 'agent-runtime', 'model-chat.cjs'));
  const ipcMod = require(path.join(REPO, 'desktop', 'agent-tools-ipc.cjs'));

  const budget = createCallBudget(opts.budget, typeof opts.onCall === 'function' ? opts.onCall : null);
  // 与产品同源：modelChat 仍由 credentials.chat 承运，只是套一层调用计数器（不改参数）。
  const baseModelChat = createModelChat({ credentials: opts.credentials, chat: opts.chat, supportsVision: true });
  const modelChat = {
    chat: budget.wrap(baseModelChat.chat),
    describe: () => ({ ...(baseModelChat.describe ? baseModelChat.describe() : {}), supportsVision: true }),
  };

  const holder = { current: null };
  const directRuntime = runtimeMod.createDirectWorkspaceRuntime({
    coordinator: () => holder.current,
    modelChat,
    userDataDir,
    vision: opts.vision === false ? false : true,
    limits,
    ...(typeof opts.onProgress === 'function' ? { onProgress: opts.onProgress } : {}),
  });
  const coordinator = createRunCoordinator({
    userDataDir,
    checks: createCheckRegistry({ userDataDir }),
    directRuntime,
  });
  holder.current = coordinator;
  const ipc = ipcMod.createAgentToolsIpc({
    userDataDir,
    checks: null,
    coordinator,
    ...(typeof opts.onProgress === 'function' ? { emitProgress: opts.onProgress } : {}),
  });

  const projectDir = path.join(userDataDir, 'projects', projectId);
  const imagesDir = path.join(projectDir, 'assets', 'images');
  const projectFile = path.join(projectDir, 'project.json');

  function initProject() {
    fs.mkdirSync(imagesDir, { recursive: true });
    const created = versionsMod.initProject({ userDataDir, projectId });
    const doc = fs.existsSync(projectFile)
      ? JSON.parse(fs.readFileSync(projectFile, 'utf8'))
      : { schemaVersion: 'project.v1', projectId, assets: { images: [] } };
    doc.projectId = doc.projectId || projectId;
    doc.assets = doc.assets && Array.isArray(doc.assets.images) ? doc.assets : { images: [] };
    fs.writeFileSync(projectFile, JSON.stringify(doc, null, 2), 'utf8');
    return { created, projectFile };
  }

  /** 把真实参考图登记成项目资产（拷贝真实字节，登记 sha256/bytes；不是伪造路径）。 */
  function attachReferenceImage(sourceFile) {
    const digest = sha256File(sourceFile);
    const buffer = fs.readFileSync(sourceFile);
    const assetId = 'a_' + digest.slice(0, 16);
    const fileName = assetId.slice(2) + '.png';
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.writeFileSync(path.join(imagesDir, fileName), buffer);
    const doc = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
    doc.assets = doc.assets && Array.isArray(doc.assets.images) ? doc.assets : { images: [] };
    if (!doc.assets.images.some((item) => item && item.assetId === assetId)) {
      doc.assets.images.push({ assetId, fileName, mime: 'image/png', bytes: buffer.length, sha256: 'sha256:' + digest });
    }
    fs.writeFileSync(projectFile, JSON.stringify(doc, null, 2), 'utf8');
    return { assetId, fileName, bytes: buffer.length, sha256: digest, registeredSha256: 'sha256:' + digest };
  }

  return {
    userDataDir, projectId, coordinator, directRuntime, ipc, budget, modelChat, limits,
    initProject, attachReferenceImage,
    attemptDirOf: (ctx) => path.join(projectDir, 'agent-workspace', 'runs', ctx.runId, 'turns', ctx.turnId, 'attempts', ctx.attemptId),
    describe: () => directRuntime.describe(),
    dispose() {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch (error) {
        /* 清理失败不影响结论 */
      }
    },
  };
}

module.exports = { REPO, createRealWiring, createCallBudget, imagePartsOf, sha256File };
