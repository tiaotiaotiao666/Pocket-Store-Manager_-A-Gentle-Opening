'use strict';

/**
 * direct Workspace Runtime（主进程，E0-R1 / rev15 §14.7）。
 *
 * 一个 run 的 direct 循环：
 *   模型（modelChat）→ assistant tool_calls → Coordinator.invokeTool（唯一执行入口）
 *   → 回填 `assistant.tool_calls` + `tool` 结果 → 下一轮 …… 直到 stop / 预算耗尽 / 取消 / 截断。
 *
 * 冻结约束（逐条对应 t6 验收）：
 * 1. **不复制第二套 Workspace/状态链**：本模块不碰文件系统、不写 attempt、不自己判状态；
 *    唯一执行入口是 `coordinator.invokeTool({ projectId, runId, turnId, attemptId, tool, args })`，
 *    工具名只允许 rev15 §14.3 的 11 个（平台专用名 → `AGENT_TOOL_NOT_ALLOWED`，且不触达 Coordinator）。
 * 2. **截断即停**：`truncated`/`finish_reason=length` 时**本批工具一个都不执行**，
 *    返回 `AGENT_OUTPUT_TRUNCATED`（`status:'output_truncated'`，可定向重试），不把截断内容写进工作树。
 * 3. **预算 / 取消 / loop detection** 与服务端 `agent-loop.ts` 同语义：
 *    maxModelCalls / maxToolCalls / maxWallClockMs / 相同签名 3 次判死循环；
 *    取消（signal 或 `coordinator.assertRunActive`）后**不再发起上游调用**，迟到结果直接丢弃。
 * 4. **安全 trace**：steps/toolCalls 只含 name/finishReason/latencyMs/计数/字节数/truncated，
 *    绝不含 prompt、模型正文、工具参数、图片 data URL 或 Key。
 * 5. **X9**：reply 原样透传（只做长度限幅），不做任何伪状态正则修正
 *    （模型说“已采用/已验证”就照原样给用户看，可信状态只由本地证据决定）；
 */

const {
  RUNTIME_CODES,
  MAX_TOKENS,
  STOP_REASONS,
  EMPTY_REPLY_NUDGE,
  EVIDENCE_STALE_ISSUE,
  NEXT_ACTION_RERUN_CHECKS,
  WRITE_TOOL_NAMES,
  RECHECK_TOOL_NAMES,
  resolveRuntimeLimits,
} = require('./constants.cjs');
const { buildToolDefinitions, classifyModelToolName, ORDER_CONTRACT } = require('./tools.cjs');
const { createModelChat } = require('./model-chat.cjs');
const { resolveAssetImages, imageInvalid, MAX_IMAGES_PER_TURN, ASSET_ID_PATTERN } = require('./images.cjs');
const {
  buildMultimodalContent,
  assertChannelAccepts,
  resolveVisionSupport,
  classifyImageEvidence,
} = require('./multimodal.cjs');
const {
  MAX_TRACKED_PATHS,
  COMPONENT_PREFIX,
  PAGE_PREFIX,
  normalizeRelativePath,
  summarizeComponentImpact,
  summarizePageImpact,
  requiredAreasOf,
  missingAreasOf,
  evaluateAreaHits,
  buildSystemPrompt,
  describeEditorPolicy,
} = require('./editor-policy.cjs');
const { scrubMessage, scrubIssues } = require('./redact.cjs');

/**
 * rev15 §14.13-3（F3）顺序契约 + 停止条件，写进系统提示词（工具说明由 tools.cjs 负责）：
 * - 唯一合法顺序：写(可多次) → derive bundle(一次) → source.check → composer.dry-run → mini/output → submit → (wechat) → adopt；
 * - 任何写入都会让既有检查证据失效；
 * - 收到 AGENT_EVIDENCE_STALE / EVIDENCE_STALE_RERUN_CHECKS 必须按 nextAction="rerun-checks" 重跑检查，
 *   不得重复 submit，也不得改证据。
 */
const DEFAULT_SYSTEM_PROMPT = buildSystemPrompt([
  '你是智能开店桌面应用里的源码编辑助手，只能通过工具修改当前 attempt 工作树。',
  '改写文件时必须给出完整文件内容；不要输出绝对路径、密钥或与本次目标无关的内容。',
  '【唯一合法顺序】' + ORDER_CONTRACT + '。其中 derive bundle 是平台步骤，你不需要也不能自己调用。',
  '【写入即失效】任何 write_files / delete_files 成功后，既有检查证据立刻失效：必须重新派生并重跑',
  'source.check / composer.dry-run / mini/output，然后才能 submit_candidate。',
  '【证据陈旧】若工具返回 AGENT_EVIDENCE_STALE（issue EVIDENCE_STALE_RERUN_CHECKS，nextAction="rerun-checks"），',
  '你必须先按 nextAction 重跑检查（run_check），再考虑 submit；不要重复 submit，也不要试图修改或伪造证据。',
  '【停止条件】改完并跑完必要检查后，用一句简体中文说明你做了什么以及还剩什么风险。',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAbortSignalLike(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function';
}

/** 稳定序列化：仅用于 loop detection 的签名，不落盘。 */
function canonicalJsonText(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJsonText).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJsonText(value[key])).join(',') + '}';
}

function truncateText(text, max) {
  const chars = Array.from(String(text));
  if (chars.length <= max) return String(text);
  return chars.slice(0, max).join('');
}

function textBytes(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : '', 'utf8');
}

function parseToolArguments(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { ok: false, message: '工具参数必须是 JSON 对象。' };
    return { ok: true, args: parsed };
  } catch (error) {
    return { ok: false, message: '工具参数不是合法 JSON。' };
  }
}

/**
 * 工具结果回填给模型时的正文：合法 JSON、受字节上限约束、不含绝对路径（Coordinator 已脱敏）。
 *
 * 除了 Coordinator 的 ok/data/code/message 之外，还会带上模型**必须据此行动**的两个字段：
 * - `issues[].code`（例如 §14.13-3 的 `EVIDENCE_STALE_RERUN_CHECKS`）
 * - `nextAction`（例如 `rerun-checks`）
 * 以及运行时给模型的提示 `note`（例如“写入已生效 → 检查证据失效”）。
 * 这些只进消息，不进 trace。
 */
function toolResultContent(envelope, maxBytes, extras) {
  const source = isPlainObject(envelope) ? envelope : {};
  const extra = isPlainObject(extras) ? extras : {};
  const issues = (Array.isArray(source.issues) ? source.issues : [])
    .filter((issue) => isPlainObject(issue) && typeof issue.code === 'string')
    .map((issue) => ({
      code: issue.code,
      ...(typeof issue.nextAction === 'string' ? { nextAction: issue.nextAction } : {}),
    }));
  const nextAction = typeof source.nextAction === 'string' ? source.nextAction : null;

  const body = source.ok === true
    ? { ok: true, data: source.data === undefined ? null : source.data }
    : {
      ok: false,
      error: {
        code: typeof source.code === 'string' ? source.code : RUNTIME_CODES.TXN_ABORTED,
        message: typeof source.message === 'string' ? source.message : '工具执行失败',
        ...(nextAction ? { nextAction } : {}),
      },
    };
  if (issues.length > 0) body.issues = issues;
  if (typeof extra.note === 'string' && extra.note) body.note = extra.note;

  let text = JSON.stringify(body);
  if (textBytes(text) <= maxBytes) return { text, truncated: false };
  // 超限只保留稳定字段，绝不把源码大段回灌给模型（但 code/nextAction/issues 必须保住）。
  text = JSON.stringify(source.ok === true
    ? { ok: true, data: null, ...(issues.length > 0 ? { issues } : {}), note: 'tool_result_truncated' }
    : { ok: false, error: body.error, ...(issues.length > 0 ? { issues } : {}), note: 'tool_result_truncated' });
  return { text, truncated: true };
}

/**
 * X2：`request.images` 只接受 assetId —— 字符串或 `{ assetId }`。
 * 路径、base64、data URL、URL 一律拒绝（否则等于让渲染进程指定主进程要读的文件）。
 */
function normalizeImageRequest(raw) {
  if (raw === undefined || raw === null) return { ok: true, assetIds: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'images_not_array', message: '参考图必须是 assetId 数组。' };
  }
  const assetIds = [];
  for (const item of raw) {
    const assetId = typeof item === 'string'
      ? item
      : (isPlainObject(item) && typeof item.assetId === 'string' ? item.assetId : null);
    if (assetId === null) {
      return {
        ok: false,
        reason: 'raw_image_rejected',
        message: '参考图只接受 assetId，不接受路径、base64 或 data URL。',
      };
    }
    if (!ASSET_ID_PATTERN.test(assetId)) {
      return {
        ok: false,
        reason: 'raw_image_rejected',
        message: '参考图只接受 assetId（形如 a_0123456789abcdef），不接受路径、base64 或 data URL。',
      };
    }
    assetIds.push(assetId);
  }
  return { ok: true, assetIds };
}

/**
 * @param {object} options
 * @param {object} options.coordinator 必填（`createRunCoordinator()`）；提供 invokeTool/assertRunActive
 * @param {object} [options.modelChat] `createModelChat()` 结果，或 `{ chat }`
 * @param {object} [options.credentials] 省略 modelChat 时用 credentials 现场构造
 * @param {string} [options.systemPrompt]
 * @param {object} [options.limits] 覆盖默认预算
 * @param {() => number} [options.clock] 测试注入
 * @param {(event: {stage: string, status: string, detail?: string}) => void} [options.onProgress]
 * @param {string} [options.userDataDir] 应用私有根（X2 解析 assetId 用；主进程传入，不来自渲染进程）
 * @param {boolean|'auto'} [options.vision] 视觉能力声明；未声明 = 自动读 modelChat.describe().supportsVision
 * @param {(request: object) => {images: Array, meta: Array}} [options.resolveImages] 测试注入的资产解析器
 */
function createDirectWorkspaceRuntime(options) {
  const opts = isPlainObject(options) ? options : {};
  /**
   * Coordinator 允许传对象或 `() => coordinator`（惰性）：
   * `main.cjs` 里 Coordinator 先创建、directRuntime 后注入，用函数就不会形成循环依赖。
   */
  const coordinatorSource = opts.coordinator || null;
  const resolveCoordinator = () => {
    const resolved = typeof coordinatorSource === 'function' ? coordinatorSource() : coordinatorSource;
    return resolved && typeof resolved.invokeTool === 'function' ? resolved : null;
  };
  const modelChat = opts.modelChat && typeof opts.modelChat.chat === 'function'
    ? opts.modelChat
    : createModelChat({
      credentials: opts.credentials,
      chat: opts.chat,
      // C5-A2：显式传输模式；cloud-proxy 时只换模型传输，工具执行与候选验证仍在本机。
      cloudTransport: opts.cloudTransport,
      getTransportMode: opts.getTransportMode,
    });
  const systemPrompt = typeof opts.systemPrompt === 'string' && opts.systemPrompt.trim()
    ? opts.systemPrompt
    : DEFAULT_SYSTEM_PROMPT;
  const baseLimits = resolveRuntimeLimits(opts.limits);
  const clock = typeof opts.clock === 'function' ? opts.clock : () => Date.now();
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  /**
   * X2：图片资产解析器。默认按 rev15 §14.8 从 assetId 派生（canonical 在项目资产根内）；
   * 测试可注入；**没有任何“降级成纯文本”的分支**——解析失败就是 AGENT_IMAGE_INVALID。
   */
  const resolveImages = typeof opts.resolveImages === 'function'
    ? opts.resolveImages
    : (request) => resolveAssetImages({
      userDataDir: typeof opts.userDataDir === 'string' ? opts.userDataDir : '',
      projectId: request.projectId,
      assetIds: request.assetIds,
      limits: request.limits,
    });
  const visionSetting = opts.vision === true || opts.vision === false ? opts.vision : 'auto';

  /**
   * W01：**模型通道接线自检**（`describe().ready` 的唯一事实源，只读、不含密钥/路径）。
   *
   * - `hasChat`：手上有没有可调用的 `modelChat.chat`；
   * - `declaredWired`：`modelChat.describe().wired === true`（createModelChat 在“有凭据或有注入 chat”时给 true）；
   * - `wired`：`hasChat && describe().wired !== false`。**只有明确声明未接线才算未接线**——
   *   测试里手写的 `{ chat }` 模型对象没有 describe 时仍视为可用，行为不变；
   *   而真实装配（createModelChat + 没有凭据）会明确给 `wired:false`，于是能在**调用前**就判出来。
   * - `reason`：给 UI/日志用的稳定短码（不含任何敏感信息）。
   */
  function modelChannelState() {
    const hasChat = Boolean(modelChat && typeof modelChat.chat === 'function');
    let described = {};
    if (typeof modelChat.describe === 'function') {
      try {
        const raw = modelChat.describe();
        if (isPlainObject(raw)) described = raw;
      } catch (error) {
        described = {};
      }
    }
    const declaredUnwired = described.wired === false;
    const wired = hasChat && !declaredUnwired;
    let reason = null;
    if (!hasChat) reason = 'model_chat_missing';
    else if (declaredUnwired) reason = 'model_channel_not_wired';
    return { hasChat, declaredWired: described.wired === true, wired, reason, describe: described };
  }

  /** 凭据层“未配置密钥”类错误（能力缺失，不是事务失败）。与旧 direct 适配器同一口径。 */
  const MODEL_CREDENTIAL_MISSING_CODES = new Set(['DEEPSEEK_NOT_CONFIGURED', 'MODEL_NOT_CONFIGURED', 'MODEL_CREDENTIALS_MISSING']);

  function isModelCredentialMissing(error) {
    if (!error) return false;
    if (typeof error.code === 'string' && MODEL_CREDENTIAL_MISSING_CODES.has(error.code)) return true;
    // 凭据层也可能只带 reason/serverCode（不吞掉真实判定）。
    if (typeof error.serverCode === 'string' && MODEL_CREDENTIAL_MISSING_CODES.has(error.serverCode)) return true;
    return false;
  }

  function progress(stage, status, detail) {
    if (!onProgress) return;
    try {
      onProgress({ stage, status, ...(detail ? { detail } : {}) });
    } catch (error) {
      /* 进度回调失败不影响主流程 */
    }
  }

  /**
   * 取消门控（每轮上游调用前后各判一次）：
   * - signal 已 abort → 取消；
   * - Coordinator 侧 run 已取消/已完成（`assertRunActive`）→ 取消。
   */
  async function cancellationOf(context, signal, coordinator) {
    if (signal && signal.aborted) {
      return { ok: false, code: RUNTIME_CODES.CANCELLED, message: 'run 已取消，不再发起模型调用。' };
    }
    if (coordinator && typeof coordinator.assertRunActive === 'function' && typeof context.runId === 'string') {
      const gate = await coordinator.assertRunActive({ projectId: context.projectId, runId: context.runId });
      if (gate && gate.ok === false) {
        return {
          ok: false,
          code: gate.code || RUNTIME_CODES.CANCELLED,
          message: gate.message || 'run 已取消',
        };
      }
    }
    return null;
  }

  function cancelledResult(cancelled, extra) {
    const tails = extra || {};
    // §7：取消也是失败路径的一种，images/multimodal/trace 摘要照样保留（data URL 绝不出现）。
    const cancelledImages = Array.isArray(tails.images) ? tails.images : [];
    return {
      ok: false,
      code: cancelled.code || RUNTIME_CODES.CANCELLED,
      message: scrubMessage(cancelled.message || 'run 已取消'),
      issues: [{ code: 'cancelled' }],
      data: {
        status: 'aborted',
        stopReason: 'aborted',
        modelCalls: tails.modelCalls || 0,
        toolCalls: tails.toolTraces || [],
        steps: tails.steps || [],
        images: cancelledImages,
        multimodal: cancelledImages.length > 0,
        ...(tails.imageEvidence && typeof tails.imageEvidence.kind === 'string'
          ? { imageEvidence: tails.imageEvidence.kind }
          : {}),
      },
    };
  }

  /**
   * 一个 direct 回合。`request` 支持：
   * `{ utterance | messages, tools?, limits?, maxTokens?, timeoutMs?, model?, signal?, profile? }`
   */
  async function runTurn(input) {
    const payload = isPlainObject(input) ? input : {};
    const context = isPlainObject(payload.context) ? payload.context : {};
    const request = isPlainObject(payload.request) ? payload.request : {};
    const startedAt = clock();
    const limits = resolveRuntimeLimits({ ...baseLimits, ...(isPlainObject(request.limits) ? request.limits : {}) });
    const signal = isAbortSignalLike(request.signal) ? request.signal : null;
    const maxTokens = request.maxTokens; // 由 model-credentials 统一解析（6000/8000），这里不写数字
    const profileIsEdit = request.profile !== 'chat';

    /** X2：本轮图像证据状态（`image_parts` / `asset_id_text_only` / `none`），失败体也必须带。 */
    let imageEvidence = classifyImageEvidence({ images: [], utterance: request.utterance });
    let images = [];
    let imageMeta = [];
    const steps = [];
    const toolTraces = [];
    /** E1/E2 影响摘要：只统计**成功写入**的相对路径（有界，只进 data，绝不进 trace）。 */
    const effects = { writeCalls: 0, deleteCalls: 0, checkCalls: 0, submitCalls: 0, readCalls: 0, okToolCalls: 0 };
    const changedPaths = new Set();
    const requiredAreas = requiredAreasOf({
      utterance: request.utterance,
      profile: request.profile,
      // 目标页：请求优先（facade 可能带），否则用构造时的 targetPage（与 describe().editor 同源）。
      targetPage: typeof request.targetPage === 'string' ? request.targetPage : opts.targetPage,
    });

    /**
     * 失败体统一形状（§7）：code/message/images/multimodal/tool trace 摘要一律保留真实值，
     * 但 message 与 issue.message 一律脱敏（无 Key / data URL / 完整 prompt / 绝对路径）。
     */
    function failureEnvelope(init) {
      const source = isPlainObject(init) ? init : {};
      const extra = isPlainObject(source.data) ? source.data : {};
      return {
        ok: false,
        code: typeof source.code === 'string' && source.code ? source.code : RUNTIME_CODES.TXN_ABORTED,
        message: scrubMessage(source.message, { promptFragments: [request.utterance, systemPrompt] }),
        issues: scrubIssues(Array.isArray(source.issues) ? source.issues : [], {
          promptFragments: [request.utterance, systemPrompt],
        }),
        // W01：能力缺失给 UI 一个可执行下一步（只放稳定码，不放密钥/路径）。
        ...(typeof source.nextAction === 'string' && source.nextAction ? { nextAction: source.nextAction } : {}),
        data: {
          status: typeof source.status === 'string' ? source.status : 'failed',
          stopReason: source.stopReason === undefined ? null : source.stopReason,
          modelCalls: Number.isInteger(source.modelCalls) ? source.modelCalls : 0,
          toolCalls: Array.isArray(source.toolCalls) ? source.toolCalls : [],
          steps: Array.isArray(source.steps) ? source.steps : [],
          images: imageMeta,
          multimodal: images.length > 0,
          imageEvidence: imageEvidence.kind,
          ...extra,
        },
      };
    }

    /** 写入类工具参数里的相对路径（只用于影响摘要，不做任何路径裁决）。 */
    function pathsOfToolArgs(toolName, args) {
      const out = [];
      const list = toolName === 'write_files'
        ? (isPlainObject(args) && Array.isArray(args.changes) ? args.changes : [])
        : (isPlainObject(args) && Array.isArray(args.paths) ? args.paths : []);
      for (const item of list) {
        if (out.length >= MAX_TRACKED_PATHS) break;
        const relative = normalizeRelativePath(isPlainObject(item) ? item.path : null);
        if (relative && !out.includes(relative)) out.push(relative);
      }
      return out;
    }

    const coordinator = resolveCoordinator();
    if (!coordinator) {
      return failureEnvelope({
        code: RUNTIME_CODES.RUNTIME_TOOL_MISSING,
        message: 'direct 通道缺少 Coordinator（工具执行唯一入口）。',
        issues: [{ code: 'runtime_tool_missing' }],
      });
    }

    /**
     * X2：本轮参考图。先做**视觉能力门**（fail-closed），再解析 assetId。
     * 任何一步失败都直接返回明确错误码，**绝不降级成纯文本生成**。
     */
    const imageRequest = normalizeImageRequest(request.images);
    if (!imageRequest.ok) {
      return failureEnvelope({
        code: RUNTIME_CODES.IMAGE_INVALID,
        message: imageRequest.message,
        issues: [{ code: imageRequest.reason }],
        status: 'failed',
        stopReason: 'image_invalid',
      });
    }
    if (imageRequest.assetIds.length > 0) {
      if (Array.isArray(request.messages) && request.messages.length > 0) {
        return failureEnvelope({
          code: RUNTIME_CODES.PAYLOAD_INVALID,
          message: '参考图只能随 utterance 发送，不能与自定义 messages 混用。',
          issues: [{ code: 'images_with_messages' }],
        });
      }
      if (typeof request.utterance !== 'string' || request.utterance.trim() === '') {
        return failureEnvelope({
          code: RUNTIME_CODES.PAYLOAD_INVALID,
          message: '发送参考图时必须同时给出用户指令。',
          issues: [{ code: 'images_without_utterance' }],
        });
      }
      const vision = resolveVisionSupport({
        vision: request.vision === true || request.vision === false ? request.vision : visionSetting,
        modelDescribe: typeof modelChat.describe === 'function' ? modelChat.describe() : {},
      });
      if (!vision.ok) {
        return failureEnvelope({
          code: RUNTIME_CODES.VISION_UNAVAILABLE,
          message: vision.error.message,
          issues: [{ code: vision.error.reason, nextAction: 'attach-vision-model' }],
          status: 'needs_input',
          stopReason: 'vision_unavailable',
        });
      }
      progress('image', 'running');
      try {
        const resolved = resolveImages({
          projectId: context.projectId,
          assetIds: imageRequest.assetIds,
          limits: request.imageLimits,
        });
        images = Array.isArray(resolved.images) ? resolved.images : [];
        imageMeta = Array.isArray(resolved.meta) ? resolved.meta : [];
      } catch (error) {
        progress('image', 'failed', (error && error.code) || RUNTIME_CODES.IMAGE_INVALID);
        return failureEnvelope({
          code: (error && error.code) || RUNTIME_CODES.IMAGE_INVALID,
          message: (error && error.message) || '图片不可用。',
          issues: [{ code: (error && error.reason) || 'image_invalid' }],
          status: 'needs_input',
          stopReason: 'image_invalid',
        });
      }
      imageEvidence = classifyImageEvidence({ images, utterance: request.utterance });
      progress('image', 'succeeded', imageMeta.map((item) => item.assetId).join(','));
    }

    const messages = [];
    if (Array.isArray(request.messages) && request.messages.length > 0) {
      messages.push(...request.messages);
    } else {
      messages.push({ role: 'system', content: systemPrompt });
      if (typeof request.utterance === 'string' && request.utterance.trim()) {
        let userContent = request.utterance;
        if (images.length > 0) {
          try {
            userContent = buildMultimodalContent({
              utterance: request.utterance,
              images,
              limits: { maxImages: MAX_IMAGES_PER_TURN },
            });
            // 通道口径（model-credentials 规范器）是唯一权威：不接受就当场报图片错，而不是把图丢掉。
            assertChannelAccepts([{ role: 'user', content: userContent }]);
          } catch (error) {
            progress('image', 'failed', (error && error.code) || RUNTIME_CODES.IMAGE_INVALID);
            return failureEnvelope({
              code: (error && error.code) || RUNTIME_CODES.IMAGE_INVALID,
              message: (error && error.message) || '图片无法作为多模态消息发送。',
              issues: [{ code: (error && error.reason) || 'image_invalid' }],
              status: 'needs_input',
              stopReason: 'image_invalid',
            });
          }
        }
        messages.push({ role: 'user', content: userContent });
      }
    }
    if (!messages.some((message) => message && message.role === 'user')) {
      return failureEnvelope({
        code: RUNTIME_CODES.PAYLOAD_INVALID,
        message: 'direct 回合缺少用户消息。',
        issues: [{ code: 'utterance_missing' }],
      });
    }

    const tools = buildToolDefinitions(request.tools);

    /**
     * W01：模型通道未接线时**在调用前**就如实失败（零上游调用、零候选写入），
     * 而不是把“没有密钥”包成 AGENT_TXN_ABORTED 让用户以为上游坏了。
     * 顺序刻意排在图片/消息校验之后：输入本身不合法时优先报输入错（IMAGE_INVALID / PAYLOAD_INVALID）。
     */
    const channel = modelChannelState();
    if (!channel.wired) {
      progress('model', 'failed', channel.reason);
      return failureEnvelope({
        code: RUNTIME_CODES.RUNTIME_TOOL_MISSING,
        message: 'direct 通道未接线模型通道（缺少模型凭据），请先在设置里配置模型密钥。',
        issues: [{ code: channel.reason || 'model_channel_not_wired', nextAction: 'configure-model-credentials' }],
        status: 'needs_input',
        stopReason: 'runtime_tool_missing',
        nextAction: 'configure-model-credentials',
      });
    }
    const signatureCounts = new Map();
    const deadline = startedAt + limits.maxWallClockMs;

    let modelCalls = 0;
    let toolCallCount = 0;
    let reply = '';
    let modelName = '';
    let status = null;
    let stopReason = null;
    let timedOut = false;
    let nudged = false;
    let effectiveMaxTokens = null;
    let promptTokens = 0;
    let completionTokens = 0;
    /**
     * §14.13-3（F3）顺序契约的运行时闸门：
     * 一旦 Coordinator 报过 AGENT_EVIDENCE_STALE，`submit_candidate` 在**重跑检查成功之前**一律本地拒绝
     * （不触达 Coordinator），并把 nextAction 明确回填给模型；连续两次无视 → 终止本轮并保留原始码。
     */
    let evidenceStale = false;
    let staleRejections = 0;
    const WRITE_TOOLS = new Set(WRITE_TOOL_NAMES);
    const RECHECK_TOOLS = new Set(RECHECK_TOOL_NAMES);
    /** 只读类工具：只用于影响摘要里的 readCalls 计数，不参与任何门禁。 */
    const READ_TOOL_NAMES = new Set([
      'get_context', 'list_files', 'read_file', 'search_files', 'get_diff', 'read_verification',
    ]);

    const cancelAtStart = await cancellationOf(context, signal, coordinator);
    if (cancelAtStart) return cancelledResult(cancelAtStart, {});

    progress('edit', 'running');

    try {
      while (modelCalls < limits.maxModelCalls) {
        const cancelled = await cancellationOf(context, signal, coordinator);
        if (cancelled) return cancelledResult(cancelled, { modelCalls, steps, toolTraces, images: imageMeta, imageEvidence });
        if (clock() >= deadline) {
          timedOut = true;
          break;
        }

        modelCalls += 1;
        const step = modelCalls;
        const stepStartedAt = clock();
        let completion;
        try {
          completion = await modelChat.chat({
            messages: messages.slice(),
            tools,
            maxTokens,
            profile: request.profile === 'chat' ? 'chat' : 'direct-edit',
            timeoutMs: request.timeoutMs,
            model: request.model,
            signal,
          });
        } catch (error) {
          const cancelledMid = await cancellationOf(context, signal, coordinator);
          if (cancelledMid) return cancelledResult(cancelledMid, { modelCalls, steps, toolTraces, images: imageMeta, imageEvidence });
          // W01：凭据层明确“未配置密钥” → 能力缺失（AGENT_RUNTIME_TOOL_MISSING + 下一步配置密钥），
          // 不是事务失败；网络/超时/上游 5xx 仍然走 AGENT_TXN_ABORTED 并保留真实 trace（W02 不变）。
          if (isModelCredentialMissing(error)) {
            return failureEnvelope({
              code: RUNTIME_CODES.RUNTIME_TOOL_MISSING,
              message: 'direct 通道未配置模型凭据，请先在设置里配置模型密钥。',
              issues: [{ code: 'model_channel_not_wired', nextAction: 'configure-model-credentials' }],
              status: 'needs_input',
              stopReason: 'runtime_tool_missing',
              nextAction: 'configure-model-credentials',
              modelCalls,
              toolCalls: toolTraces,
              steps,
            });
          }
          // 失败保留真实 code/message 与 trace 摘要，但 message 脱敏（可能含请求体片段/路径/Key）。
          return failureEnvelope({
            code: RUNTIME_CODES.TXN_ABORTED,
            message: (error && error.message) || '模型调用失败。',
            issues: [{ code: 'model_call_failed', step }],
            modelCalls,
            toolCalls: toolTraces,
            steps,
          });
        }

        // 迟到结果：调用返回时已被取消 → 丢弃，不入库、不执行工具。
        const cancelledLate = await cancellationOf(context, signal, coordinator);
        if (cancelledLate) return cancelledResult(cancelledLate, { modelCalls, steps, toolTraces, images: imageMeta, imageEvidence });

        if (completion.model) modelName = completion.model;
        if (Number.isInteger(completion.maxTokens)) effectiveMaxTokens = completion.maxTokens;
        if (completion.usage) {
          promptTokens += Number.isInteger(completion.usage.promptTokens) ? completion.usage.promptTokens : 0;
          completionTokens += Number.isInteger(completion.usage.completionTokens) ? completion.usage.completionTokens : 0;
        }

        const calls = Array.isArray(completion.toolCalls) ? completion.toolCalls : [];
        const finishReason = typeof completion.finishReason === 'string' ? completion.finishReason : '';
        const stepTrace = {
          step,
          model: modelName,
          finishReason,
          latencyMs: Math.max(0, clock() - stepStartedAt),
          hasToolCalls: calls.length > 0,
          toolCallCount: calls.length,
          promptTokens: Number.isInteger(completion.usage?.promptTokens) ? completion.usage.promptTokens : 0,
          completionTokens: Number.isInteger(completion.usage?.completionTokens) ? completion.usage.completionTokens : 0,
          truncated: completion.truncated === true || finishReason === 'length',
          ...(completion.finishReasonMissing ? { note: 'finish_reason_missing' } : {}),
        };

        // §14.7：截断（含“空正文 + finish_reason=length”）→ 立刻停，本批工具一个都不执行。
        if (stepTrace.truncated) {
          steps.push(stepTrace);
          progress('edit', 'failed', 'output_truncated');
          return failureEnvelope({
            code: RUNTIME_CODES.OUTPUT_TRUNCATED,
            message: '模型输出被截断（finish_reason=length），本批工具未执行；可以缩小目标后定向重试。',
            issues: [{ code: 'output_truncated', step }],
            status: 'output_truncated',
            stopReason: 'output_truncated',
            modelCalls,
            toolCalls: toolTraces,
            steps,
            data: { retryable: true, maxTokens: effectiveMaxTokens },
          });
        }

        steps.push(stepTrace);

        const assistantText = typeof completion.content === 'string' ? completion.content : '';
        const assistantMessage = {
          role: 'assistant',
          content: assistantText.length > 0 ? assistantText : null,
          ...(calls.length > 0
            ? {
              tool_calls: calls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments },
              })),
            }
            : {}),
        };
        messages.push(assistantMessage);

        // 1) 没有工具调用 → 收尾（空正文时给一次提示，与服务端同语义）。
        if (calls.length === 0) {
          const text = assistantText.trim();
          if (text.length === 0) {
            if (!nudged) {
              nudged = true;
              stepTrace.note = 'empty_reply_nudge';
              messages.push({ role: 'user', content: EMPTY_REPLY_NUDGE });
              continue;
            }
            status = 'completed';
            stopReason = 'empty_reply';
            break;
          }
          reply = truncateText(text, limits.maxReplyCharacters);
          status = 'completed';
          stopReason = 'final_answer';
          break;
        }

        // 2) 工具名准入（平台专用名/未知名 → 立刻失败，不触达 Coordinator、不再发起上游调用）。
        for (const call of calls) {
          const verdict = classifyModelToolName(call.name);
          if (!verdict.ok) {
            return failureEnvelope({
              code: verdict.code,
              message: verdict.message,
              issues: [{ code: 'tool_not_allowed', step, tool: typeof call.name === 'string' ? call.name.slice(0, 64) : '' }],
              modelCalls,
              toolCalls: toolTraces,
              steps,
            });
          }
        }

        // 3) 工具次数预算。
        if (toolCallCount + calls.length > limits.maxToolCalls) {
          status = 'limit_reached';
          stopReason = 'max_tool_calls';
          break;
        }

        // 4) loop detection：同一工具 + 同一参数出现 3 次即终止。
        let repeated = false;
        for (const call of calls) {
          const signature = String(call.name) + '\u0000' + canonicalJsonText(call.arguments);
          const next = (signatureCounts.get(signature) || 0) + 1;
          signatureCounts.set(signature, next);
          if (next >= limits.loopSignatureLimit) repeated = true;
        }
        if (repeated) {
          status = 'limit_reached';
          stopReason = 'loop_detected';
          break;
        }

        // 5) 执行本批工具：唯一入口 Coordinator.invokeTool。
        toolCallCount += calls.length;
        for (const call of calls) {
          const cancelledBeforeTool = await cancellationOf(context, signal, coordinator);
          if (cancelledBeforeTool) return cancelledResult(cancelledBeforeTool, { modelCalls, steps, toolTraces, images: imageMeta, imageEvidence });

          const parsed = parseToolArguments(call.arguments);
          const toolStartedAt = clock();

          // §14.13-3：证据已陈旧且还没重跑检查 → 本地拒绝 submit，不触达 Coordinator、不改证据。
          if (evidenceStale && call.name === 'submit_candidate' && parsed.ok) {
            staleRejections += 1;
            const blocked = {
              ok: false,
              code: RUNTIME_CODES.EVIDENCE_STALE,
              message: '证据已陈旧（AGENT_EVIDENCE_STALE / ' + EVIDENCE_STALE_ISSUE + '）：必须先按 nextAction="'
                + NEXT_ACTION_RERUN_CHECKS + '" 重跑检查（run_check），不得重复 submit，也不得修改证据。',
              nextAction: NEXT_ACTION_RERUN_CHECKS,
              issues: [{ code: EVIDENCE_STALE_ISSUE }],
            };
            const body = toolResultContent(blocked, limits.maxToolResultBytes);
            messages.push({ role: 'tool', tool_call_id: call.id, content: body.text });
            toolTraces.push({
              callId: call.id,
              name: call.name,
              ok: false,
              errorCode: RUNTIME_CODES.EVIDENCE_STALE,
              latencyMs: Math.max(0, clock() - toolStartedAt),
              attempts: 1,
              inputBytes: textBytes(typeof call.arguments === 'string' ? call.arguments : ''),
              outputBytes: textBytes(body.text),
              truncated: body.truncated,
              note: 'blocked_by_order_contract',
            });
            if (staleRejections >= 2) {
              return failureEnvelope({
                code: RUNTIME_CODES.EVIDENCE_STALE,
                message: '模型未按 nextAction="' + NEXT_ACTION_RERUN_CHECKS + '" 重跑检查就重复 submit，已终止本轮。',
                issues: [{ code: EVIDENCE_STALE_ISSUE, nextAction: NEXT_ACTION_RERUN_CHECKS }],
                modelCalls,
                toolCalls: toolTraces,
                steps,
              });
            }
            continue;
          }

          let envelope;
          if (!parsed.ok) {
            envelope = { ok: false, code: RUNTIME_CODES.ARGUMENT_INVALID, message: parsed.message };
          } else {
            envelope = await coordinator.invokeTool({
              projectId: context.projectId,
              runId: context.runId,
              turnId: context.turnId,
              attemptId: context.attemptId,
              tool: call.name,
              args: parsed.args,
            });
          }

          const cancelledAfterTool = await cancellationOf(context, signal, coordinator);
          if (cancelledAfterTool) {
            // 迟到工具结果：不入库、不回填给模型。
            return cancelledResult(cancelledAfterTool, { modelCalls, steps, toolTraces, images: imageMeta, imageEvidence });
          }

          const ok = Boolean(envelope && envelope.ok === true);
          /**
           * E1/E2 影响摘要：只认**成功**的写入/检查（UI 与验证器据此判断“本轮到底改了什么”，
           * 与模型 reply 无关，符合 X9）。路径只做相对化 + 有界，绝不进 trace。
           */
          if (ok) {
            effects.okToolCalls += 1;
            if (call.name === 'write_files') effects.writeCalls += 1;
            else if (call.name === 'delete_files') effects.deleteCalls += 1;
            else if (call.name === 'run_check') effects.checkCalls += 1;
            else if (call.name === 'submit_candidate') effects.submitCalls += 1;
            else if (READ_TOOL_NAMES.has(call.name)) effects.readCalls += 1;
          }
          if (ok && WRITE_TOOLS.has(call.name)) {
            for (const relative of pathsOfToolArgs(call.name, parsed.ok ? parsed.args : {})) {
              if (changedPaths.size < MAX_TRACKED_PATHS) changedPaths.add(relative);
            }
          }
          // 写入成功 → 提醒模型证据已失效；其余情况不加解读。
          const note = ok && WRITE_TOOLS.has(call.name)
            ? '写入已生效：既有检查证据失效，必须先重新派生 bundle 并重跑 source.check / composer.dry-run / mini/output，再 submit。'
            : undefined;
          const body = toolResultContent(envelope, limits.maxToolResultBytes, { note });
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: body.text,
          });
          toolTraces.push({
            callId: call.id,
            name: call.name,
            ok,
            ...(ok ? {} : { errorCode: typeof envelope?.code === 'string' ? envelope.code : RUNTIME_CODES.TXN_ABORTED }),
            latencyMs: Math.max(0, clock() - toolStartedAt),
            attempts: 1,
            inputBytes: textBytes(typeof call.arguments === 'string' ? call.arguments : ''),
            outputBytes: textBytes(body.text),
            truncated: body.truncated,
          });

          if (envelope && envelope.code === RUNTIME_CODES.CANCELLED) {
            return cancelledResult(
              { code: RUNTIME_CODES.CANCELLED, message: envelope.message || 'run 已取消' },
              { modelCalls, steps, toolTraces, images: imageMeta, imageEvidence },
            );
          }
          // 已提交/只读 attempt：整轮立刻停，不再让模型继续试写。
          if (!ok && envelope && envelope.code === RUNTIME_CODES.ATTEMPT_IMMUTABLE) {
            return failureEnvelope({
              code: RUNTIME_CODES.ATTEMPT_IMMUTABLE,
              message: envelope.message || '该 attempt 已提交/已采用，只读',
              issues: [{ code: 'attempt_immutable', step }],
              modelCalls,
              toolCalls: toolTraces,
              steps,
            });
          }
          // §14.13-3：观察证据陈旧 → 上闸；重跑检查成功 → 解锁。
          if (!ok && envelope && envelope.code === RUNTIME_CODES.EVIDENCE_STALE) {
            evidenceStale = true;
          }
          if (ok && RECHECK_TOOLS.has(call.name)) {
            evidenceStale = false;
            staleRejections = 0;
          }
        }
      }

      if (status === null) {
        status = 'limit_reached';
        stopReason = timedOut || clock() >= deadline ? 'time_limit' : 'max_model_calls';
      }
    } finally {
      progress('done', status === 'completed' ? 'succeeded' : 'failed');
    }

    const truncatedSteps = steps.some((step) => step.truncated);
    const stopReasonFinal = STOP_REASONS.includes(stopReason) ? stopReason : 'final_answer';
    /**
     * E1/E2 影响摘要（只来自成功工具调用的参数与 envelope，不读 reply，符合 X9）：
     * - changedFiles / componentImpact / pageImpact：本轮真的改了哪些相对路径 / 组件内部 / 页面内部；
     * - requiredAreas / missingAreas：**页面侧与组件侧并列核对**（t7-F2）——
     *   视觉类请求要求 pages/<页>/** 与 components/product-card/** 都至少一处真实变化；
     *   missingAreas 会同时报出未命中的页面项（如 'pages/menu'）与组件项，不再只核对组件侧；
     * - areaChecks：逐区命中明细（kind/id/hit/files），供 UI 与验证器量化“页面+组件都要变”；
     * - degraded：非 completed，或 direct-edit 回合一个文件都没改成，或仍有必改区域没命中。
     */
    const changedFiles = Array.from(changedPaths).sort().slice(0, MAX_TRACKED_PATHS);
    const componentImpact = summarizeComponentImpact(changedFiles);
    const pageImpact = summarizePageImpact(changedFiles);
    const areaChecks = evaluateAreaHits({ areas: requiredAreas, changedFiles });
    const missingAreas = missingAreasOf(requiredAreas, changedFiles);
    const missingPageAreas = missingAreas.filter((area) => area.startsWith(PAGE_PREFIX));
    const missingComponentAreas = missingAreas.filter((area) => area.startsWith(COMPONENT_PREFIX));
    const pageHit = pageImpact.length > 0;
    const componentHit = componentImpact.length > 0;
    const wroteAnything = changedFiles.length > 0 && (effects.writeCalls > 0 || effects.deleteCalls > 0);
    const degraded = status !== 'completed' || reply.length === 0
      || (profileIsEdit && !wroteAnything) || missingAreas.length > 0;
    return {
      ok: true,
      data: {
        status,
        stopReason: stopReasonFinal,
        reply,
        modelCalls,
        toolCalls: toolTraces,
        steps,
        usage: { promptTokens, completionTokens },
        model: modelName,
        truncated: truncatedSteps,
        degraded,
        latencyMs: Math.max(0, clock() - startedAt),
        maxTokens: effectiveMaxTokens,
        // X2：只报元数据（assetId/mime/bytes/sha256），**data URL 绝不进结果/trace**。
        images: imageMeta,
        multimodal: images.length > 0,
        imageEvidence: imageEvidence.kind,
        // E1/E2：本轮真实影响（相对路径有界）；组件/页面影响供 UI 做“影响”面板。
        effects,
        changed: wroteAnything,
        changedFiles,
        componentImpact,
        pageImpact,
        pageHit,
        componentHit,
        areaChecks,
        requiredAreas,
        missingAreas,
        missingPageAreas,
        missingComponentAreas,
      },
      issues: [],
    };
  }

  return {
    invoke: async (input) => {
      const payload = isPlainObject(input) ? input : {};
      return runTurn({ context: payload.context, request: payload.request });
    },
    runTurn,
    describe: () => {
      /**
       * `ready`（W01）：本 Runtime **现在能不能跑一轮真实的 direct 回合**——只读自检，供 UI/验证器判断，
       * 不用猜。语义与旧 direct 适配器同口径：
       *   ready = hasCoordinator && hasTransport
       *   - hasCoordinator：`coordinator` 可解析（工具执行唯一入口在场）；
       *   - hasTransport：模型通道已接线（`modelChat.chat` 存在，且 `modelChat.describe().wired !== false`）；
       * 未接线/无凭据 → `ready:false`，并且 `runTurn/invoke` 会在**发起上游调用前**返回
       * `AGENT_RUNTIME_TOOL_MISSING`（零上游调用、零候选写入），而不是包成 `AGENT_TXN_ABORTED`。
       * 字段只含布尔与稳定短码，绝不回密钥、baseUrl 或任何本机路径。
       */
      const channel = modelChannelState();
      const hasCoordinator = Boolean(resolveCoordinator());
      return {
        transport: 'direct',
        ready: hasCoordinator && channel.wired,
        hasCoordinator,
        hasTransport: channel.wired,
        defaultTransport: Boolean(opts.credentials && typeof opts.credentials.chat === 'function'),
        // 未 ready 时的稳定原因码（null 表示已就绪）：model_chat_missing / model_channel_not_wired / coordinator_missing
        notReadyReason: hasCoordinator && channel.wired
          ? null
          : (channel.wired ? 'coordinator_missing' : (channel.reason || 'model_channel_not_wired')),
        available: hasCoordinator,
        maxTokens: { default: MAX_TOKENS.directEditDefault, max: MAX_TOKENS.directEditMax },
        toolNames: buildToolDefinitions().map((tool) => tool.function.name),
        limits: { ...baseLimits },
        model: modelChat.describe ? modelChat.describe() : { transport: 'direct', wired: true },
        // §14.13-3：顺序契约与停止条件也在这里对外可查（工具说明里同一份文本）。
        orderContract: {
          sequence: ORDER_CONTRACT,
          writeInvalidatesEvidence: true,
          staleEvidenceIssue: EVIDENCE_STALE_ISSUE,
          staleEvidenceNextAction: NEXT_ACTION_RERUN_CHECKS,
          recheckTools: RECHECK_TOOL_NAMES.slice(),
        },
        stopConditions: [
          'final_answer', 'empty_reply', 'max_model_calls', 'max_tool_calls', 'loop_detected', 'time_limit',
          'aborted', 'output_truncated', 'evidence_stale_after_repeated_submit',
          'vision_unavailable', 'image_invalid', 'runtime_tool_missing',
        ],
        // X2：图片能力口径（图片只进调用内存，不落盘）。
        images: {
          transport: 'inline-data-url',
          maxImagesPerTurn: MAX_IMAGES_PER_TURN,
          mimes: ['image/png', 'image/jpeg', 'image/webp'],
          acceptsOnlyAssetId: true,
          vision: visionSetting,
          visionSupported: resolveVisionSupport({
            vision: visionSetting,
            modelDescribe: typeof modelChat.describe === 'function' ? modelChat.describe() : {},
          }).ok,
        },
        // E1/E2：编辑策略与系统提示词同一份事实（真实源码必读、组件内部必改、门禁不得删除、L1/L2 分层）。
        editor: describeEditorPolicy(opts.targetPage),
        // §7：失败体形状（UI 只写一套分支即可）。
        failureShape: {
          fields: ['code', 'message', 'data.status', 'data.stopReason', 'data.images', 'data.multimodal', 'data.imageEvidence', 'data.toolCalls', 'data.steps'],
          messageRedaction: ['api-key', 'image-data-url', 'base64', 'absolute-path'],
        },
      };
    },
  };
}

/**
 * X9：本地证据 → 状态词。`adopted / verified / exported` **只能**由证据决定，
 * 绝不从模型 reply 里读（因此本函数不接收 reply）。
 */
function deriveStatusFromEvidence(evidence) {
  const source = isPlainObject(evidence) ? evidence : {};
  const status = typeof source.status === 'string' ? source.status : 'NOT_RUN';
  return {
    adopted: source.adopted === true,
    verified: status === 'PASS',
    exported: source.exported === true,
    status: ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(status) ? status : 'NOT_RUN',
  };
}

module.exports = {
  createDirectWorkspaceRuntime,
  deriveStatusFromEvidence,
  DEFAULT_SYSTEM_PROMPT,
  ORDER_CONTRACT,
  canonicalJsonText,
  parseToolArguments,
  toolResultContent,
};
