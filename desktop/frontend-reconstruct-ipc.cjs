'use strict';

/**
 * P4：候选前端的受信 IPC（Electron 主进程侧）。
 *
 * 只给渲染进程 8 个命令式语义入口 + 1 个进度订阅：
 *   frontend:analyze / build-candidate / validate-candidate / verify-candidate /
 *   adopt-candidate / discard-candidate / cancel-run，进度走 `frontend:progress` 事件。
 *
 * 安全边界（改动必须保持）：
 * 1. 只接受可信 sender（复用 composer-ipc 的 file:// 与本地开发地址白名单），
 *    不接受渲染进程传入的任意路径、命令、脚本或模块名。
 * 2. 每项目单任务串行：同一 projectId 同时只允许一个长任务，第二次返回 FRONTEND_BUSY；
 *    全局最多 2 个在途任务，避免 IPC 变成并发放大器。
 * 3. 取消按 runId 生效：只置本次任务的 signal，绝不误杀别的项目/别的 run。
 * 4. payload 有界：整体体积、图片字节、base64 长度、utterance、草稿体积、页数都设上限，
 *    未知键直接拒绝（避免把渲染进程的任意数据混进本地执行模块）。
 * 5. 写操作（build/adopt/discard/verify）只允许来自**本应用创建的私有 workspace**：
 *    路径由 projectId+runId+attempt 推导，逐段 canonical 复核，attempt.json 身份必须匹配，
 *    并且要么本会话创建过，要么已在 app 自己写的 run.json 里登记；渲染进程给不了目录。
 * 6. 返回体只含有界结论与相对路径，绝不回传绝对路径、base64、原始模型响应或完整日志。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { isTrustedSender } = require('./composer-ipc.cjs');
const { createDesktopCredentialProvider } = require('./desktop-session.cjs');
const { applyAppid: defaultApplyAppid } = require('./appid-postprocess.cjs');
const defaultReconstruct = require('./frontend-reconstruct/index.cjs');
const composerDigest = require('../scripts/composer/digest.cjs');

/** 契约既有常量（版本/目标页/上限/ID 正则）只从生成模块取，不再本地复制。 */
const {
  CONTRACT_VERSION,
  TARGET_PAGES,
  LIMITS: CONTRACT_LIMITS,
  RUN_ID_PATTERN,
  PROJECT_ID_PATTERN,
  CONTROL_CHAR_NARROW_PATTERN: CONTROL_CHAR_PATTERN,
} = require('./frontend-reconstruct/contract.generated.cjs');

const IMAGE_MEDIA_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);

const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 400 * 1024;
const MAX_IMAGE_BASE64_CHARS = Math.ceil((MAX_IMAGE_BYTES / 3) * 4) + 8;
const MAX_UTTERANCE_CHARS = CONTRACT_LIMITS.maxUtteranceChars;
const MAX_TARGET_PAGES = CONTRACT_LIMITS.maxDraftPages;
const MAX_DRAFT_BYTES = 64 * 1024;
const MAX_PLAN_BYTES = 256 * 1024;
const STORE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const APPID_PATTERN = /^wx[0-9a-f]{16}$/;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_ATTEMPT_META_BYTES = 128 * 1024;
const MAX_EVIDENCE_BYTES = 512 * 1024;
const MAX_CHECKS = 12;
const MAX_ISSUES = 8;
const MAX_SCREENSHOTS = 24;
const MAX_MESSAGE_CHARS = 240;
const MAX_ACTIVE_RUNS = 2;
// 识别是「视觉模型 → 工具 → 再出结果」的多轮链路，单次视觉调用实测 3–23 秒，
// 不能再和对话共用 agentTimeoutMs（默认 30 秒，且可被用户调到 12 秒）。
//
// 桌面超时必须 **大于服务端整轮预算**：服务端 `FRONTEND_TIMEOUT_MS` /
// `maxWallClockMs` 是 120 秒（含最多 8 次模型调用、工具调用与重试退避），
// 桌面若也按 120 秒掐断，服务端还在收尾时客户端就先放弃，用户只会看到本地的
// 「识别超时」，拿不到服务端真正的失败分类（超时/限流/上游/截断）。
// 因此这里取服务端 120 秒预算 + 30 秒传输与序列化余量 = 150 秒；
// 服务端预算、maxModelCalls=8 与其它链路参数都不因桌面超时改动。
const ANALYZE_MIN_TIMEOUT_MS = 15 * 1000;
const ANALYZE_MAX_TIMEOUT_MS = 150 * 1000;
const ANALYZE_DEFAULT_TIMEOUT_MS = ANALYZE_MAX_TIMEOUT_MS;
// 只有「识别链路自身失败」才落盘；参数/图片/会话问题不制造运行记录。
// 服务端模型链路的稳定 code 也按同一口径保留，便于复盘「这次为什么没有候选」。
const ANALYZE_FAILURE_CODES = Object.freeze([
  'FRONTEND_ANALYZE_TIMEOUT',
  'FRONTEND_ANALYZE_FAILED',
  'FRONTEND_ANALYZE_UNAVAILABLE',
  'FRONTEND_ANALYZE_AUTH_REQUIRED',
  'FRONTEND_ANALYZE_RATE_LIMITED',
  'FRONTEND_MODEL_RESPONSE_INVALID',
  'FRONTEND_MODEL_CALL_LIMIT',
  'DEEPSEEK_RESPONSE_INVALID',
  'DEEPSEEK_TIMEOUT',
  'DEEPSEEK_UPSTREAM_ERROR',
  'DEEPSEEK_AUTH_FAILED',
  'DEEPSEEK_RATE_LIMITED',
]);
const PUBLIC_ANALYZE_REASONS = Object.freeze(['truncated', 'requirement_missing', 'no_questions']);
// 服务端模型链路的固定失败码 → 桌面固定中文提示。
//
// 规则（与 src/domain/frontendReconstruct.mjs 的 FRONTEND_ERROR_TEXT 同名条目一致）：
// 1. 只按 code（必要时叠加白名单 details.reason）选文案，绝不回填服务端 message、
//    路径、模型正文或 base64；
// 2. 每条都必须说明「本次没有覆盖现有项目」，且不得声称已经生成候选；
// 3. 不把「HTTP 502」这类裸状态码当成人话，状态码只进 details 供复盘。
const ANALYZE_UPSTREAM_MESSAGES = Object.freeze({
  DEEPSEEK_RESPONSE_INVALID: {
    retryable: true,
    message: '模型返回的内容无法识别（不是完整的结构化页面），本次没有覆盖现有项目。可以稍后重试。',
  },
  DEEPSEEK_TIMEOUT: {
    retryable: true,
    message: '识别时调用模型超时，这次没有拿到识别结果，本次没有覆盖现有项目。可以稍后重试。',
  },
  DEEPSEEK_UPSTREAM_ERROR: {
    retryable: true,
    message: '模型服务暂时不可用，这次没有拿到识别结果，本次没有覆盖现有项目。可以稍后重试。',
  },
  DEEPSEEK_AUTH_FAILED: {
    retryable: false,
    message: '服务端的模型凭证不可用（鉴权失败），这次没有拿到识别结果，本次没有覆盖现有项目。请检查服务端模型配置。',
  },
  DEEPSEEK_RATE_LIMITED: {
    retryable: true,
    message: '模型服务限流，这次没有拿到识别结果，本次没有覆盖现有项目。请稍等一会儿再试。',
  },
});
// 模型输出不完整的两种文案：截断（truncated）与其它不完整，都不假装有候选。
const ANALYZE_TRUNCATED_MESSAGE = '模型输出被截断，没有拿到完整的结构化页面，本次没有覆盖现有项目。可以稍后重试。';
const ANALYZE_INCOMPLETE_MESSAGE = '模型没有返回完整的结构化页面，没有生成候选，本次没有覆盖现有项目。可以稍后重试。';
const ANALYZE_CALL_LIMIT_MESSAGE = '模型调用次数已达上限，仍未拿到完整的页面草稿，本次没有覆盖现有项目。请精简目标分区后重试。';
// 候选产物的文件数/单文件/总体积上限（防御性边界，正常渲染远小于此）。
const MAX_CANDIDATE_FILES = 48;
const MAX_CANDIDATE_FILE_BYTES = 128 * 1024;
const MAX_CANDIDATE_TOTAL_BYTES = 512 * 1024;

const ATTEMPT_PATTERN = /^attempt-([1-9][0-9]{0,3})$/;
const ATTEMPT_SCHEMA_VERSION = 'frontend-attempt.v1';
const RUN_SCHEMA_VERSION = 'frontend-run.v1';
const ADOPTION_SCHEMA_VERSION = 'frontend-adoption.v1';
const DISCARD_SCHEMA_VERSION = 'frontend-discard.v1';
// B5：截图外发确认。确认只在「这张图 + 这个接收方 + 15 分钟内」有效，
// 主进程自己再校验一次，不信任渲染进程传来的状态。
const CONSENT_SCHEMA_VERSION = 'frontend-consent.v1';
const CONSENT_PURPOSE = 'frontend-reconstruct';
const CONSENT_MAX_AGE_MS = 15 * 60 * 1000;
const CONSENT_CLOCK_SKEW_MS = 60 * 1000;
const IMAGE_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const DRY_RUN_RESULT_FILE = 'frontend-dry-run.json';
const RUNTIME_WRAPPER_FILE = 'frontend-runtime.json';
const DRY_RUN_DIR_PATTERN = /^dry-run(?:-([1-9][0-9]?))?$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const CODES = Object.freeze({
  UNTRUSTED_SENDER: 'UNTRUSTED_SENDER',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  PAYLOAD_INVALID: 'FRONTEND_PAYLOAD_INVALID',
  IMAGE_INVALID: 'FRONTEND_IMAGE_INVALID',
  IMAGE_TYPE: 'FRONTEND_IMAGE_TYPE',
  IMAGE_TOO_LARGE: 'FRONTEND_IMAGE_TOO_LARGE',
  UTTERANCE_TOO_LONG: 'FRONTEND_UTTERANCE_TOO_LONG',
  TARGET_PAGES_INVALID: 'FRONTEND_TARGET_PAGES_INVALID',
  BUSY: 'FRONTEND_BUSY',
  NO_ACTIVE_RUN: 'FRONTEND_NO_ACTIVE_RUN',
  PROJECT_ID_INVALID: 'FRONTEND_PROJECT_ID_INVALID',
  RUN_ID_INVALID: 'FRONTEND_RUN_ID_INVALID',
  ATTEMPT_INVALID: 'FRONTEND_ATTEMPT_INVALID',
  WORKSPACE_NOT_OWNED: 'FRONTEND_WORKSPACE_NOT_OWNED',
  WORKSPACE_INVALID: 'FRONTEND_WORKSPACE_INVALID',
  ATTEMPT_MISSING: 'FRONTEND_ATTEMPT_MISSING',
  CANDIDATE_TOO_LARGE: 'FRONTEND_CANDIDATE_TOO_LARGE',
  VERIFICATION_MISSING: 'FRONTEND_VERIFICATION_MISSING',
  STATIC_GATES_FAILED: 'FRONTEND_STATIC_GATES_FAILED',
  PARTIAL_CONFIRM_REQUIRED: 'FRONTEND_PARTIAL_CONFIRM_REQUIRED',
  // B1：运行时证据与 FAIL 的采用门禁
  RUNTIME_FAILED: 'FRONTEND_RUNTIME_FAILED',
  RUNTIME_EVIDENCE_STALE: 'FRONTEND_RUNTIME_EVIDENCE_STALE',
  ANALYZE_FAILED: 'FRONTEND_ANALYZE_FAILED',
  ANALYZE_TIMEOUT: 'FRONTEND_ANALYZE_TIMEOUT',
  ANALYZE_UNAVAILABLE: 'FRONTEND_ANALYZE_UNAVAILABLE',
  // B2：会话问题与模型不可用必须分开说，401 不能伪装成「模型挂了」。
  ANALYZE_AUTH_REQUIRED: 'FRONTEND_ANALYZE_AUTH_REQUIRED',
  ANALYZE_RATE_LIMITED: 'FRONTEND_ANALYZE_RATE_LIMITED',
  CONTRACT_MISMATCH: 'FRONTEND_CONTRACT_MISMATCH',
  CANCELLED: 'FRONTEND_CANCELLED',
  BUILD_FAILED: 'FRONTEND_BUILD_FAILED',
  VERIFY_FAILED: 'FRONTEND_VERIFY_FAILED',
  APPID_WRITE_FAILED: 'FRONTEND_APPID_WRITE_FAILED',
  ADOPT_FAILED: 'FRONTEND_ADOPT_FAILED',
  DISCARD_FAILED: 'FRONTEND_DISCARD_FAILED',
  // B5：截图外发确认
  CONSENT_REQUIRED: 'FRONTEND_CONSENT_REQUIRED',
  CONSENT_EXPIRED: 'FRONTEND_CONSENT_EXPIRED',
  CONSENT_SCOPE_MISMATCH: 'FRONTEND_CONSENT_SCOPE_MISMATCH',
  CONSENT_UNRECORDED: 'FRONTEND_CONSENT_UNRECORDED',
  // T3：编辑—验证循环（通道默认不注册，需主进程显式开启 code-loop 运行时）
  CODE_LOOP_UNAVAILABLE: 'FRONTEND_CODE_LOOP_UNAVAILABLE',
  CODE_LOOP_FAILED: 'FRONTEND_CODE_LOOP_FAILED',
});

const STAGE_LABELS = Object.freeze({
  analyze: '识别截图与能力覆盖',
  materialize: '准备私有候选工作区',
  validate: '校验草稿与能力事实',
  render: '生成候选页面',
  workspace: '准备私有工作区',
  write: '写入候选与 overlay',
  verify: '校验 overlay 注册表',
  commit: '提交候选 attempt',
  compose: 'Composer P0–P6 校验',
  'mini-check': '小程序静态校验',
  consistency: '产物一致性检查',
  observable: '可观察项对照',
  done: '完成',
  // T3：编辑—验证循环用的阶段（沿用渲染进程既有 stage 白名单里的名字）
  plan: '编排编辑轮次',
  edit: '应用代码补丁',
  wechat: '微信真实运行验证',
});

const RUNTIME_PASS = 'PASS';
const RUNTIME_STATUSES = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN']);

const ALLOWED_KEYS = Object.freeze({
  'frontend:analyze': Object.freeze([
    'runId', 'projectId', 'requestId', 'utterance', 'image', 'targetPages', 'current', 'client', 'contractVersion',
    'consent',
  ]),
  'frontend:build-candidate': Object.freeze(['projectId', 'runId', 'draft', 'plan', 'storeId', 'backendVersions', 'requestId', 'revision']),
  'frontend:validate-candidate': Object.freeze(['projectId', 'runId', 'attempt']),
  'frontend:restore-candidate': Object.freeze(['projectId', 'runId', 'attempt']),
  'frontend:verify-candidate': Object.freeze(['projectId', 'runId', 'attempt', 'appId', 'timeoutMs']),
  'frontend:adopt-candidate': Object.freeze(['projectId', 'runId', 'attempt', 'partialConfirmed', 'requestId', 'revision', 'candidateId']),
  'frontend:discard-candidate': Object.freeze(['projectId', 'runId', 'attempt']),
  'frontend:cancel-run': Object.freeze(['projectId', 'runId']),
  // T3：编辑—验证循环（渲染进程只能给 id、目标页、可选的参考图与已确认的补充要求）
  'frontend:run-code-loop': Object.freeze([
    'projectId', 'runId', 'attempt', 'mode', 'targetPages', 'image', 'instructions', 'maxRounds', 'wallClockMs',
    // 2026-12-07 用户要求：先看 AI 写出来的结果，暂不跑 dryRun/微信验证/可观察项对照。
    // 可选布尔，缺省 false（默认行为完全不变）。开启时终态如实为 NOT_RUN，绝不写 PASS。
    'revision',
    'previewOnly',
  ]),
});

function ok(extra) {
  return { ok: true, ...(extra || {}) };
}

function fail(code, message, details) {
  return { ok: false, code, message: bounded(message || code, MAX_MESSAGE_CHARS), details: details || null };
}

function bounded(value, limit) {
  const text = typeof value === 'string' ? value : '';
  const compact = text.replace(CONTROL_CHAR_PATTERN, ' ').replace(/\s+/g, ' ').trim();
  return compact.length > limit ? compact.slice(0, limit) : compact;
}

function normalizeScreenshots(value) {
  return (Array.isArray(value) ? value : [])
    .slice(0, MAX_SCREENSHOTS)
    .map((shot) => {
      const direct = bounded(shot && shot.name, 120) || bounded(shot && shot.path, 120);
      const name = (direct || path.basename(bounded(shot && shot.file, 240))).replace(/\\/g, '/');
      return {
        name,
        bytes: Number.isFinite(shot && shot.bytes) && shot.bytes >= 0 ? shot.bytes : 0,
      };
    })
    .filter((shot) => shot.name
      && !path.isAbsolute(shot.name)
      && !/^[A-Za-z]:/.test(shot.name)
      && !shot.name.split('/').includes('..'));
}

function normalizeRuntimePages(value) {
  return (Array.isArray(value) ? value : []).slice(0, 24).map((page) => ({
    route: bounded(page && page.route, 80),
    label: bounded(page && page.label, 40),
    status: bounded(page && page.status, 12),
  }));
}

function normalizeRuntimeInteractions(value) {
  return (Array.isArray(value) ? value : []).slice(0, 32).map((item) => ({
    label: bounded(item && item.label, 60),
    status: bounded(item && item.status, 12),
    critical: !(item && item.critical === false),
    detail: bounded(item && item.detail, MAX_MESSAGE_CHARS),
  }));
}

function boundedDetail(error) {
  if (!error) return 'UNKNOWN';
  const code = error.code && /^[A-Z0-9_]+$/.test(String(error.code)) ? String(error.code) : 'ERROR';
  return bounded(code + ':' + (error.message || ''), 120);
}

function payloadBytes(payload) {
  try {
    return Buffer.byteLength(JSON.stringify(payload), 'utf8');
  } catch (error) {
    return Number.MAX_SAFE_INTEGER;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJsonBounded(file, limit) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    return { ok: false, code: 'ENOENT', message: '文件不存在' };
  }
  if (!stat.isFile() || stat.size > limit) {
    return { ok: false, code: 'TOO_LARGE', message: '文件体积超过上限或不是普通文件' };
  }
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { ok: false, code: 'INVALID', message: 'JSON 无法解析' };
  }
}

function checkUnknownKeys(payload, allowed) {
  const keys = Object.keys(payload || {});
  const unknown = keys.filter((key) => !allowed.includes(key));
  return unknown;
}

function acquireSlot(state, event, projectId, runId) {
  if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
    return { error: fail(CODES.PROJECT_ID_INVALID, 'projectId 非法：只允许字母数字与 ._-') };
  }
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    return { error: fail(CODES.RUN_ID_INVALID, 'runId 非法：必须是 frun- 开头的受控 id') };
  }
  if (state.activeByProject.has(projectId)) {
    return { error: fail(CODES.BUSY, '这个项目已有候选前端任务在运行，请等它结束或先取消') };
  }
  if (state.activeByRun.has(runId)) {
    return { error: fail(CODES.BUSY, '这个 runId 已有任务在运行') };
  }
  if (state.activeByRun.size >= MAX_ACTIVE_RUNS) {
    return { error: fail(CODES.BUSY, '同时运行的候选前端任务已达上限（2 个）') };
  }
  const session = {
    projectId,
    runId,
    signal: { cancelled: false, aborted: false },
    controller: new AbortController(),
    startedAt: state.now(),
    stage: null,
    lastEmitAt: 0,
    event,
  };
  state.activeByProject.set(projectId, session);
  state.activeByRun.set(runId, session);
  return { session };
}

function releaseSlot(state, session) {
  if (!session) return;
  if (state.activeByProject.get(session.projectId) === session) state.activeByProject.delete(session.projectId);
  if (state.activeByRun.get(session.runId) === session) state.activeByRun.delete(session.runId);
}

function emitProgress(state, session, stage, attempt) {
  if (!session) return;
  const label = STAGE_LABELS[stage] || bounded(stage, 60);
  const now = state.now();
  if (session.stage === stage && now - session.lastEmitAt < 250) return;
  session.stage = stage;
  session.lastEmitAt = now;
  const payload = {
    runId: session.runId,
    projectId: session.projectId,
    stage: STAGE_LABELS[stage] ? stage : 'done',
    label,
    attempt: Number.isInteger(attempt) ? attempt : null,
    at: now,
  };
  try {
    if (session.event && session.event.sender && typeof session.event.sender.send === 'function') {
      session.event.sender.send('frontend:progress', payload);
    }
  } catch (error) {
    /* 窗口已关闭：进度丢一条不影响任务本身 */
  }
}

function cancelSession(state, session) {
  session.signal.cancelled = true;
  session.signal.aborted = true;
  try {
    if (session.controller && typeof session.controller.abort === 'function') session.controller.abort();
  } catch (error) {
    /* 取消失败仍会由 signal 轮询兜住 */
  }
  state.lastCancelAt = state.now();
}

// ---------------------------------------------------------------------------
// 私有 workspace 解析（渲染进程只能给 id，给不了目录）
// ---------------------------------------------------------------------------

function resolveAttempt(state, payload) {
  const projectId = payload && payload.projectId;
  const runId = payload && payload.runId;
  const attempt = payload && payload.attempt;
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 9999) {
    return { error: fail(CODES.ATTEMPT_INVALID, 'attempt 必须是 1–9999 的整数') };
  }
  const paths = state.workspace.workspacePaths({ userDataDir: state.userDataDir, projectId, runId });
  if (!paths.ok) {
    return { error: fail(CODES.WORKSPACE_INVALID, '候选工作区路径不可用：' + bounded(paths.message || paths.code, 120)) };
  }
  const attemptDir = path.join(paths.attemptsDir, `attempt-${attempt}`);
  if (!state.workspace.isInsideOrEqual(paths.attemptsDir, attemptDir)) {
    return { error: fail(CODES.WORKSPACE_INVALID, '候选目录越界') };
  }
  // 先确认存在，再谈路径是否规范：不存在的 attempt 应给「请重新构建」而不是含混的路径错误。
  if (!fs.existsSync(attemptDir)) {
    return { error: fail(CODES.ATTEMPT_MISSING, '候选 attempt 不存在，请重新构建候选') };
  }
  const audit = state.workspace.auditPath(paths.userDataDir, paths.userDataReal, attemptDir);
  if (!audit.ok) {
    return { error: fail(CODES.WORKSPACE_INVALID, '候选目录不规范（可能存在链接/越界）') };
  }
  const canonical = state.workspace.assertCanonicalDir(attemptDir);
  if (!canonical.ok) {
    return { error: fail(CODES.WORKSPACE_INVALID, '候选目录不是规范目录') };
  }
  const metaRead = readJsonBounded(path.join(attemptDir, 'attempt.json'), MAX_ATTEMPT_META_BYTES);
  if (!metaRead.ok) {
    return { error: fail(CODES.WORKSPACE_INVALID, 'attempt.json 不可用：' + metaRead.message) };
  }
  const meta = metaRead.value;
  if (!isPlainObject(meta)
    || meta.schemaVersion !== ATTEMPT_SCHEMA_VERSION
    || meta.projectId !== projectId
    || meta.runId !== runId
    || meta.attempt !== attempt
    || meta.status !== 'committed') {
    return { error: fail(CODES.WORKSPACE_INVALID, 'attempt.json 与请求的工作区身份不一致') };
  }

  // 写操作只认本应用创建的工作区：本会话创建过，或 app 自己写的 run.json 已登记。
  const key = projectId + '\u0000' + runId;
  const owned = state.ownedAttempts.get(key);
  const run = state.workspace.readRun(paths);
  const registered = Boolean(run && Array.isArray(run.attempts)
    && run.schemaVersion === RUN_SCHEMA_VERSION
    && run.projectId === projectId
    && run.runId === runId
    && run.attempts.some((entry) => entry && entry.attempt === attempt && entry.candidateId === meta.candidate.id));
  if (!(owned && owned.has(attempt)) && !registered) {
    return { error: fail(CODES.WORKSPACE_NOT_OWNED, '只能操作本应用创建的候选工作区') };
  }
  return { paths, attemptDir, attempt, meta };
}

function rememberAttempt(state, projectId, runId, attempt) {
  const key = projectId + '\u0000' + runId;
  const set = state.ownedAttempts.get(key) || new Set();
  set.add(attempt);
  state.ownedAttempts.set(key, set);
}

function attemptRelative(state, attemptDir) {
  return path.relative(state.userDataDir, attemptDir).replace(/\\/g, '/');
}

/**
 * 候选产物的文件数/单文件/总体积上限。
 *
 * 写盘的是 renderer，但边界必须由 IPC 自己守：一旦渲染层或上游 renderer
 * 退化（比如把整张 base64 写进 WXML），这里要在采用前拦住，而不是让
 * 「候选工作区」变成任意大小的写盘通道。
 */
function checkCandidateBounds(state, attemptDir, meta) {
  const files = Array.isArray(meta && meta.files) ? meta.files : [];
  if (files.length > MAX_CANDIDATE_FILES) {
    return fail(CODES.CANDIDATE_TOO_LARGE, '候选文件数超过上限（' + MAX_CANDIDATE_FILES + '），已拒绝');
  }
  const candidateRoot = path.join(attemptDir, 'candidate');
  let total = 0;
  for (const relative of files) {
    if (typeof relative !== 'string' || !relative) {
      return fail(CODES.WORKSPACE_INVALID, '候选文件清单含非法条目');
    }
    const inside = relativeInside(candidateRoot, path.resolve(candidateRoot, relative));
    if (!inside) return fail(CODES.WORKSPACE_INVALID, '候选文件清单越界');
    let stat;
    try {
      stat = fs.statSync(path.join(candidateRoot, relative));
    } catch (error) {
      return fail(CODES.WORKSPACE_INVALID, '候选文件缺失：' + bounded(relative, 120));
    }
    if (!stat.isFile()) return fail(CODES.WORKSPACE_INVALID, '候选文件不是普通文件：' + bounded(relative, 120));
    if (stat.size > MAX_CANDIDATE_FILE_BYTES) {
      return fail(CODES.CANDIDATE_TOO_LARGE, '候选单文件超过 ' + Math.round(MAX_CANDIDATE_FILE_BYTES / 1024) + ' KB，已拒绝');
    }
    total += stat.size;
  }
  if (total > MAX_CANDIDATE_TOTAL_BYTES) {
    return fail(CODES.CANDIDATE_TOO_LARGE, '候选总体积超过 ' + Math.round(MAX_CANDIDATE_TOTAL_BYTES / 1024) + ' KB，已拒绝');
  }
  return { ok: true, totalBytes: total, fileCount: files.length };
}

function relativeInside(root, target) {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/');
}

// ---------------------------------------------------------------------------
// 产物摘要与证据
// ---------------------------------------------------------------------------

function describeAttempt(meta) {
  const candidate = isPlainObject(meta.candidate) ? meta.candidate : {};
  return {
    candidateId: bounded(candidate.id, 80),
    candidateVersion: bounded(candidate.version, 24),
    attempt: Number.isInteger(meta.attempt) ? meta.attempt : null,
    status: bounded(meta.status, 24),
    pages: (Array.isArray(candidate.pages) ? candidate.pages : []).slice(0, MAX_TARGET_PAGES).map((page) => bounded(page, 24)),
    files: Array.isArray(meta.files) ? meta.files.length : null,
    digest: bounded(candidate.integrity, 80),
    degradations: (Array.isArray(meta.degradations) ? meta.degradations : []).slice(0, MAX_ISSUES).map((item) => ({
      label: bounded(item && (item.label ?? item.capability), 80),
      reason: bounded(item && item.reason, MAX_MESSAGE_CHARS),
    })),
  };
}

function normalizeChecks(checks) {
  return (Array.isArray(checks) ? checks : []).slice(0, MAX_CHECKS).map((item) => ({
    id: bounded(item && item.id, 60),
    status: ['pass', 'fail', 'not_run', 'not_checked', 'not_applicable'].includes(item && item.status) ? item.status : 'not_run',
    message: bounded(item && item.message, MAX_MESSAGE_CHARS),
  }));
}

function normalizeIssues(issues) {
  return (Array.isArray(issues) ? issues : []).slice(0, MAX_ISSUES).map((item) => ({
    code: bounded(item && item.code, 60) || CODES.BUILD_FAILED,
    path: typeof (item && item.path) === 'string' ? item.path.slice(0, 200) : null,
    field: bounded(item && item.field, 60),
    message: bounded(item && item.message, MAX_MESSAGE_CHARS),
  }));
}

/** 找到 attempt 下最新一次 dry-run 证据目录（dry-run / dry-run-2 / …）。 */
function latestDryRun(attemptDir) {
  const verificationDir = path.join(attemptDir, 'verification');
  let entries;
  try {
    entries = fs.readdirSync(verificationDir, { withFileTypes: true });
  } catch (error) {
    return { ok: false, code: CODES.VERIFICATION_MISSING, message: '还没有 dry-run 证据，请先构建候选' };
  }
  const ranked = entries
    .filter((entry) => entry.isDirectory() && DRY_RUN_DIR_PATTERN.test(entry.name))
    .map((entry) => {
      const match = DRY_RUN_DIR_PATTERN.exec(entry.name);
      return { name: entry.name, rank: match && match[1] ? Number(match[1]) : 1 };
    })
    .sort((a, b) => b.rank - a.rank);
  if (ranked.length === 0) {
    return { ok: false, code: CODES.VERIFICATION_MISSING, message: '还没有 dry-run 证据，请先构建候选' };
  }
  const dir = path.join(verificationDir, ranked[0].name);
  const read = readJsonBounded(path.join(dir, DRY_RUN_RESULT_FILE), MAX_EVIDENCE_BYTES);
  if (!read.ok) {
    return { ok: false, code: CODES.VERIFICATION_MISSING, message: 'dry-run 证据不可用：' + read.message };
  }
  return { ok: true, dir, evidence: read.value };
}

function latestRuntimeEvidence(attemptDir) {
  const dir = path.join(attemptDir, 'verification');
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return null;
  }
  const ranked = entries
    .filter((entry) => entry.isDirectory() && /^runtime(?:-([1-9][0-9]?))?$/.test(entry.name))
    .map((entry) => ({ name: entry.name, rank: Number((/^runtime-([1-9][0-9]?)$/.exec(entry.name) || [])[1] || 1) }))
    .sort((a, b) => b.rank - a.rank);
  if (ranked.length === 0) return null;
  const dirName = ranked[0].name;
  const read = readJsonBounded(path.join(dir, dirName, RUNTIME_WRAPPER_FILE), MAX_EVIDENCE_BYTES);
  if (!read.ok || !isPlainObject(read.value)) return null;
  return { dirName, evidence: read.value };
}

function staticGateOf(evidence) {
  const checks = normalizeChecks(evidence && evidence.checks);
  const issues = normalizeIssues(evidence && evidence.issues);
  const ok = Boolean(evidence && evidence.ok === true);
  return {
    ok,
    code: bounded(evidence && evidence.code, 60) || (ok ? null : CODES.BUILD_FAILED),
    summary: bounded(evidence && evidence.summary, MAX_MESSAGE_CHARS),
    checks,
    issues,
  };
}

function repairFieldsOf(evidence) {
  const repair = isPlainObject(evidence && evidence.repair) ? evidence.repair : {};
  const repairs = Number.isInteger(repair.repairs) ? Math.min(repair.repairs, 2) : 0;
  const status = ['applied', 'not_needed', 'exhausted', 'not_available', 'failed'].includes(repair.status)
    ? repair.status
    : 'not_available';
  return { repairs, repairStatus: status };
}

function restorePreviewIdentity(state, projectId, runId, resolved) {
  const file = path.join(resolved.attemptDir, 'preview-identity.json');
  if (!fs.existsSync(file)) return { ok: true };
  const read = readJsonBounded(file, 4096);
  const identity = read.ok && isPlainObject(read.value) ? read.value : null;
  if (!identity
    || identity.runId !== runId
    || identity.attempt !== resolved.attempt
    || identity.candidateId !== resolved.meta.candidate.id
    || typeof identity.requestId !== 'string'
    || identity.requestId.length === 0
    || identity.requestId.length > 120
    || !Number.isSafeInteger(identity.revision)
    || identity.revision < 0) {
    return fail(CODES.WORKSPACE_INVALID, '候选预览身份记录不可用或与当前候选不一致');
  }
  state.latestCandidate.set(projectId, {
    runId: identity.runId,
    requestId: identity.requestId,
    revision: identity.revision,
    attempt: identity.attempt,
    candidateId: identity.candidateId,
  });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 服务端分析（HTTP，由主进程代发；渲染进程拿不到任意 URL 能力）
// ---------------------------------------------------------------------------

function normalizeImage(image) {
  if (!isPlainObject(image)) return { ok: false, code: CODES.IMAGE_INVALID, message: '截图为空' };
  const mediaType = image.mediaType;
  if (!IMAGE_MEDIA_TYPES.includes(mediaType)) {
    return { ok: false, code: CODES.IMAGE_TYPE, message: '只支持 JPG / PNG / WebP 截图' };
  }
  const data = image.dataBase64;
  if (typeof data !== 'string' || data.length === 0) {
    return { ok: false, code: CODES.IMAGE_INVALID, message: '截图为空' };
  }
  if (data.length > MAX_IMAGE_BASE64_CHARS) {
    return { ok: false, code: CODES.IMAGE_TOO_LARGE, message: '截图太大了，请压到 400KB 以内' };
  }
  if (!BASE64_PATTERN.test(data)) {
    return { ok: false, code: CODES.IMAGE_INVALID, message: '截图数据无法解析' };
  }
  const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (bytes > MAX_IMAGE_BYTES) {
    return { ok: false, code: CODES.IMAGE_TOO_LARGE, message: '截图太大了，请压到 400KB 以内' };
  }
  return { ok: true, value: { mediaType, dataBase64: data, bytes } };
}

function normalizeTargetPages(value) {
  const pages = Array.isArray(value) ? value : [];
  const out = [];
  for (const page of pages) {
    if (TARGET_PAGES.includes(page) && !out.includes(page)) out.push(page);
  }
  if (out.length === 0) return { ok: false, code: CODES.TARGET_PAGES_INVALID, message: 'targetPages 必须包含 home 或 menu' };
  return { ok: true, value: out.slice(0, MAX_TARGET_PAGES) };
}

/** 图片摘要：对 base64 文本做 SHA-256（与渲染进程同一口径，只用于确认绑定）。 */
function imageDigestOfBase64(dataBase64) {
  const text = typeof dataBase64 === 'string' ? dataBase64 : '';
  if (!text) return '';
  return 'sha256:' + crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function endpointHostOfBaseUrl(baseUrl) {
  try {
    const parsed = new URL(baseUrl);
    return parsed.host || '';
  } catch (error) {
    return '';
  }
}

/**
 * B5：校验本次发送确认。必须存在、在时间窗内，且图片摘要与接收方都匹配；
 * 任何一项不符就拒绝，且不发起任何网络请求。
 */
function validateAnalyzeConsent(consent, image, host, nowMs) {
  if (!isPlainObject(consent)) {
    return { error: fail(CODES.CONSENT_REQUIRED, '这次发送还没有得到你的确认，截图没有发出去。') };
  }
  const confirmedAt = typeof consent.confirmedAt === 'string' ? Date.parse(consent.confirmedAt) : Number.NaN;
  if (!Number.isFinite(confirmedAt)) {
    return { error: fail(CODES.CONSENT_REQUIRED, '这次发送还没有得到你的确认，截图没有发出去。') };
  }
  if (consent.purpose !== CONSENT_PURPOSE) {
    return { error: fail(CODES.CONSENT_SCOPE_MISMATCH, '这次确认不是给截图识别的，请重新确认后再发送。') };
  }
  const expectedDigest = imageDigestOfBase64(image && image.dataBase64);
  const givenDigest = typeof consent.imageDigest === 'string' && IMAGE_DIGEST_PATTERN.test(consent.imageDigest)
    ? consent.imageDigest
    : '';
  if (!expectedDigest || !givenDigest || givenDigest !== expectedDigest) {
    return { error: fail(CODES.CONSENT_SCOPE_MISMATCH, '图片已经换过了，请重新确认后再发送。') };
  }
  if (typeof consent.host !== 'string' || !host || consent.host !== host) {
    return { error: fail(CODES.CONSENT_SCOPE_MISMATCH, '接收接口变了，请重新确认后再发送。') };
  }
  const age = nowMs - confirmedAt;
  if (age > CONSENT_MAX_AGE_MS || age < -CONSENT_CLOCK_SKEW_MS) {
    return { error: fail(CODES.CONSENT_EXPIRED, '确认已经过期，请重新确认后再发送。') };
  }
  return { ok: true, confirmedAt: new Date(confirmedAt).toISOString(), imageDigest: givenDigest, host };
}

/** 把确认写进 run 目录（只有时间/摘要/接收方，不含图片内容与凭证）。 */
function recordAnalyzeConsent(state, projectId, runId, record) {
  try {
    const created = state.workspace.createWorkspace({ userDataDir: state.userDataDir, projectId, runId });
    if (!created || created.ok !== true) {
      return { ok: false, message: bounded(created && (created.message || created.code), 80) || '工作区不可用' };
    }
    const file = path.join(created.runDir, 'consent.json');
    const written = state.workspace.writeJsonAtomic(file, record);
    if (!written || written.ok !== true) {
      return { ok: false, message: bounded(written && (written.message || written.code), 80) || '写入失败' };
    }
    return { ok: true, relative: relativeInside(state.userDataDir, file) };
  } catch (error) {
    return { ok: false, message: boundedDetail(error) };
  }
}

/**
 * 识别超时：优先读独立的 analyzeTimeoutMs，缺省时至少给到 ANALYZE_DEFAULT_TIMEOUT_MS。
 *
 * 不再直接复用 agentTimeoutMs 的原因是它同时服务于对话/模板修改，
 * 用户把它调到 12 秒后会把「需要 30–60 秒」的视觉链路提前掐断。
 */
function resolveAnalyzeTimeoutMs(config) {
  const explicit = Number(config && config.analyzeTimeoutMs);
  if (Number.isInteger(explicit) && explicit > 0) {
    return Math.min(ANALYZE_MAX_TIMEOUT_MS, Math.max(ANALYZE_MIN_TIMEOUT_MS, explicit));
  }
  const chat = Number(config && config.agentTimeoutMs);
  const chatTimeout = Number.isInteger(chat) && chat > 0 ? chat : 0;
  return Math.min(ANALYZE_MAX_TIMEOUT_MS, Math.max(chatTimeout, ANALYZE_DEFAULT_TIMEOUT_MS));
}

/**
 * 识别失败后把结论写进 run.json（不含图片、base64、绝对路径与上游正文）。
 *
 * 只 append `lastAnalyze`，不登记 attempt，因此不会放宽任何写操作鉴权；
 * 目的是让「为什么这次没有候选」在本地可复盘，而不是只能翻后端日志。
 */
function recordAnalyzeFailure(state, payload, result) {
  if (!result || result.ok === true) return;
  if (!ANALYZE_FAILURE_CODES.includes(result.code)) return;
  const projectId = payload && typeof payload.projectId === 'string' && PROJECT_ID_PATTERN.test(payload.projectId)
    ? payload.projectId
    : null;
  const runId = payload && typeof payload.runId === 'string' && RUN_ID_PATTERN.test(payload.runId)
    ? payload.runId
    : null;
  if (!projectId || !runId) return;
  try {
    const created = state.workspace.createWorkspace({ userDataDir: state.userDataDir, projectId, runId });
    if (!created || created.ok !== true) return;
    const run = state.workspace.readRun(created) || {
      schemaVersion: RUN_SCHEMA_VERSION,
      projectId,
      runId,
      createdAt: new Date(Number(state.now())).toISOString(),
      attempts: [],
    };
    if (!Array.isArray(run.attempts)) run.attempts = [];
    run.lastAnalyze = {
      ok: false,
      code: bounded(result.code, 60),
      message: bounded(result.message, MAX_MESSAGE_CHARS),
      ...(PUBLIC_ANALYZE_REASONS.includes(result.details?.reason) ? { reason: result.details.reason } : {}),
      at: new Date(Number(state.now())).toISOString(),
    };
    state.workspace.writeJsonAtomic(created.runFile, run);
  } catch (error) {
    /* 复盘记录写失败不影响本次返回 */
  }
}

function buildAnalyzeBody(payload) {
  const utterance = typeof payload.utterance === 'string' ? payload.utterance : '';
  if (utterance.length > MAX_UTTERANCE_CHARS) {
    return { error: fail(CODES.UTTERANCE_TOO_LONG, '要求文字超过 500 字') };
  }
  const image = normalizeImage(payload.image);
  if (!image.ok) return { error: fail(image.code, image.message) };
  const pages = normalizeTargetPages(payload.targetPages);
  if (!pages.ok) return { error: fail(pages.code, pages.message) };
  const current = isPlainObject(payload.current) ? payload.current : {};
  const baseTemplate = isPlainObject(current.baseTemplate) ? current.baseTemplate : {};
  const requestId = typeof payload.requestId === 'string' && payload.requestId.length <= 120 && !CONTROL_CHAR_PATTERN.test(payload.requestId)
    ? payload.requestId
    : `fr-${payload.runId}`;
  return {
    body: {
      contractVersion: CONTRACT_VERSION,
      requestId,
      utterance,
      images: [{ kind: 'reference', mediaType: image.value.mediaType, dataBase64: image.value.dataBase64 }],
      targetPages: pages.value,
      current: {
        baseTemplate: {
          id: 'ordering-base',
          version: typeof baseTemplate.version === 'string' && baseTemplate.version.length <= 24 && /^[0-9A-Za-z._-]+$/.test(baseTemplate.version)
            ? baseTemplate.version
            : '1.0.0',
        },
        frontendPack: null,
        presentationPatch: isPlainObject(current.presentationPatch) ? current.presentationPatch : {},
      },
      client: { surface: 'desktop', phase: 'frontend-reconstruct' },
      projectId: typeof payload.projectId === 'string' && PROJECT_ID_PATTERN.test(payload.projectId) ? payload.projectId : null,
    },
  };
}

function pickAnalyzeResponse(response) {
  const picked = {};
  for (const key of ['contractVersion', 'runId', 'status', 'requirement', 'coverage', 'draft', 'questions', 'trace', 'meta']) {
    if (response[key] !== undefined) picked[key] = response[key];
  }
  return picked;
}

async function defaultResolveConfig(state) {
  if (typeof state.loadSettings !== 'function') return {};
  try {
    const loaded = await state.loadSettings();
    return isPlainObject(loaded && loaded.config) ? loaded.config : {};
  } catch (error) {
    return {};
  }
}

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

function createFrontendReconstructIpc(options) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof opts.userDataDir !== 'string' || !path.isAbsolute(opts.userDataDir)) {
    throw new Error('createFrontendReconstructIpc 需要绝对 userDataDir');
  }
  const reconstruct = opts.reconstruct || defaultReconstruct;
  if (!reconstruct || !reconstruct.materializeCandidate || !reconstruct.dryRunCandidate || !reconstruct.verifyRuntimeCandidate) {
    throw new Error('createFrontendReconstructIpc 需要本地候选执行模块');
  }
  const state = {
    userDataDir: path.resolve(opts.userDataDir),
    workspace: opts.workspace || reconstruct.workspace,
    now: typeof opts.now === 'function' ? opts.now : () => Date.now(),
    activeByProject: new Map(),
    latestCandidate: new Map(),
    activeByRun: new Map(),
    ownedAttempts: new Map(),
    lastCancelAt: null,
    loadSettings: typeof opts.loadSettings === 'function' ? opts.loadSettings : null,
    fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (typeof fetch === 'function' ? fetch : null),
    // B2：桌面会话凭证由主进程持有；渲染进程既看不到也传不进来。
    credentials:
      opts.credentials
      || createDesktopCredentialProvider({
        fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (typeof fetch === 'function' ? fetch : null),
        now: typeof opts.now === 'function' ? opts.now : undefined,
      }),
    resolveConfig: typeof opts.resolveConfig === 'function' ? opts.resolveConfig : defaultResolveConfig,
    repairTransport: typeof opts.repairTransport === 'function' ? opts.repairTransport : null,
    spawnImpl: typeof opts.spawnImpl === 'function' ? opts.spawnImpl : undefined,
    applyAppid: typeof opts.applyAppid === 'function' ? opts.applyAppid : defaultApplyAppid,
    planFile: typeof opts.planFile === 'string' ? opts.planFile : undefined,
    getActive: () => ({ projects: [...state.activeByProject.keys()], runs: [...state.activeByRun.keys()] }),
  };

  async function analyzeInner(event, payload) {
    const unknown = checkUnknownKeys(payload, ALLOWED_KEYS['frontend:analyze']);
    if (unknown.length) return fail(CODES.PAYLOAD_INVALID, '不认识的参数：' + unknown.join(','));
    const runId = payload && payload.runId;
    const projectId = typeof (payload && payload.projectId) === 'string' && PROJECT_ID_PATTERN.test(payload.projectId)
      ? payload.projectId
      : 'unscoped-project';
    if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
      return fail(CODES.RUN_ID_INVALID, 'runId 非法');
    }
    const built = buildAnalyzeBody({ ...payload, runId });
    if (built.error) return built.error;

    const slot = acquireSlot(state, event, projectId, runId);
    if (slot.error) return slot.error;
    const session = slot.session;
    state.latestCandidate.set(projectId, { runId, requestId: built.body.requestId });
    emitProgress(state, session, 'analyze');
    try {
      let config = {};
      try {
        config = await state.resolveConfig(state);
      } catch (error) {
        config = {};
      }
      if (config.agentTransport === 'mock') {
        return fail(CODES.ANALYZE_UNAVAILABLE, '当前是本地模拟模式，没有真实图片识别能力；请先在设置里接入后端');
      }
      if (typeof state.fetchImpl !== 'function') {
        return fail(CODES.ANALYZE_UNAVAILABLE, '主进程没有可用的 HTTP 客户端');
      }
      const baseUrl = typeof config.apiBaseUrl === 'string' && /^https?:\/\//.test(config.apiBaseUrl)
        ? config.apiBaseUrl.replace(/\/+$/, '')
        : 'http://127.0.0.1:3000/api/v1';
      const url = baseUrl + '/agent/frontend-reconstruct';
      const timeoutMs = resolveAnalyzeTimeoutMs(config);

      // B5：先校验本次发送确认（图 + 接收方 + 时间窗），不合格就直接返回，不碰网络。
      const nowMs = Number(state.now());
      const consentCheck = validateAnalyzeConsent(
        payload.consent,
        built.body.images[0],
        endpointHostOfBaseUrl(baseUrl),
        nowMs,
      );
      if (consentCheck.error) return consentCheck.error;
      const consentRecord = {
        schemaVersion: CONSENT_SCHEMA_VERSION,
        projectId,
        runId,
        purpose: CONSENT_PURPOSE,
        consentAt: consentCheck.confirmedAt,
        host: consentCheck.host,
        imageDigest: consentCheck.imageDigest,
        imageMediaType: bounded(built.body.images[0] && built.body.images[0].mediaType, 40) || null,
        scope: {
          kind: 'one-image-one-recipient',
          imageDigest: consentCheck.imageDigest,
          host: consentCheck.host,
          contractVersion: CONTRACT_VERSION,
        },
        recordedAt: new Date(nowMs).toISOString(),
      };
      const consentRecorded = recordAnalyzeConsent(state, projectId, runId, consentRecord);
      if (!consentRecorded.ok) {
        return fail(CODES.CONSENT_UNRECORDED, '没能记录这次发送确认，为安全起见没有调用模型（' + consentRecorded.message + '）');
      }
      const consentEcho = {
        consentAt: consentCheck.confirmedAt,
        host: consentCheck.host,
        imageDigestShort: consentCheck.imageDigest.replace(/^sha256:/, '').slice(0, 12),
        recordRelative: consentRecorded.relative || null,
      };

      // B2：先取桌面会话凭证（主进程内存持有、短期、可失效）。
      // 拿不到就明确告诉用户「会话失效/需重新连接」，不做匿名回退。
      let authorization = null;
      if (state.credentials && typeof state.credentials.getAuthorization === 'function') {
        const credential = await state.credentials.getAuthorization(baseUrl);
        if (!credential || credential.ok !== true) {
          return fail(
            CODES.ANALYZE_AUTH_REQUIRED,
            '本地会话不可用（可能已过期或后端未启动），请重新连接后重试；这次没有调用模型。',
            { retryable: true, reason: credential && credential.code ? credential.code : null },
          );
        }
        authorization = credential.authorization;
      }
      if (typeof authorization !== 'string' || !authorization) {
        return fail(CODES.ANALYZE_AUTH_REQUIRED, '缺少本地会话凭证，请重新连接本地服务后重试。', {
          retryable: true,
          reason: null,
        });
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const watcher = setInterval(() => {
        if (session.signal.cancelled) {
          try { controller.abort(); } catch (error) { /* ignore */ }
        }
      }, 100);
      let responseText = '';
      let responseStatus = 0;
      try {
        const response = await state.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            Accept: 'application/json',
            'X-Agent-Contract': CONTRACT_VERSION,
            Authorization: authorization,
          },
          body: JSON.stringify(built.body),
          signal: controller.signal,
        });
        responseStatus = Number(response && response.status) || 0;
        if (response && typeof response.text === 'function') {
          responseText = await response.text();
        } else if (response && typeof response.json === 'function') {
          responseText = JSON.stringify(await response.json());
        }
      } catch (error) {
        if (session.signal.cancelled) return fail(CODES.CANCELLED, '识别已取消');
        if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
          return fail(CODES.ANALYZE_TIMEOUT, '识别超时（已等待 ' + Math.round(timeoutMs / 1000) + ' 秒），视觉识别通常需要 30–60 秒；本次没有覆盖现有项目，可以稍后重试');
        }
        return fail(CODES.ANALYZE_FAILED, '没能连上识别服务，检查后端是否已启动后重试');
      } finally {
        clearTimeout(timer);
        clearInterval(watcher);
      }
      if (session.signal.cancelled) return fail(CODES.CANCELLED, '识别已取消');
      if (typeof responseText !== 'string' || responseText.length > MAX_RESPONSE_BYTES) {
        return fail(CODES.ANALYZE_FAILED, '识别服务返回过大或空响应，已拒绝解析');
      }
      let parsed = null;
      if (responseText) {
        try { parsed = JSON.parse(responseText); } catch (error) { parsed = null; }
      }
      if (responseStatus === 401) {
        // B2：会话失效就清缓存、要求重连；不把它当成模型不可用。
        if (state.credentials && typeof state.credentials.invalidate === 'function') state.credentials.invalidate();
        return fail(
          CODES.ANALYZE_AUTH_REQUIRED,
          '本地会话已失效，请重新连接后重试（这次没有调用模型）。',
          { retryable: true, reason: 'AUTH_REJECTED' },
        );
      }
      if (parsed?.code === 'FRONTEND_MODEL_CALL_LIMIT') {
        return fail(parsed.code, ANALYZE_CALL_LIMIT_MESSAGE, { retryable: false });
      }
      if (responseStatus === 429) {
        // 服务端 DEEPSEEK_RATE_LIMITED 当前映射为 503；若以后改为 429，
        // 也必须优先使用具体的上游限流文案，不能宣称「没有重复调用模型」。
        if (parsed?.code !== 'DEEPSEEK_RATE_LIMITED') {
          return fail(
            CODES.ANALYZE_RATE_LIMITED,
            '识别请求太频繁了，稍等一会儿再试；这次没有重复调用模型。',
            { retryable: true, status: 429, upstream: isPlainObject(parsed) && typeof parsed.code === 'string' ? parsed.code : null },
          );
        }
      }
      if (responseStatus === 413) {
        return fail(CODES.IMAGE_TOO_LARGE, '截图太大了，请压到 400KB 以内再上传');
      }
      if (responseStatus < 200 || responseStatus >= 300) {
        const upstream = isPlainObject(parsed) && typeof parsed.code === 'string' && /^[A-Z0-9_]{3,60}$/.test(parsed.code)
          ? parsed.code
          : null;
        if (upstream === 'FRONTEND_MODEL_RESPONSE_INVALID') {
          const reason = isPlainObject(parsed.details) && PUBLIC_ANALYZE_REASONS.includes(parsed.details.reason)
            ? parsed.details.reason
            : null;
          return fail(
            upstream,
            reason === 'truncated' ? ANALYZE_TRUNCATED_MESSAGE : ANALYZE_INCOMPLETE_MESSAGE,
            reason ? { reason } : null,
          );
        }
        const mapped = upstream ? ANALYZE_UPSTREAM_MESSAGES[upstream] : null;
        if (mapped) {
          return fail(upstream, mapped.message, { retryable: mapped.retryable, status: responseStatus });
        }
        if (upstream === 'DEEPSEEK_VISION_UNAVAILABLE') {
          return fail(CODES.ANALYZE_UNAVAILABLE, '图片识别服务当前不可用，这次没有识别结果，本次没有覆盖现有项目');
        }
        // 未归类的上游异常：只说「异常 + 没有覆盖」，状态码只进 details，不写成裸 HTTP 502。
        return fail(CODES.ANALYZE_FAILED, '识别服务返回异常，本次没有覆盖现有项目，可以稍后重试。', { status: responseStatus, upstream });
      }
      if (!isPlainObject(parsed)) {
        return fail(CODES.ANALYZE_FAILED, '识别结果无法解析，没有改动你的项目');
      }
      if (parsed.contractVersion !== CONTRACT_VERSION) {
        return fail(CODES.CONTRACT_MISMATCH, '服务端返回的契约版本不一致，请升级后再试');
      }
      return ok({ runId, response: pickAnalyzeResponse(parsed), consent: consentEcho });
    } finally {
      releaseSlot(state, session);
    }
  }

  /**
   * 识别入口：失败时补一条可复盘的 `run.json.lastAnalyze`，但不改变返回体。
   * 失败结论只写 code/message/白名单 reason/时间，不含图片、base64、绝对路径与上游正文。
   */
  async function analyze(event, payload) {
    const result = await analyzeInner(event, payload);
    recordAnalyzeFailure(state, payload, result);
    return result;
  }

  function validateAttemptPayload(payload, allowedChannel) {
    const unknown = checkUnknownKeys(payload, ALLOWED_KEYS[allowedChannel]);
    if (unknown.length) return { error: fail(CODES.PAYLOAD_INVALID, '不认识的参数：' + unknown.join(',')) };
    const projectId = payload && payload.projectId;
    const runId = payload && payload.runId;
    if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
      return { error: fail(CODES.PROJECT_ID_INVALID, 'projectId 非法') };
    }
    if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
      return { error: fail(CODES.RUN_ID_INVALID, 'runId 非法') };
    }
    return { projectId, runId };
  }

  async function buildCandidate(event, payload) {
    const checked = validateAttemptPayload(payload, 'frontend:build-candidate');
    if (checked.error) return checked.error;
    const { projectId, runId } = checked;
    if (!isPlainObject(payload.draft)) return fail(CODES.PAYLOAD_INVALID, 'draft 必须是对象');
    if (payloadBytes(payload.draft) > MAX_DRAFT_BYTES) {
      return fail(CODES.PAYLOAD_TOO_LARGE, '草稿超过 64 KB，已拒绝');
    }
    const binding = state.latestCandidate.get(projectId);
    if ((binding || payload.requestId !== undefined) && (binding?.runId !== runId || binding.requestId !== payload.requestId || !Number.isSafeInteger(payload.revision) || payload.revision < 0)) {
      return fail(CODES.WORKSPACE_INVALID, '候选请求身份已过期');
    }
    const hasPlan = Object.prototype.hasOwnProperty.call(payload, 'plan');
    if (hasPlan) {
      if (!isPlainObject(payload.plan)) return fail(CODES.PAYLOAD_INVALID, 'plan 必须是对象');
      if (payloadBytes(payload.plan) > MAX_PLAN_BYTES) {
        return fail(CODES.PAYLOAD_INVALID, 'plan 无法序列化或超过 256 KiB，已拒绝');
      }
    }
    const hasStoreId = Object.prototype.hasOwnProperty.call(payload, 'storeId');
    if (hasStoreId && (typeof payload.storeId !== 'string' || !STORE_ID_PATTERN.test(payload.storeId))) {
      return fail(CODES.PAYLOAD_INVALID, 'storeId 格式不正确');
    }
    const hasBackendVersions = Object.prototype.hasOwnProperty.call(payload, 'backendVersions');
    if (hasBackendVersions) {
      const versions = payload.backendVersions;
      const keys = isPlainObject(versions) ? Object.keys(versions) : [];
      const validKeys = keys.length === 2 && keys.every((key) => ['storeConfigVersion', 'catalogVersion'].includes(key));
      const validValues = validKeys
        && ['storeConfigVersion', 'catalogVersion'].every((key) => versions[key] === null
          || (Number.isInteger(versions[key]) && versions[key] >= 0));
      if (!validValues) {
        return fail(CODES.PAYLOAD_INVALID, 'backendVersions 必须只含非负整数或 null 的 storeConfigVersion/catalogVersion');
      }
    }
    const slot = acquireSlot(state, event, projectId, runId);
    if (slot.error) return slot.error;
    const session = slot.session;
    emitProgress(state, session, 'materialize');
    try {
      let materialized;
      try {
        materialized = reconstruct.materializeCandidate({
          userDataDir: state.userDataDir,
          projectId,
          runId,
          draft: payload.draft,
          onStage: (stage) => emitProgress(state, session, stage),
        });
      } catch (error) {
        return fail(CODES.BUILD_FAILED, '候选物化异常：' + boundedDetail(error));
      }
      if (!materialized || materialized.ok !== true) {
        const precise = (materialized && materialized.details && bounded(materialized.details.draftCode, 60)) || null;
        return fail(
          precise || bounded(materialized && materialized.code, 60) || CODES.BUILD_FAILED,
          '候选物化失败：' + bounded((materialized && (materialized.message || materialized.code)) || 'UNKNOWN', 120),
          materialized && materialized.path ? { path: materialized.path } : null,
        );
      }
      rememberAttempt(state, projectId, runId, materialized.attempt);

      const runDry = async (draft, attemptHint) => {
        try {
          return await reconstruct.dryRunCandidate({
            materialized: attemptHint === materialized.attempt ? materialized : undefined,
            userDataDir: state.userDataDir,
            projectId,
            runId,
            draft,
            revision: attemptHint,
            signal: session.signal,
            ...(hasPlan ? { plan: payload.plan } : {}),
            ...(hasStoreId ? { storeId: payload.storeId } : {}),
            ...(hasBackendVersions ? { backendVersions: payload.backendVersions } : {}),
            ...(!hasPlan && state.planFile ? { planFile: state.planFile } : {}),
            onStage: (stage) => emitProgress(state, session, stage, attemptHint),
          });
        } catch (error) {
          return { ok: false, code: CODES.BUILD_FAILED, summary: 'dry-run 异常：' + boundedDetail(error), issues: [], checks: [] };
        }
      };

      let dry = await runDry(payload.draft, materialized.attempt);
      let repairs = 0;
      let repairStatus = 'not_available';
      let finalAttempt = materialized.attempt;
      if (dry && dry.ok !== true) {
        const issues = Array.isArray(dry.issues) ? dry.issues : [];
        const repairable = issues.length > 0 && issues.every((issue) => typeof issue.path === 'string' && issue.path.startsWith('$'));
        if (repairable && state.repairTransport && typeof reconstruct.runRepairLoop === 'function') {
          const loop = await reconstruct.runRepairLoop({
            draft: payload.draft,
            runId,
            revision: materialized.attempt,
            signal: session.signal,
            maxRounds: 2,
            dryRun: async (nextDraft) => {
              const next = await runDry(nextDraft, null);
              const nextAttempt = next && next.details && next.details.materialize
                ? next.details.materialize.attempt
                : null;
              if (Number.isInteger(nextAttempt)) {
                rememberAttempt(state, projectId, runId, nextAttempt);
                finalAttempt = nextAttempt;
              }
              return next;
            },
            repair: (repairPayload, ctx) => state.repairTransport(repairPayload, ctx),
            onRound: (roundEvent) => {
              if (roundEvent && roundEvent.phase === 'dry-run') {
                emitProgress(state, session, 'compose', finalAttempt);
              }
            },
          });
          repairs = Number.isInteger(loop && loop.repairs) ? loop.repairs : (Array.isArray(loop && loop.attempts) ? loop.attempts.length : 0);
          if (loop && loop.ok === true) {
            repairStatus = 'applied';
            dry = loop.result || dry;
            if (loop.result && loop.result.details && loop.result.details.materialize) {
              finalAttempt = loop.result.details.materialize.attempt || finalAttempt;
            }
          } else {
            repairStatus = loop && loop.code === 'REPAIR_LIMIT_EXCEEDED'
              ? 'exhausted'
              : loop && loop.code === 'REPAIR_CANCELLED'
                ? 'failed'
                : 'failed';
            if (loop && loop.code === 'CANCELLED') {
              return fail(CODES.CANCELLED, '候选构建已取消');
            }
          }
        } else if (issues.length > 0) {
          repairStatus = 'not_available';
        }
      } else if (dry && dry.ok === true) {
        repairStatus = 'not_needed';
      }

      if (session.signal.cancelled) {
        return fail(CODES.CANCELLED, '候选构建已取消');
      }

      const finalDir = (dry && dry.artifacts && typeof dry.artifacts.attemptDir === 'string')
        ? dry.artifacts.attemptDir
        : materialized.attemptDir;
      const finalMetaRead = readJsonBounded(path.join(finalDir, 'attempt.json'), MAX_ATTEMPT_META_BYTES);
      if (!finalMetaRead.ok) {
        return fail(CODES.BUILD_FAILED, '候选 attempt.json 不可用：' + finalMetaRead.message);
      }
      const finalMeta = finalMetaRead.value;
      if (!isPlainObject(finalMeta) || finalMeta.projectId !== projectId || finalMeta.runId !== runId) {
        return fail(CODES.WORKSPACE_INVALID, '候选 attempt 身份不一致');
      }
      rememberAttempt(state, projectId, runId, finalMeta.attempt);
      const bounds = checkCandidateBounds(state, finalDir, finalMeta);
      if (!bounds.ok) return bounds;
      const identity = { runId, requestId: payload.requestId ?? `fr-${runId}`, revision: payload.revision ?? 0,
        attempt: finalMeta.attempt, candidateId: finalMeta.candidate.id };
      const recorded = state.workspace.writeJsonAtomic(path.join(finalDir, 'preview-identity.json'), identity);
      if (!recorded.ok) return fail(CODES.BUILD_FAILED, '未能记录候选身份，请重新构建');
      state.latestCandidate.set(projectId, identity);
      const staticGates = staticGateOf(dry);
      const relativeAttempt = attemptRelative(state, finalDir);
      if (!relativeAttempt || relativeAttempt.startsWith('..')) {
        return fail(CODES.WORKSPACE_INVALID, '候选目录不在应用私有工作区内');
      }
      emitProgress(state, session, 'done', finalMeta.attempt);
      // 注意：即使静态门禁未通过也返回 ok:true —— 候选确实生成了，界面要能展示
      // issues 并允许放弃；是否能采用由 `staticPass` 与采用入口双重把关。
      return ok({
        staticPass: staticGates.ok,
        code: staticGates.ok ? 'FRONTEND_CANDIDATE_READY' : (dry && dry.code) || CODES.BUILD_FAILED,
        message: staticGates.ok
          ? '候选已生成并通过静态门禁'
          : '静态门禁未通过：' + bounded((dry && dry.summary) || '未知原因', 120),
        candidate: {
          ...describeAttempt(finalMeta),
          preview: staticGates.ok && dry?.artifacts?.outputDir
            ? describeAttempt(finalMeta).pages.map(page => require('./frontend-reconstruct/static-preview.cjs').buildStaticPreview(dry.artifacts.outputDir, page)) : [],
        },
        verification: {
          static: staticGates,
          repairs,
          repairStatus,
        },
        artifacts: {
          attemptRelative: relativeAttempt,
          outputRelative: bounded(dry && dry.artifacts && dry.artifacts.outputRelativePath, 200) || null,
        },
      });
    } finally {
      releaseSlot(state, session);
    }
  }

  async function validateCandidate(event, payload) {
    const checked = validateAttemptPayload(payload, 'frontend:validate-candidate');
    if (checked.error) return checked.error;
    const resolved = resolveAttempt(state, payload);
    if (resolved.error) return resolved.error;
    // AI 直接改代码的候选只有 candidate/ 工程，没有旧 DSL overlay：这类候选不做 overlay 校验。
    const directCandidate = fs.existsSync(path.join(resolved.attemptDir, 'candidate', 'app.json'));
    const verified = !directCandidate && reconstruct.verifyOverlay
      ? reconstruct.verifyOverlay({ overlayRoot: path.join(resolved.attemptDir, 'overlay') })
      : null;
    if (verified && verified.ok !== true) {
      return fail(CODES.WORKSPACE_INVALID, '候选 overlay 注册表校验失败：' + bounded(verified.message || verified.code, 120));
    }
    const dry = latestDryRun(resolved.attemptDir);
    if (!dry.ok) return fail(dry.code, dry.message);
    const evidence = dry.evidence;
    if (!isPlainObject(evidence) || evidence.candidateId !== resolved.meta.candidate.id) {
      return fail(CODES.VERIFICATION_MISSING, 'dry-run 证据与候选身份不一致');
    }
    const bounds = checkCandidateBounds(state, resolved.attemptDir, resolved.meta);
    if (!bounds.ok) return bounds;
    const staticGates = staticGateOf(evidence);
    const repair = repairFieldsOf(evidence);
    return ok({
      code: staticGates.ok ? 'FRONTEND_CANDIDATE_READY' : staticGates.code || CODES.BUILD_FAILED,
      message: staticGates.ok ? '候选静态门禁复核通过' : '候选静态门禁未通过',
      candidate: describeAttempt(resolved.meta),
      verification: { static: staticGates, repairs: repair.repairs, repairStatus: repair.repairStatus },
      artifacts: { attemptRelative: attemptRelative(state, resolved.attemptDir) },
    });
  }

  /**
   * 只读恢复：重开项目后复核未采用候选是否仍在、身份是否一致、证据是否属于它。
   *
   * 与 validateCandidate 的区别：多返回一份**已脱敏**的运行时摘要，供界面恢复
   * PASS/PARTIAL 状态；绝不重新构建、重新验证或写任何采用记录。
   */
  async function restoreCandidate(event, payload) {
    const checked = validateAttemptPayload(payload, 'frontend:restore-candidate');
    if (checked.error) return checked.error;
    const resolved = resolveAttempt(state, payload);
    if (resolved.error) return resolved.error;
    // AI 直接改代码的候选只有 candidate/ 工程，没有旧 DSL overlay：这类候选不做 overlay 校验。
    const directCandidate = fs.existsSync(path.join(resolved.attemptDir, 'candidate', 'app.json'));
    const verified = !directCandidate && reconstruct.verifyOverlay
      ? reconstruct.verifyOverlay({ overlayRoot: path.join(resolved.attemptDir, 'overlay') })
      : null;
    if (verified && verified.ok !== true) {
      return fail(CODES.WORKSPACE_INVALID, '候选 overlay 注册表校验失败：' + bounded(verified.message || verified.code, 120));
    }
    const dry = latestDryRun(resolved.attemptDir);
    if (!dry.ok) return fail(dry.code, dry.message);
    const evidence = dry.evidence;
    // AI 直接改代码：candidate/ 就是交付候选，不再要求旧 DSL overlay 或脚本验收结果。
    if (evidence.previewOnly === true) {
      const loop = require('./frontend-reconstruct/code-loop.cjs');
      if (!directCandidate || evidence.candidate?.id !== resolved.meta.candidate.id
        || evidence.code !== loop.CODES.PREVIEW_ONLY) {
        return fail(CODES.VERIFICATION_MISSING, '候选工程缺失或与生成记录不一致');
      }
      const candidate = describeAttempt(resolved.meta);
      const checks = (evidence.checks || []).map(check => ({ ...check, status: String(check.status).toLowerCase() }));
      const staticOk = evidence.staticOk ?? (checks.length > 0 && checks.every(check => check.status === 'pass'));
      const staticResult = staticGateOf({ ...evidence, ok: staticOk, checks });
      const pages = evidence.targetPages || TARGET_PAGES;
      candidate.pages = TARGET_PAGES.filter(page => pages.includes(page));
      candidate.preview = [];
      if (staticOk) {
        const { buildStaticPreview } = require('./frontend-reconstruct/static-preview.cjs');
        for (const page of candidate.pages) {
          try {
            candidate.preview.push(buildStaticPreview(path.join(resolved.attemptDir, 'candidate'), page));
          } catch {
            // 静态预览仅支持部分 WXML，无法展示时仍保留已生成的工程。
          }
        }
      }
      return ok({
        code: 'FRONTEND_CANDIDATE_READY',
        message: '候选已恢复；请预览并自行验收，未运行微信实时验收',
        candidate,
        codeEdit: { mode: 'code', code: evidence.code, runId: checked.runId, attempt: resolved.attempt },
        verification: { static: staticResult, runtime: { status: 'NOT_RUN' }, repairs: 0, repairStatus: 'not_available' },
        artifacts: { attemptRelative: attemptRelative(state, resolved.attemptDir) },
      });
    }
    if (!isPlainObject(evidence) || evidence.candidateId !== resolved.meta.candidate.id) {
      return fail(CODES.VERIFICATION_MISSING, 'dry-run 证据与候选身份不一致');
    }
    const bounds = checkCandidateBounds(state, resolved.attemptDir, resolved.meta);
    if (!bounds.ok) return bounds;
    const staticGates = staticGateOf(evidence);
    const repair = repairFieldsOf(evidence);
    const identityRestored = restorePreviewIdentity(state, checked.projectId, checked.runId, resolved);
    if (identityRestored.ok !== true) return identityRestored;
    const runtimeRecord = latestRuntimeEvidence(resolved.attemptDir);
    let runtime = null;
    if (runtimeRecord && isPlainObject(runtimeRecord.evidence)) {
      const recorded = runtimeRecord.evidence;
      const recordedCandidate = isPlainObject(recorded.candidate) ? recorded.candidate : null;
      const integrity = resolved.meta.candidate.integrity;
      const sameCandidate = Boolean(recordedCandidate
        && recordedCandidate.id === resolved.meta.candidate.id
        && recordedCandidate.version === resolved.meta.candidate.version
        && recordedCandidate.integrity === integrity);
      const status = sameCandidate && RUNTIME_STATUSES.includes(recorded.status)
        ? recorded.status
        : 'BLOCKED';
      runtime = {
        status,
        code: sameCandidate ? (bounded(recorded.code, 60) || null) : 'FRONTEND_RUNTIME_EVIDENCE_STALE',
        summary: sameCandidate
          ? bounded(recorded.summary, MAX_MESSAGE_CHARS)
          : '运行时证据不属于当前候选，不能恢复为 PASS；需要重新验证。',
        screenshots: normalizeScreenshots(recorded.screenshots),
        pages: normalizeRuntimePages(recorded.pages),
        interactions: normalizeRuntimeInteractions(recorded.interactions),
        at: bounded(recorded.generatedAt, 40) || null,
      };
    }
    return ok({
      code: staticGates.ok ? 'FRONTEND_CANDIDATE_READY' : staticGates.code || CODES.BUILD_FAILED,
      message: staticGates.ok ? '候选静态门禁复核通过' : '候选静态门禁未通过',
      candidate: describeAttempt(resolved.meta),
      verification: {
        static: staticGates,
        repairs: repair.repairs,
        repairStatus: repair.repairStatus,
        runtime,
      },
      artifacts: { attemptRelative: attemptRelative(state, resolved.attemptDir) },
    });
  }

  async function verifyCandidate(event, payload) {
    const checked = validateAttemptPayload(payload, 'frontend:verify-candidate');
    if (checked.error) return checked.error;
    if (payload.timeoutMs !== undefined && (!Number.isInteger(payload.timeoutMs) || payload.timeoutMs < 1000 || payload.timeoutMs > 1800000)) {
      return fail(CODES.PAYLOAD_INVALID, 'timeoutMs 必须是 1000–1800000 的整数');
    }
    const hasAppId = Object.prototype.hasOwnProperty.call(payload, 'appId');
    const appId = hasAppId && typeof payload.appId === 'string' ? payload.appId.trim().toLowerCase() : '';
    if (hasAppId && !APPID_PATTERN.test(appId)) {
      return fail(CODES.PAYLOAD_INVALID, 'appId 必须是 wx 加 16 位小写十六进制');
    }
    const resolved = resolveAttempt(state, payload);
    if (resolved.error) return resolved.error;
    const dry = latestDryRun(resolved.attemptDir);
    if (!dry.ok) return fail(dry.code, dry.message);
    const outputRelative = dry.evidence && typeof dry.evidence.outputRelativePath === 'string'
      ? dry.evidence.outputRelativePath
      : null;
    if (!outputRelative) return fail(CODES.VERIFICATION_MISSING, 'dry-run 证据里没有产物目录');
    const projectDir = path.resolve(resolved.attemptDir, outputRelative);
    const inside = relativeInside(resolved.attemptDir, projectDir);
    if (!inside || !fs.existsSync(path.join(projectDir, 'app.json'))) {
      return fail(CODES.VERIFICATION_MISSING, '候选产物目录不可用或不是小程序工程');
    }

    const slot = acquireSlot(state, event, checked.projectId, checked.runId);
    if (slot.error) return slot.error;
    const session = slot.session;
    emitProgress(state, session, 'verify', resolved.attempt);
    try {
      if (session.signal.cancelled) return fail(CODES.CANCELLED, '微信验证已取消');
      if (hasAppId) {
        try {
          state.applyAppid({ outputPath: projectDir, appid: appId });
        } catch (error) {
          return fail(CODES.APPID_WRITE_FAILED, '候选 AppID 写入或自检失败：' + boundedDetail(error));
        }
        if (session.signal.cancelled) return fail(CODES.CANCELLED, '微信验证已取消');
      }
      let result;
      try {
        result = await reconstruct.verifyRuntimeCandidate({
          projectDir,
          privateRoot: resolved.attemptDir,
          evidenceDir: path.join(resolved.attemptDir, 'verification', 'runtime'),
          // B1：证据必须能证明「这是哪个候选的验证结果」。
          candidate: {
            id: resolved.meta.candidate.id,
            version: resolved.meta.candidate.version,
            integrity: resolved.meta.candidate.integrity,
          },
          ...(payload.timeoutMs ? { timeoutMs: payload.timeoutMs } : {}),
          signal: session.signal,
          ...(state.spawnImpl ? { spawnImpl: state.spawnImpl } : {}),
        });
      } catch (error) {
        return fail(CODES.VERIFY_FAILED, '微信验证包装异常：' + boundedDetail(error));
      }
      if (!result || typeof result !== 'object') {
        return fail(CODES.VERIFY_FAILED, '微信验证没有返回结构化结论');
      }
      const status = RUNTIME_STATUSES.includes(result.status) ? result.status : 'BLOCKED';
      if (status === 'NOT_RUN' && session.signal.cancelled) {
        return fail(CODES.CANCELLED, '微信验证已取消');
      }
      const artifacts = isPlainObject(result.artifacts) ? result.artifacts : {};
      const screenshots = normalizeScreenshots(artifacts.screenshots);
      emitProgress(state, session, 'done', resolved.attempt);
      return ok({
        status,
        code: bounded(result.code, 60) || null,
        message: status === RUNTIME_PASS
          ? '微信真实编译与关键页面/关键交互验证通过'
          : '微信验证没有拿到 PASS',
        summary: bounded(result.summary, MAX_MESSAGE_CHARS),
        screenshots,
        pages: normalizeRuntimePages(result.pages),
        interactions: normalizeRuntimeInteractions(result.interactions),
      });
    } finally {
      releaseSlot(state, session);
    }
  }

  /** 候选树摘要：与物化/导出同一个 `treeSha256`，保证采用记录能通过重开与导出复核。 */
  function currentCandidateIntegrity(attemptDir) {
    return composerDigest.treeSha256(path.join(attemptDir, 'candidate'));
  }

  async function adoptCandidate(event, payload) {
    const checked = validateAttemptPayload(payload, 'frontend:adopt-candidate');
    if (checked.error) return checked.error;
    const resolved = resolveAttempt(state, payload);
    if (resolved.error) return resolved.error;
    if (state.activeByProject.has(checked.projectId)) {
      return fail(CODES.BUSY, '这个项目有任务在运行，等它结束再采用');
    }
    const latest = state.latestCandidate.get(checked.projectId);
    // Old registered attempts predate preview revisions. New previews are transient
    // and must be rebuilt after restart; saved adoptions use project:load instead.
    const legacy = !latest && !fs.existsSync(path.join(resolved.attemptDir, 'preview-identity.json'));
    // 用户验收制：只核对当前候选的真实归属、id、attempt 与修订版本。
    // requestId 属于已下线 DSL 的分配记录，不再是采用门禁；运行时脚本也不参与。
    // revision 必须与本次 attempt 落盘的预览身份一致，否则就是「旧候选的点击落到新候选上」。
    const previewFile = path.join(resolved.attemptDir, 'preview-identity.json');
    let recordedRevision = null;
    if (fs.existsSync(previewFile)) {
      const identityRead = readJsonBounded(previewFile, 4096);
      const identity = identityRead.ok && isPlainObject(identityRead.value) ? identityRead.value : null;
      if (!identity
        || identity.runId !== checked.runId
        || identity.attempt !== resolved.attempt
        || identity.candidateId !== resolved.meta.candidate.id) {
        return fail(CODES.WORKSPACE_INVALID, '候选预览身份记录与当前候选不一致');
      }
      recordedRevision = Number.isSafeInteger(identity.revision) && identity.revision >= 0 ? identity.revision : null;
    }
    const expected = { runId: checked.runId, revision: payload.revision,
      attempt: resolved.attempt, candidateId: resolved.meta.candidate.id };
    if (!expected || expected.runId !== checked.runId
      || !Number.isInteger(expected.revision)
      || (recordedRevision !== null && expected.revision !== recordedRevision)
      || expected.attempt !== resolved.attempt
      || expected.candidateId !== payload.candidateId || resolved.meta.candidate.id !== payload.candidateId) {
      return fail(CODES.WORKSPACE_INVALID, '采用请求与当前项目的最新候选不一致');
    }
    const dry = latestDryRun(resolved.attemptDir);
    const isUserAcceptedCandidate = dry.ok && dry.evidence.previewOnly === true;
    if (!isUserAcceptedCandidate) {
      if (!dry.ok) return fail(dry.code, dry.message);
      const staticGates = staticGateOf(dry.evidence);
      if (!staticGates.ok) {
        return fail(CODES.STATIC_GATES_FAILED, '静态门禁未通过，不能采用这个候选', { code: staticGates.code });
      }
    }
    const runtime = latestRuntimeEvidence(resolved.attemptDir);
    const recordedRuntime = runtime && isPlainObject(runtime.evidence) ? runtime.evidence : null;
    const runtimeStatus = recordedRuntime && RUNTIME_STATUSES.includes(recordedRuntime.status)
      ? recordedRuntime.status
      : 'NOT_RUN';
    // B1：证据必须属于当前候选（否则就是重建后用旧证据冒充）。
    if (recordedRuntime && !isUserAcceptedCandidate) {
      const evidenceCandidate = isPlainObject(recordedRuntime.candidate) ? recordedRuntime.candidate : null;
      const expected = resolved.meta.candidate;
      if (!evidenceCandidate
        || evidenceCandidate.id !== expected.id
        || evidenceCandidate.version !== expected.version
        || evidenceCandidate.integrity !== expected.integrity) {
        return fail(
          CODES.RUNTIME_EVIDENCE_STALE,
          '微信运行时证据不属于当前候选（候选可能已重建）；请重新验证后再采用',
          { runtimeStatus: 'NOT_RUN' },
        );
      }
    }
    // 用户验收制：候选的 integrity 以「此刻磁盘上的真实候选树」为准（代码编辑后 attempt.json
    // 里的旧摘要已过期）；沿用旧摘要会让重开/导出把刚验收的候选判成漂移。
    const adoptedIntegrity = isUserAcceptedCandidate
      ? currentCandidateIntegrity(resolved.attemptDir)
      : resolved.meta.candidate.integrity;
    const partialConfirmed = payload.partialConfirmed === true;
    // B1：FAIL 一律拒绝，partial 确认不覆盖真实失败。
    if (!isUserAcceptedCandidate && runtimeStatus === 'FAIL') {
      return fail(
        CODES.RUNTIME_FAILED,
        '微信验证结果是 FAIL（真实编译或关键交互未通过）；该候选不能采用，确认 partial 也不能覆盖',
        { runtimeStatus },
      );
    }
    if (!isUserAcceptedCandidate && runtimeStatus !== RUNTIME_PASS && !partialConfirmed) {
      return fail(
        CODES.PARTIAL_CONFIRM_REQUIRED,
        '微信验证未完成；采用前需要单独确认 partial',
        { runtimeStatus },
      );
    }
    const adoption = {
      integrity: adoptedIntegrity,
      schemaVersion: ADOPTION_SCHEMA_VERSION,
      status: 'adopted',
      projectId: checked.projectId,
      runId: checked.runId,
      attempt: resolved.attempt,
      candidateId: resolved.meta.candidate.id,
      candidateVersion: resolved.meta.candidate.version,
      staticGates: 'pass',
      userAccepted: isUserAcceptedCandidate,
      runtimeStatus,
      partialConfirmed: isUserAcceptedCandidate ? false : (runtimeStatus === RUNTIME_PASS ? false : partialConfirmed),
      evidence: recordedRuntime
        ? {
          dirName: runtime.dirName,
          generatedAt: bounded(recordedRuntime.generatedAt, 40) || null,
        }
        : null,
      adoptedAt: new Date(state.now()).toISOString(),
    };
    try {
      const written = state.workspace.writeJsonAtomic(path.join(resolved.attemptDir, 'adopted.json'), adoption);
      if (!written.ok) return fail(CODES.ADOPT_FAILED, '采用记录写入失败：' + bounded(written.message || written.code, 120));
    } catch (error) {
      return fail(CODES.ADOPT_FAILED, '采用记录写入异常：' + boundedDetail(error));
    }
    return ok({
      adoption: {
        candidateId: adoption.candidateId,
        candidateVersion: adoption.candidateVersion,
        attempt: adoption.attempt,
        integrity: adoption.integrity,
        runtimeStatus,
        userAccepted: adoption.userAccepted,
        partialConfirmed: adoption.partialConfirmed,
        adoptedAt: adoption.adoptedAt,
        recordRelative: relativeInside(state.userDataDir, path.join(resolved.attemptDir, 'adopted.json')),
      },
      // B1：非 PASS 的采用只是「部分采用」，不得在任何呈现层被叫作验收通过。
      message: isUserAcceptedCandidate
        ? '候选已由用户验收并采用；未运行微信实时验收'
        : (runtimeStatus === RUNTIME_PASS
          ? '候选已采用（微信运行时验证 PASS）'
          : '已记录为部分采用（微信验证 ' + runtimeStatus + '），不构成验收通过'),
    });
  }

  async function discardCandidate(event, payload) {
    const checked = validateAttemptPayload(payload, 'frontend:discard-candidate');
    if (checked.error) return checked.error;
    const resolved = resolveAttempt(state, payload);
    if (resolved.error) return resolved.error;
    if (state.activeByProject.has(checked.projectId)) {
      return fail(CODES.BUSY, '这个项目有任务在运行，等它结束再放弃候选');
    }
    const record = {
      schemaVersion: DISCARD_SCHEMA_VERSION,
      projectId: checked.projectId,
      runId: checked.runId,
      attempt: resolved.attempt,
      candidateId: resolved.meta.candidate.id,
      discardedAt: new Date(state.now()).toISOString(),
    };
    try {
      const written = state.workspace.writeJsonAtomic(path.join(resolved.attemptDir, 'discarded.json'), record);
      if (!written.ok) return fail(CODES.DISCARD_FAILED, '放弃记录写入失败：' + bounded(written.message || written.code, 120));
    } catch (error) {
      return fail(CODES.DISCARD_FAILED, '放弃记录写入异常：' + boundedDetail(error));
    }
    return ok({
      discarded: true,
      candidateId: record.candidateId,
      attempt: record.attempt,
      discardedAt: record.discardedAt,
    });
  }

  async function cancelRun(event, payload) {
    const unknown = checkUnknownKeys(payload, ALLOWED_KEYS['frontend:cancel-run']);
    if (unknown.length) return fail(CODES.PAYLOAD_INVALID, '不认识的参数：' + unknown.join(','));
    const projectId = payload && typeof payload.projectId === 'string' ? payload.projectId : '';
    const runId = payload && typeof payload.runId === 'string' ? payload.runId : '';
    let session = null;
    if (runId) session = state.activeByRun.get(runId) || null;
    if (!runId && projectId) session = state.activeByProject.get(projectId) || null;
    if (projectId && session && session.projectId !== projectId) return fail(CODES.NO_ACTIVE_RUN, '任务不属于该项目');
    if (projectId && state.latestCandidate.get(projectId)?.runId === runId) state.latestCandidate.set(projectId, { runId: null });
    if (!session) return fail(CODES.NO_ACTIVE_RUN, '没有可取消的任务（可能已经结束）');
    cancelSession(state, session);
    return ok({ cancelled: true, runId: session.runId, projectId: session.projectId, stage: session.stage });
  }

  const handlers = {
    'frontend:analyze': analyze,
    'frontend:build-candidate': buildCandidate,
    'frontend:validate-candidate': validateCandidate,
    'frontend:restore-candidate': restoreCandidate,
    'frontend:verify-candidate': verifyCandidate,
    'frontend:adopt-candidate': adoptCandidate,
    'frontend:discard-candidate': discardCandidate,
    'frontend:cancel-run': cancelRun,
  };

  /**
   * 视图层只通过这里拿状态（测试用；主进程本身不需要暴露）。
   * `codeLoopHandlers` 默认是空对象：只有主进程开启 code-loop 运行时才会多出该通道。
   * `handlers` = 既有 8 个语义通道（顺序不变）+ 显式开启时追加的 code-loop 通道。
   */
  const codeLoopHandlers = createCodeLoopHandlers(state, opts, reconstruct);
  return {
    handlers: Object.assign({}, handlers, codeLoopHandlers),
    codeLoopHandlers,
    state,
    getActive: state.getActive,
  };
}

/* ------------------------------------------------------------------ *
 * T3：编辑—验证循环（code-loop）通道
 * ------------------------------------------------------------------ */

/**
 * 契约 issues[].code 只接受 `patterns.errorCode`（`^[A-Z][A-Z0-9_]{2,63}$`）。
 *
 * 服务端 `parseIssues` 用 `assertExactKeys` + 该正则严格校验，一旦透传
 * 'invalid' / 'missing' 这类小写码（adoption 侧口径），整轮会被 400 拒并误标成
 * REQUEST_INVALID。所以在把 dry-run / 运行验证的证据交回循环前，这里统一归一：
 * 能匹配原样保留；不能匹配就映射成稳定的 `CODE_LOOP_*` 大写码，原文只留在脱敏后的
 * message 里（issues 只允许 code/path/message 三个键）。
 */
function normalizeCodeLoopCodeValue(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text !== '' && FRONTEND_CODE_EDIT_ERROR_CODE_PATTERN.test(text)) {
    return { code: text, mappedFrom: null };
  }
  const upper = text.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const derived = ('CODE_LOOP_' + upper).slice(0, 64);
  if (upper !== '' && FRONTEND_CODE_EDIT_ERROR_CODE_PATTERN.test(derived)) {
    return { code: derived, mappedFrom: text };
  }
  return { code: 'CODE_LOOP_ISSUE_UNCLASSIFIED', mappedFrom: text === '' ? null : text };
}

function normalizeCodeLoopIssues(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!isPlainObject(item)) continue;
    const normalized = normalizeCodeLoopCodeValue(item.code);
    const entry = { code: normalized.code };
    if (typeof item.path === 'string' && item.path !== '') entry.path = bounded(item.path, 160);
    const message = typeof item.message === 'string' ? sanitizeCodeLoopText(item.message, 120) : '';
    const prefix = normalized.mappedFrom ? '原码 ' + sanitizeCodeLoopText(normalized.mappedFrom, 40) + '：' : '';
    if (prefix || message) entry.message = bounded(prefix + message, 160);
    out.push(entry);
  }
  return out;
}

/** 只擦控制字符与绝对路径/dataURL，不尝试理解内容。 */
function sanitizeCodeLoopText(value, max) {
  const text = String(value)
    .replace(/data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]+/gi, '<redacted-data-url>')
    .replace(/\b[A-Za-z]:[\\/][^\s"']*/g, '<local-path>')
    .replace(/[\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** 把一份 dry-run / 运行验证 / 对照结果里的 code 类字段全部归一后再交给循环。 */
function normalizeCodeLoopResult(result) {
  if (!isPlainObject(result)) return result;
  const out = Object.assign({}, result);
  if (typeof out.code === 'string') out.code = normalizeCodeLoopCodeValue(out.code).code;
  if (Array.isArray(out.issues)) out.issues = normalizeCodeLoopIssues(out.issues);
  for (const key of ['pages', 'interactions']) {
    if (!Array.isArray(out[key])) continue;
    out[key] = out[key].map((item) => (isPlainObject(item) && typeof item.code === 'string'
      ? Object.assign({}, item, { code: normalizeCodeLoopCodeValue(item.code).code })
      : item));
  }
  return out;
}

const CODE_LOOP_CHANNEL = 'frontend:run-code-loop';
// T7：Base 真源 → 新 attempt 的物化入口（逻辑在该模块内，IPC 只注入成 start）。
const baseCandidate = require('./frontend-reconstruct/base-candidate.cjs');
// 契约事实源（不手写正则）：issues[].code 只接受 patterns.errorCode。
const CODE_EDIT_CONTRACT = require('./frontend-reconstruct/code-edit-contract.generated.cjs');
const FRONTEND_CODE_EDIT_ERROR_CODE_PATTERN = CODE_EDIT_CONTRACT.ERROR_CODE_PATTERN instanceof RegExp
  ? CODE_EDIT_CONTRACT.ERROR_CODE_PATTERN
  : /^[A-Z][A-Z0-9_]{2,63}$/;
/** 服务端一轮最多认这么多候选文件（契约 `limits.requestLimits.maxCandidateFiles`）。 */
const CODE_EDIT_MAX_CANDIDATE_FILES = Number.isInteger(
  CODE_EDIT_CONTRACT.LIMITS
  && CODE_EDIT_CONTRACT.LIMITS.requestLimits
  && CODE_EDIT_CONTRACT.LIMITS.requestLimits.maxCandidateFiles,
)
  ? CODE_EDIT_CONTRACT.LIMITS.requestLimits.maxCandidateFiles
  : 32;
/** 单轮清单里给静态资源预留的席位：宁可少送几个源码文件，也不让模型「看不见图」。 */
const CODE_EDIT_ASSET_SLOTS = 8;
const CODE_EDIT_PAGE_SLOTS = 14;
const CODE_EDIT_COMPONENT_SLOTS = 6;
const CODE_EDIT_SCAN_BYTES = 64 * 1024;
const CODE_EDIT_COMPONENT_REF = /components\/([A-Za-z0-9._-]{1,64})\//g;

/**
 * 候选文件清单（送服务端的 `candidateFiles`）。
 *
 * 模型看不到候选里的静态资源，只能从这份清单知道「有哪些图」，所以顺序是有意的：
 *   目标页文件 → 目标页真正引用到的组件 → `assets/**` 静态资源 → 其余文件。
 * `assets/**` 有固定席位（`CODE_EDIT_ASSET_SLOTS`），不会被前面的源码文件挤光。
 * 只读路径与字节数，**不读正文**（组件引用扫描只读目标页的 wxml/json，读后即弃）。
 */
function buildCodeLoopCandidateFiles(input) {
  const source = isPlainObject(input) ? input : {};
  const root = typeof source.root === 'string' ? source.root : '';
  const pageIds = Array.isArray(source.pageIds)
    ? source.pageIds.filter((page) => typeof page === 'string' && page !== '').slice(0, CONTRACT_LIMITS.maxTargetPages)
    : [];
  if (root === '' || !path.isAbsolute(root)) {
    return { ok: false, code: CODES.CODE_LOOP_FAILED, message: '候选目录不可用' };
  }
  const listed = require('./frontend-reconstruct/code-edit.cjs').listTree(root);
  if (!listed.ok) {
    return { ok: false, code: CODES.CODE_LOOP_FAILED, message: '候选文件清单不可用' };
  }
  const all = listed.files.map((relative) => relative.replace(/\\/g, '/')).sort();
  const bytesOf = (relative) => {
    try {
      return fs.statSync(path.join(root, relative)).size;
    } catch (error) {
      return 0;
    }
  };
  const entryOf = (relative) => ({ path: relative, bytes: bytesOf(relative) });

  const isPageFile = (relative) => pageIds.some((page) => relative.startsWith('pages/' + page + '/'));
  const isAsset = (relative) => relative.startsWith('assets/');
  const isComponent = (relative) => relative.startsWith('components/');

  const pageFiles = all.filter(isPageFile);
  // 目标页引用到的组件：只扫目标页的 wxml/json，扫不到就当没有（不猜）。
  const referenced = new Set();
  for (const relative of pageFiles) {
    if (!/\.(?:wxml|json)$/.test(relative)) continue;
    let text = '';
    try {
      const size = bytesOf(relative);
      if (size > CODE_EDIT_SCAN_BYTES) continue;
      text = fs.readFileSync(path.join(root, relative), 'utf8');
    } catch (error) {
      continue;
    }
    CODE_EDIT_COMPONENT_REF.lastIndex = 0;
    let match = CODE_EDIT_COMPONENT_REF.exec(text);
    while (match) {
      referenced.add(match[1]);
      match = CODE_EDIT_COMPONENT_REF.exec(text);
    }
  }
  const componentFiles = all.filter((relative) => isComponent(relative)
    && Array.from(referenced).some((name) => relative.startsWith('components/' + name + '/')));
  const assetFiles = all.filter(isAsset);

  const picked = [];
  const push = (list, limit) => {
    let added = 0;
    for (const relative of list) {
      if (added >= limit) break;
      if (picked.length >= CODE_EDIT_MAX_CANDIDATE_FILES) break;
      if (picked.some((entry) => entry.path === relative)) continue;
      picked.push(entryOf(relative));
      added += 1;
    }
  };
  push(pageFiles, CODE_EDIT_PAGE_SLOTS);
  push(componentFiles, CODE_EDIT_COMPONENT_SLOTS);
  // 静态资源：先占满自己的席位（不参与「其余」竞争），保证不会被静默丢光。
  push(assetFiles, CODE_EDIT_ASSET_SLOTS);
  // 剩余预算：按 path 顺序补满（含未被引用的组件、超出租目标页席位的页面文件等）。
  push(all, CODE_EDIT_MAX_CANDIDATE_FILES);
  return {
    ok: true,
    files: picked.slice(0, CODE_EDIT_MAX_CANDIDATE_FILES),
    // 便于测试/诊断：清单里到底有没有静态资源。
    counts: {
      total: all.length,
      pages: pageFiles.length,
      components: componentFiles.length,
      assets: assetFiles.length,
      assetsIncluded: picked.filter((entry) => entry.path.startsWith('assets/')).length,
    },
  };
}
// 单轮 code-turn 在服务端是「一次模型调用」，实测 20–70 秒；这里给足 120 秒，
// 超时按端点级错误码回到循环里处理（不在这里假装成功）。
const CODE_LOOP_TURN_TIMEOUT_MS = 120 * 1000;

/** code-loop 内部阶段 → 渲染进程既有 stage 白名单（`e0UiContract.mjs`）里的名字。 */
const CODE_LOOP_PROGRESS_STAGE = Object.freeze({
  start: 'materialize',
  round: 'plan',
  apply: 'edit',
  project: 'write',
  'dry-run': 'compose',
  verify: 'wechat',
  observable: 'observable',
  'round-pass': 'done',
  done: 'done',
});

/**
 * 构造 code-loop 通道处理器。
 *
 * **默认不注册**：只有主进程显式开启（`enableCodeLoop: true`）或注入自己的传输层
 * （`codeLoopTransport`）时才存在该通道 —— 不凭空给出一个跑不起来的通道，
 * 也让既有 8 个语义 channel 的冻结断言保持不变。
 *
 * 渲染进程能给的只有 projectId/runId/attempt、目标页、可选的 1 张参考图、
 * 已确认的补充要求与轮次/墙钟上限；目录、通道串、命令一律给不了。
 */
function createCodeLoopHandlers(state, opts, reconstruct) {
  const options = isPlainObject(opts) ? opts : {};
  const enabled = options.enableCodeLoop === true || typeof options.codeLoopTransport === 'function';
  if (!enabled) return {};
  const codeLoop = require('./frontend-reconstruct/code-loop.cjs');

  /** 服务端上下文：与 analyze 同一条取配置 / 取会话凭证的路径，不新增网络能力。 */
  async function resolveServerContext() {
    let config = {};
    try {
      config = await state.resolveConfig(state);
    } catch (error) {
      config = {};
    }
    if (config && config.agentTransport === 'mock') {
      return {
        error: fail(CODES.CODE_LOOP_UNAVAILABLE, '当前是本地模拟模式，没有真实代码补丁能力；请先在设置里接入后端'),
      };
    }
    if (typeof state.fetchImpl !== 'function') {
      return { error: fail(CODES.CODE_LOOP_UNAVAILABLE, '主进程没有可用的 HTTP 客户端') };
    }
    const baseUrl = typeof config.apiBaseUrl === 'string' && /^https?:\/\//.test(config.apiBaseUrl)
      ? config.apiBaseUrl.replace(/\/+$/, '')
      : 'http://127.0.0.1:3000/api/v1';
    let authorization = null;
    if (state.credentials && typeof state.credentials.getAuthorization === 'function') {
      const credential = await state.credentials.getAuthorization(baseUrl);
      if (!credential || credential.ok !== true) {
        return { error: fail(CODES.CODE_LOOP_UNAVAILABLE, '本地会话不可用（可能已过期或后端未启动），请重新连接后重试') };
      }
      authorization = credential.authorization;
    }
    if (typeof authorization !== 'string' || !authorization) {
      return { error: fail(CODES.CODE_LOOP_UNAVAILABLE, '缺少本地会话凭证，请重新连接本地服务后重试') };
    }
    return { baseUrl, authorization };
  }

  /**
   * code-turn 传输：只发契约字段，错误码原样交回循环分类（不在这里改语义）。
   *
   * 2026-12-07 新增「401 → 重新申请本地会话 → 只重试一次」：
   * 服务端的桌面短期会话是**进程内内存表**（`getSharedDesktopStore()`），
   * 服务端一重启（改配置、重新编译、验证提示词…）旧 token 立即失效。
   * 旧实现把凭证固定在闭包里，遇到 401 只会上报 `AUTH_INVALID`，
   * 用户看到「编辑—验证循环未通过」却不知道是凭证问题，只能手动重启桌面。
   * 这里只在 401/403 时重连一次：既能自愈，又不会变成无限重试风暴。
   */
  function createCodeTurnTransport(context, session) {
    const url = context.baseUrl + '/agent/frontend-reconstruct/code-turn';
    return async (request) => {
      // 从 context 读（而不是闭包快照）：重连后把新 token 回写 context，
      // 后续轮次才不会又用回已经失效的旧 token。
      let authorization = context.authorization;
      let reconnected = false;
      for (;;) {
        const controller = new AbortController();
        const timer = setTimeout(() => {
          try {
            controller.abort();
          } catch (error) {
            /* 中止失败由下面的 catch 兜住 */
          }
        }, CODE_LOOP_TURN_TIMEOUT_MS);
        const watcher = setInterval(() => {
          if (session.signal.cancelled) {
            try {
              controller.abort();
            } catch (error) {
              /* 同上 */
            }
          }
        }, 100);
        try {
        const response = await state.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            Accept: 'application/json',
            'X-Agent-Contract': CODE_EDIT_CONTRACT.CONTRACT_VERSION,
            Authorization: authorization,
          },
          body: JSON.stringify(request),
          signal: controller.signal,
        });
        const status = Number(response && response.status) || 0;
        let text = '';
        if (response && typeof response.text === 'function') text = await response.text();
        else if (response && typeof response.json === 'function') text = JSON.stringify(await response.json());
        if (typeof text !== 'string' || text.length > MAX_RESPONSE_BYTES) {
          return { ok: false, code: CODES.CODE_LOOP_FAILED };
        }
        let parsed = null;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch (error) {
            parsed = null;
          }
        }
        if (status >= 200 && status < 300) {
          const proposal = isPlainObject(parsed) && isPlainObject(parsed.proposal) ? parsed.proposal : null;
          if (!proposal) return { ok: false, code: CODES.CODE_LOOP_FAILED };
          return { ok: true, proposal, requestId: parsed.requestId || null, turn: parsed.turn || null };
        }
        const upstream = isPlainObject(parsed) && typeof parsed.code === 'string' && /^[A-Z0-9_]{3,60}$/.test(parsed.code)
          ? parsed.code
          : null;
        if (session.signal.cancelled || status === 499) {
          return { ok: false, code: upstream || codeLoop.TURN_ERROR_CODES.ABORTED };
        }
        // 凭证失效（服务端重启后桌面短期会话表被清空）：重新申请一次会话再试。
        // 只重连一次 —— 第二次仍 401 就如实上报，避免无限重试风暴。
        if ((status === 401 || status === 403) && !reconnected
          && state.credentials && typeof state.credentials.getAuthorization === 'function') {
          reconnected = true;
          if (typeof state.credentials.invalidate === 'function') state.credentials.invalidate();
          const refreshed = await state.credentials.getAuthorization(context.baseUrl);
          if (refreshed && refreshed.ok === true && typeof refreshed.authorization === 'string'
            && refreshed.authorization !== '' && refreshed.authorization !== authorization) {
            authorization = refreshed.authorization;
            // 回写 context：本轮之后的所有轮次都用新 token，不再碰已失效的旧值。
            context.authorization = refreshed.authorization;
            continue;
          }
        }
        return {
          ok: false,
          code: upstream || CODES.CODE_LOOP_FAILED,
          message: isPlainObject(parsed) && typeof parsed.message === 'string' ? bounded(parsed.message, MAX_MESSAGE_CHARS) : null,
          status,
        };
      } catch (error) {
        if (session.signal.cancelled) return { ok: false, code: codeLoop.TURN_ERROR_CODES.ABORTED };
        if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
          return { ok: false, code: codeLoop.TURN_ERROR_CODES.TIME_LIMIT };
        }
        return { ok: false, code: CODES.CODE_LOOP_FAILED, message: boundedDetail(error) };
      } finally {
        clearTimeout(timer);
        clearInterval(watcher);
      }
      }
    };
  }

  async function runCodeLoopChannel(event, payload) {
    const unknown = checkUnknownKeys(payload, ALLOWED_KEYS[CODE_LOOP_CHANNEL]);
    if (unknown.length) return fail(CODES.PAYLOAD_INVALID, '不认识的参数：' + unknown.join(','));
    const projectId = payload.projectId;

    // ---- 起点模式：既有 attempt，或直接按 Base 真源物化一个新 attempt ----
    const requestedAttempt = payload.attempt;
    const hasAttempt = Number.isInteger(requestedAttempt);
    if (requestedAttempt !== undefined && requestedAttempt !== null && !hasAttempt) {
      return fail(CODES.ATTEMPT_INVALID, 'attempt 必须是 1–9999 的整数；要从 Base 起跑请留空');
    }
    const requestedMode = typeof payload.mode === 'string' ? payload.mode : null;
    if (requestedMode !== null && requestedMode !== 'base' && requestedMode !== 'attempt') {
      return fail(CODES.PAYLOAD_INVALID, "mode 只支持 'base' 或 'attempt'");
    }
    const mode = requestedMode || (hasAttempt ? 'attempt' : 'base');
    if (mode === 'attempt' && !hasAttempt) {
      return fail(CODES.ATTEMPT_INVALID, 'mode=attempt 时必须给出 attempt');
    }
    if (mode === 'base' && hasAttempt) {
      return fail(CODES.PAYLOAD_INVALID, 'mode=base 不接受 attempt（attempt 由主进程分配）');
    }

    let runId = typeof payload.runId === 'string' && payload.runId !== '' ? payload.runId : null;
    let context = null;
    if (mode === 'attempt') {
      const resolved = resolveAttempt(state, payload);
      if (resolved.error) return resolved.error;
      runId = resolved.paths.runId;
      context = {
        mode,
        attemptDir: resolved.attemptDir,
        attempt: resolved.attempt,
        meta: resolved.meta,
        candidate: { id: resolved.meta.candidate.id, version: resolved.meta.candidate.version },
      };
    } else {
      // Base 起跑：projectId/runId 的形态仍按既有白名单校验，不放松；
      // runId 缺省时由主进程分配（与物化函数同一个生成器）。
      if (!PROJECT_ID_PATTERN.test(projectId)) {
        return fail(CODES.WORKSPACE_INVALID, 'projectId 形态不合法');
      }
      if (runId === null) runId = baseCandidate.defaultRunId(() => state.now());
      if (!state.workspace.RUN_ID_PATTERN.test(runId)) {
        return fail(CODES.WORKSPACE_INVALID, 'runId 形态不合法');
      }
      context = {
        mode,
        attemptDir: null,
        attempt: null,
        meta: null,
        candidate: { id: '', version: '' },
      };
    }

    const rounds = codeLoop.resolveRounds(payload.maxRounds);
    if (!rounds.ok) return fail(CODES.PAYLOAD_INVALID, rounds.message);
    const wallClock = codeLoop.resolveWallClock(payload.wallClockMs);
    if (!wallClock.ok) return fail(CODES.PAYLOAD_INVALID, wallClock.message);
    const pages = normalizeTargetPages(payload.targetPages === undefined ? ['home'] : payload.targetPages);
    if (!pages.ok) return pages;
    let image = null;
    if (payload.image !== undefined) {
      const normalized = normalizeImage(payload.image);
      if (!normalized.ok) return normalized;
      image = normalized.value;
    }
    if (payload.instructions !== undefined && typeof payload.instructions !== 'string') {
      return fail(CODES.PAYLOAD_INVALID, 'instructions 必须是字符串');
    }

    const slot = acquireSlot(state, event, projectId, runId);
    if (slot.error) return slot.error;
    const session = slot.session;
    emitProgress(state, session, CODE_LOOP_PROGRESS_STAGE.start);
    let startFailure = null;
    try {
      let transport = null;
      if (typeof options.codeLoopTransport === 'function') {
        transport = options.codeLoopTransport;
      } else {
        const context = await resolveServerContext();
        if (context.error) return context.error;
        transport = createCodeTurnTransport(context, session);
      }

      // 起点物化（只在 Base 模式注入）：逻辑留在 base-candidate.cjs，
      // code-loop.cjs 只认识 `start()` 这个依赖，不知道 Base 是什么。
      // 循环保证 start 在一次运行里只调用一次（见 code-loop.cjs 的起点分支）。
      const start = mode === 'base'
        ? async () => {
          const materialized = baseCandidate.materializeBaseCandidate({
            userDataDir: state.userDataDir,
            projectId,
            runId,
            now: () => state.now(),
            ...(typeof options.baseSrcDir === 'string' ? { baseSrcDir: options.baseSrcDir } : {}),
            ...(typeof options.baseVersion === 'string' ? { baseVersion: options.baseVersion } : {}),
          });
          if (!materialized || materialized.ok !== true) {
            startFailure = {
              code: (materialized && materialized.code) || CODES.CODE_LOOP_FAILED,
              message: (materialized && materialized.message) || 'Base 骨架物化失败',
            };
            return { ok: false, code: startFailure.code, message: startFailure.message };
          }
          // 物化后立刻过一遍既有归属/路径校验：run.json 刚登记，必须能解析成「本应用创建」，
          // 且 attempt 目录不得逃逸出本 run 的 attempts 目录。
          const owned = resolveAttempt(state, { projectId, runId, attempt: materialized.attempt });
          if (owned.error) {
            startFailure = { code: owned.error.code, message: owned.error.message };
            return { ok: false, code: owned.error.code, message: owned.error.message };
          }
          context.attemptDir = owned.attemptDir;
          context.attempt = owned.attempt;
          context.meta = owned.meta;
          context.candidate.id = owned.meta.candidate.id;
          context.candidate.version = owned.meta.candidate.version;
          return { ok: true, attempt: owned.attempt, attemptDir: owned.attemptDir };
        }
        : null;

      const candidate = context.candidate;

      const dryRunFor = async (input) => {
        // 2026-12-07（B 方案）：code-edit 链路的候选本身就是一棵完整可运行的小程序工程，
        // 不再交给 Composer 编排（那套对 frontend-pack 资产有 DSL 时代的 7 道内容闸：
        // 禁 script/import、禁新增组件、禁改绑组件路径…会把 AI 的正常写法判成非法）。
        // 改为「工程自身校验」：mini:check + 引用自洽，详见 code-edit-dry-run.cjs。
        //
        // 注入点：优先用 options.codeEditDryRun（测试/诊断可替换），否则用生产实现。
        // 这样既不破坏既有测试的注入习惯，也不给生产路径留第二份实现。
        const runner = typeof options.codeEditDryRun === 'function'
          ? options.codeEditDryRun
          : require('./frontend-reconstruct/code-edit-dry-run.cjs').runCodeEditDryRun;
        const dryRunResult = await runner({
          attemptDir: input.attemptDir,
          projection: isPlainObject(input && input.projection) ? input.projection : {},
          round: input.round,
          signal: session.signal,
        });
        // 回灌前归一 code（服务端只认契约 errorCode 正则）。
        return normalizeCodeLoopResult(dryRunResult);
      };

      const verifyFor = async (input) => {
        const dry = isPlainObject(input && input.dryRun) ? input.dryRun : {};
        const artifacts = isPlainObject(dry.artifacts) ? dry.artifacts : {};
        const projectDir = typeof artifacts.outputDir === 'string' && artifacts.outputDir
          ? artifacts.outputDir
          : path.join(input.attemptDir, 'candidate');
        const evidenceDir = typeof input.evidenceDir === 'string' && input.evidenceDir
          ? input.evidenceDir
          : path.join(input.attemptDir, 'verification', 'runtime');
        const verifyResult = await reconstruct.verifyRuntimeCandidate({
          projectDir,
          privateRoot: input.attemptDir,
          evidenceDir,
          shotsDir: path.join(evidenceDir, 'shots'),
          signal: session.signal,
          candidate: {
            id: context.meta.candidate.id,
            version: context.meta.candidate.version,
            integrity: context.meta.candidate.integrity,
          },
        });
        // 验证证据里的 code 同样先归一：终态语义（PASS/FAIL/BLOCKED/NOT_RUN）不变，
        // 只是保证任何回灌码都能被服务端契约接受。
        return normalizeCodeLoopResult(verifyResult);
      };

      // 服务端看不到候选里的静态资源，只能靠 `candidateFiles` 知道有哪些图：
      // 默认清单只送源码后缀，所以这里换成「目标页 → 组件 → assets → 其余」的有序清单。
      const listFilesFor = (input) => {
        const attemptDir = isPlainObject(input) && typeof input.attemptDir === 'string'
          ? input.attemptDir
          : context.attemptDir;
        if (typeof attemptDir !== 'string') {
          return { ok: false, code: CODES.CODE_LOOP_FAILED, message: '缺少候选目录' };
        }
        const rootRelative = isPlainObject(input) && typeof input.rootRelative === 'string'
          ? input.rootRelative
          : 'candidate';
        const built = buildCodeLoopCandidateFiles({
          root: path.resolve(attemptDir, rootRelative),
          pageIds: pages.value,
        });
        return built.ok ? { ok: true, files: built.files } : built;
      };

      const result = await codeLoop.runCodeLoop({
        // 仅测试/诊断注入：dry-run 之外的落盘/投影/回滚替身只能这样进来，
        // 显式键在后面覆盖，生产路径（main.cjs）不会传这个字段。
        ...(isPlainObject(options.codeLoopDeps) ? options.codeLoopDeps : {}),
        // 测试替换了 listFiles 就尊重它；否则用上面这份「带静态资源」的清单。
        ...(isPlainObject(options.codeLoopDeps) && typeof options.codeLoopDeps.listFiles === 'function'
          ? {}
          : { listFiles: listFilesFor }),
        ...(context.attemptDir ? { attemptDir: context.attemptDir, attempt: context.attempt } : {}),
        ...(start ? { start } : {}),
        candidate,
        targetPages: pages.value,
        images: image ? [image] : [],
        instructions: typeof payload.instructions === 'string' ? payload.instructions.slice(0, 500) : '',
        maxRounds: rounds.rounds,
        wallClockMs: wallClock.wallClockMs,
        // 唯一流程：生成候选后交给用户验收，不调用微信实时验证或据此卡采用。
        previewOnly: payload.previewOnly !== false,
        signal: session.signal,
        transport,
        dryRun: dryRunFor,
        verify: verifyFor,
        compare: (input) => codeLoop.defaultCompare(input),
        onEvent: (roundEvent) => {
          const stage = roundEvent && CODE_LOOP_PROGRESS_STAGE[roundEvent.stage];
          if (stage) emitProgress(state, session, stage, roundEvent.round);
        },
      });

      const status = RUNTIME_STATUSES.includes(result && result.status) ? result.status : 'NOT_RUN';
      const resultAttempt = Number.isInteger(result && result.attempt) ? result.attempt : context.attempt;
      const resultAttemptDir = typeof (result && result.attemptDir) === 'string' && result.attemptDir !== ''
        ? result.attemptDir
        : context.attemptDir;
      const attemptRelativePath = resultAttemptDir ? attemptRelative(state, resultAttemptDir) : null;
      const evidenceRelative = attemptRelativePath && result && result.evidence && typeof result.evidence.relative === 'string'
        ? attemptRelativePath + '/' + result.evidence.relative
        : null;
      // 起点物化本身失败时，如实回传 base-candidate 的结构化码（而不是笼统的 CODE_LOOP_*）。
      const startFailed = status === 'NOT_RUN' && startFailure !== null;
      // runId 只来自主进程：base 模式用本次生成（已在入口按 RUN_ID_PATTERN 校验）的值，
      // attempt 模式用 workspace 解析出来的值。渲染进程给不了任意串。
      const resultRunId = typeof runId === 'string' && RUN_ID_PATTERN.test(runId) ? runId : null;
      return ok({
        // ok 永远只代表「脚本级验证通过」；本链路已不做脚本验收，所以恒为 false。
        // 候选是否真的落盘由 candidateGenerated 表达，是否可用由用户自己验收决定。
        ok: false,
        candidateGenerated: Boolean(result && result.code === codeLoop.CODES.PREVIEW_ONLY),
        status,
        mode,
        // UI 回填过程卡要用：本次真正跑的 attempt 号（Base 模式下由主进程新分配）。
        attempt: resultAttempt,
        // UI 要「重跑同一 attempt」必须知道 runId（Base 模式下是主进程新生成的 frun-base-*）。
        runId: resultRunId,
        code: startFailed
          ? startFailure.code
          : (bounded(result && result.code, 60) || CODES.CODE_LOOP_FAILED),
        summary: startFailed ? bounded(startFailure.message, MAX_MESSAGE_CHARS) : bounded(result && result.summary, MAX_MESSAGE_CHARS),
        rounds: Number.isInteger(result && result.rounds) ? result.rounds : 0,
        // 静态编译是否通过只是事实，不是采用门禁（采用由用户自己验收）。
        staticOk: result && result.staticOk === true,
        turns: Number.isInteger(result && result.turns) ? result.turns : 0,
        runtimeStatus: status,
        // PASS 只来自真实 verifyRuntime；其它状态一律如实回传，不提供"部分通过"字段。
        message: result && result.code === codeLoop.CODES.PREVIEW_ONLY
          ? '候选已生成，未运行微信实时验收；请预览后自行验收'
          : '候选生成未完成：' + status,
        issues: (Array.isArray(result && result.issues) ? result.issues : []).slice(0, MAX_ISSUES).map((issue) => ({
          code: bounded(issue && issue.code, 60) || CODES.CODE_LOOP_FAILED,
          path: issue && typeof issue.path === 'string' ? bounded(issue.path, 160) : null,
          message: issue && typeof issue.message === 'string' ? bounded(issue.message, MAX_MESSAGE_CHARS) : null,
        })),
        rollback: result && result.rollback
          ? {
            ok: result.rollback.ok === true,
            round: Number.isInteger(result.rollback.round) ? result.rollback.round : null,
            snapshotId: bounded(result.rollback.snapshotId, 60) || null,
          }
          : null,
        evidenceRelative,
      });
    } catch (error) {
      return fail(CODES.CODE_LOOP_FAILED, '编辑—验证循环异常：' + boundedDetail(error));
    } finally {
      releaseSlot(state, session);
    }
  }

  return { [CODE_LOOP_CHANNEL]: runCodeLoopChannel };
}

function registerFrontendReconstructIpc(ipcMain, options) {
  const created = createFrontendReconstructIpc(options);
  Object.entries(created.handlers).forEach(([channel, handler]) => {
    ipcMain.handle(channel, async (event, payload) => {
      if (!isTrustedSender(event)) {
        return { ok: false, code: CODES.UNTRUSTED_SENDER, message: '请求来源不受信任', details: null };
      }
      if (payload !== undefined && payloadBytes(payload) > MAX_PAYLOAD_BYTES) {
        return { ok: false, code: CODES.PAYLOAD_TOO_LARGE, message: '请求内容超过 1 MB', details: null };
      }
      return handler(event, payload);
    });
  });
  // T3：编辑—验证循环通道已合并进 handlers（同上同一道 sender/体积闸），
  // 未开启 code-loop 运行时它根本不在表里，所以这里不需要第二段注册。
  return created;
}

module.exports = {
  createFrontendReconstructIpc,
  registerFrontendReconstructIpc,
  resolveAnalyzeTimeoutMs,
  ANALYZE_MIN_TIMEOUT_MS,
  ANALYZE_MAX_TIMEOUT_MS,
  CODES,
  RUN_ID_PATTERN,
  PROJECT_ID_PATTERN,
  MAX_PAYLOAD_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_BASE64_CHARS,
  MAX_UTTERANCE_CHARS,
  MAX_DRAFT_BYTES,
  MAX_TARGET_PAGES,
  MAX_ACTIVE_RUNS,
  TARGET_PAGES,
  ALLOWED_KEYS,
  STAGE_LABELS,
  // T3：编辑—验证循环（默认不注册，需主进程 enableCodeLoop 或注入 codeLoopTransport）
  CODE_LOOP_CHANNEL,
  createCodeLoopHandlers,
  // 回灌前把证据里的 code 归一成契约 errorCode（服务端只认大写码）
  normalizeCodeLoopIssues,
  normalizeCodeLoopResult,
  // T7：送服务端的候选清单（含 assets 静态资源，固定优先级）
  buildCodeLoopCandidateFiles,
};
