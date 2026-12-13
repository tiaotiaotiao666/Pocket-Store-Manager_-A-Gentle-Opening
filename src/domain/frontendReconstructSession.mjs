/**
 * 参考图重构的「项目级会话快照」。
 *
 * 这里只解决一件事：把 frontendReconstruct 状态机里**可复盘、可恢复**的部分
 * 安全地写进 project.json，并在重开项目时还原成一个等价的稳定状态。
 *
 * 硬约束：
 * - 图片只存 assetId/元数据，base64 与预览 dataURL 一律不落盘；
 * - 不保存绝对路径、完整 prompt、原始模型响应；
 * - 重开项目不自动重新识别、构建或验证；在途状态统一还原为「已中断」；
 * - 未采用候选恢复时必须带主进程复核结论，不能只信 project.json。
 */

import {
  FRONTEND_LIMITS,
  FRONTEND_RUNTIME_STATUS,
  FRONTEND_STATUS,
  createInitialFrontendReconstructState,
  normalizeTargetPages,
  normalizeUtterance,
  parseFrontendAnalyzeResponse,
  parseFrontendBuildResult,
  parseFrontendVerifyResult,
} from './frontendReconstruct.mjs';

export const FRONTEND_RECONSTRUCT_SESSION_VERSION = 'frontend-reconstruct-session.v1';

const MAX_ANALYSIS_BYTES = 384 * 1024;
const MAX_DRAFT_BYTES = 128 * 1024;
const MAX_JSON_DEPTH = 14;
const MAX_ARRAY_ITEMS = 2000;
const MAX_OBJECT_KEYS = 240;
const FORBIDDEN_KEYS = new Set([
  'database64',
  'dataurl',
  'previewurl',
  'previewdataurl',
  'absolutepath',
  'filepath',
  'workspacepath',
  'outputpath',
  'projectpath',
  'rootpath',
]);
const DATA_URL_PATTERN = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/i;
const LONG_BASE64_PATTERN = /^[A-Za-z0-9+/]{2048,}={0,2}$/;
const ABSOLUTE_PATH_PATTERN = /(?:[A-Za-z]:[\\/][^\s"'<>]*|\\\\[^\s"'<>]*|\/(?:Users|home|var|tmp)\/[^\s"'<>]*)/g;
const BUSY_STATUSES = new Set([
  FRONTEND_STATUS.ANALYZING,
  FRONTEND_STATUS.GENERATING,
  FRONTEND_STATUS.VALIDATING,
  FRONTEND_STATUS.VERIFYING,
]);
const ANALYSIS_STATUSES = new Set(['planned', 'needs-input', 'rejected']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function safeString(value) {
  const source = String(value);
  if (DATA_URL_PATTERN.test(source)) return null;
  if (LONG_BASE64_PATTERN.test(source)) return null;
  if (source.length > 4000) return null;
  // 路径文本不整段丢掉，只把本机绝对路径替换掉：保留可读摘要，同时不泄露路径。
  return source.replace(ABSOLUTE_PATH_PATTERN, '[本地路径]');
}

/**
 * 只接受有限深度/数量的 JSON。任何看起来像图片正文、dataURL 或本机绝对路径的值
 * 都让整段数据不可用；调用方据此丢弃草稿/分析，而不是静默写进项目文件。
 */
function cloneSafeJson(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const checked = safeString(value);
    return checked === null ? undefined : checked;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value.slice(0, MAX_ARRAY_ITEMS)) {
      const cloned = cloneSafeJson(item, depth + 1);
      if (cloned !== undefined) out.push(cloned);
    }
    return out;
  }
  if (!isPlainObject(value)) return undefined;
  const out = {};
  const keys = Object.keys(value).slice(0, MAX_OBJECT_KEYS);
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) return undefined;
    const cloned = cloneSafeJson(value[key], depth + 1);
    if (cloned !== undefined) out[key] = cloned;
  }
  return out;
}

function withinBytes(value, maxBytes) {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') return false;
    const bytes = typeof TextEncoder === 'function'
      ? new TextEncoder().encode(serialized).length
      : serialized.length;
    return bytes <= maxBytes;
  } catch (error) {
    return false;
  }
}

function pickImage(image) {
  if (!isPlainObject(image)) return null;
  const candidateAssetId = typeof image.assetId === 'string' ? image.assetId : '';
  const assetId = /^a_[0-9a-f]{16}$/.test(candidateAssetId) ? candidateAssetId : '';
  if (!assetId) return null;
  return {
    assetId,
    name: text(image.name, 120),
    mediaType: text(image.mediaType, 40),
    bytes: Number.isInteger(image.bytes) ? image.bytes : null,
  };
}

function pickDraft(draft) {
  if (!isPlainObject(draft)) return null;
  if (draft.schemaVersion !== 'frontend-pack-draft.v1') return null;
  const cloned = cloneSafeJson(draft);
  if (!isPlainObject(cloned)) return null;
  if (!withinBytes(cloned, MAX_DRAFT_BYTES)) return null;
  return cloned;
}

function pickAnalysis(analysis) {
  if (!isPlainObject(analysis)) return null;
  const { draft } = analysis;
  const rest = { ...analysis };
  delete rest.draft;
  const cloned = cloneSafeJson(rest);
  if (!isPlainObject(cloned)) return null;
  if (!withinBytes(cloned, MAX_ANALYSIS_BYTES)) return null;
  return { ...cloned, draft: pickDraft(draft) };
}

function pickCandidate(candidate) {
  if (!isPlainObject(candidate)) return null;
  // 预览 HTML 只从复核过的候选工程读取，不写项目快照。
  const { preview, ...summary } = candidate;
  const cloned = cloneSafeJson(summary);
  return isPlainObject(cloned) ? cloned : null;
}

function pickStatic(staticVerification) {
  if (!isPlainObject(staticVerification)) return null;
  const cloned = cloneSafeJson(staticVerification);
  return isPlainObject(cloned) ? cloned : null;
}

function pickRuntime(runtimeVerification) {
  if (!isPlainObject(runtimeVerification)) return null;
  const cloned = cloneSafeJson(runtimeVerification);
  return isPlainObject(cloned) ? cloned : null;
}

function pickHistory(history) {
  const list = Array.isArray(history) ? history : [];
  return list.slice(0, FRONTEND_LIMITS.maxHistory).map((entry) => ({
    at: Number.isFinite(entry && entry.at) ? entry.at : null,
    stage: text(entry && entry.stage, 40) || null,
    status: text(entry && entry.status, 24) || null,
    code: text(entry && entry.code, 60) || null,
  }));
}

function pickAdoption(adoption) {
  if (!isPlainObject(adoption)) return null;
  return {
    status: text(adoption.status, 24) || null,
    candidateId: text(adoption.candidateId, 80) || null,
    candidateVersion: text(adoption.candidateVersion, 24) || null,
    attempt: Number.isInteger(adoption.attempt) ? adoption.attempt : null,
    runtimeStatus: ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(adoption.runtimeStatus)
      ? adoption.runtimeStatus
      : null,
    partialConfirmed: adoption.partialConfirmed === true,
    adoptedAt: text(adoption.adoptedAt, 40) || null,
  };
}

/** 内存状态 → project.json 的 `frontendReconstruct`（白名单字段）。 */
export function pickFrontendReconstructSession(state) {
  const source = isPlainObject(state) ? state : {};
  const request = isPlainObject(source.request) ? source.request : {};
  const status = Object.values(FRONTEND_STATUS).includes(source.status)
    ? source.status
    : FRONTEND_STATUS.IDLE;
  return {
    schemaVersion: FRONTEND_RECONSTRUCT_SESSION_VERSION,
    status,
    runId: text(source.runId, 80) || null,
    revision: Number.isInteger(source.revision) && source.revision >= 0 ? source.revision : 0,
    request: {
      utterance: normalizeUtterance(request.utterance),
      targetPages: normalizeTargetPages(request.targetPages),
      image: pickImage(request.image),
      baseTemplate: {
        id: 'ordering-base',
        version: text(request.baseTemplate && request.baseTemplate.version, 24) || '1.0.0',
      },
    },
    analysis: pickAnalysis(source.analysis),
    candidate: pickCandidate(source.candidate),
    staticVerification: pickStatic(source.staticVerification),
    runtimeVerification: pickRuntime(source.runtimeVerification),
    adoption: pickAdoption(source.adoption),
    history: pickHistory(source.history),
    discardedAt: text(source.discardedAt, 40) || null,
    // T4：只追加一个白名单摘要字段；缺省时是「实验模式关闭 + 尚未运行」。
    codeEdit: pickCodeEditSession(source.codeEdit),
  };
}

function restoreImage(savedImage) {
  if (!isPlainObject(savedImage)) return null;
  const candidateAssetId = typeof savedImage.assetId === 'string' ? savedImage.assetId : '';
  const assetId = /^a_[0-9a-f]{16}$/.test(candidateAssetId) ? candidateAssetId : '';
  if (!assetId) return null;
  return {
    assetId,
    name: text(savedImage.name, 120),
    mediaType: text(savedImage.mediaType, 40),
    bytes: Number.isInteger(savedImage.bytes) ? savedImage.bytes : null,
  };
}

function restoreAnalysis(saved) {
  if (!isPlainObject(saved) || !ANALYSIS_STATUSES.has(saved.status)) return null;
  const response = {
    contractVersion: 'frontend-reconstruct.v1',
    runId: text(saved.runId, 80),
    status: saved.status,
    requirement: {
      summary: text(saved.summary, FRONTEND_LIMITS.maxTextChars),
      pages: Array.isArray(saved.pages) ? saved.pages : [],
      visual: isPlainObject(saved.visual) ? saved.visual : {},
      mustKeep: saved.mustKeep,
      degradations: saved.approximate,
      unsupported: saved.unsupported,
      unknownRegions: saved.unknownRegions,
      lowConfidence: saved.lowConfidence,
      inferredInteractions: saved.inferredInteractions,
    },
    coverage: saved.coverage,
    draft: saved.draft,
    questions: saved.questions,
    trace: saved.trace,
    meta: saved.meta,
  };
  const parsed = parseFrontendAnalyzeResponse(response);
  return parsed.analysis || null;
}

function restoreCandidate(savedCandidate, savedStatic) {
  if (!isPlainObject(savedCandidate)) return { candidate: null, staticVerification: null };
  const parsed = parseFrontendBuildResult({
    ok: true,
    candidate: savedCandidate,
    verification: {
      static: savedStatic,
      repairs: Number.isInteger(savedStatic && savedStatic.repairs) ? savedStatic.repairs : 0,
      repairStatus: savedStatic && savedStatic.repairStatus,
    },
  });
  return {
    candidate: parsed.candidate,
    staticVerification: parsed.staticVerification,
  };
}

function restoreRuntime(saved) {
  if (!isPlainObject(saved)) return null;
  const parsed = parseFrontendVerifyResult(saved);
  return { ...parsed, at: text(saved.at, 40) || parsed.at };
}

function restoreCandidateCheck(check) {
  if (!isPlainObject(check) || check.ok !== true) return null;
  const restored = restoreCandidate(check.candidate, check.verification && check.verification.static);
  return {
    candidate: restored.candidate,
    staticVerification: restored.staticVerification,
    runtimeVerification: restoreRuntime(check.verification && check.verification.runtime),
  };
}

function statusForAnalysis(analysis) {
  if (!analysis) return null;
  if (analysis.status === 'planned') return FRONTEND_STATUS.PLANNING;
  if (analysis.status === 'needs-input') return FRONTEND_STATUS.NEEDS_INPUT;
  if (analysis.status === 'rejected') return FRONTEND_STATUS.REJECTED;
  return null;
}

export function candidateRestoreTarget(saved) {
  if (!saved || saved.status === FRONTEND_STATUS.ADOPTED || saved.discardedAt) return null;
  if (saved.runId && Number.isInteger(saved.candidate?.attempt)) return { runId: saved.runId, attempt: saved.candidate.attempt };
  const edit = saved.codeEdit;
  if (edit?.code !== 'CODE_LOOP_PREVIEW_ONLY' || !edit.runId || !Number.isInteger(edit.attempt)) return null;
  if (saved.runId && edit.runId !== saved.runId) return null;
  return { runId: edit.runId, attempt: edit.attempt };
}

/**
 * project.json 的 `frontendReconstruct` → 内存状态。
 *
 * options.image：已从项目资产回读成功的图片（含 dataBase64/previewUrl）。
 * options.candidateCheck：主进程对未采用候选的只读复核结果；没有它时保留快照里的
 * 候选引用，但调用方必须明确这是「尚未复核」而不是已通过。
 */
export function restoreFrontendReconstructSession(saved, options = {}) {
  const base = createInitialFrontendReconstructState();
  if (!isPlainObject(saved)) return { ...base, codeEdit: restoreCodeEdit(null) };
  if (saved.schemaVersion !== FRONTEND_RECONSTRUCT_SESSION_VERSION) {
    return createInitialFrontendReconstructState({
      notice: '这个项目的参考图重构记录来自不兼容的旧版本，未自动加载；原文件仍保留。',
    });
  }

  const notices = [];
  const requestSource = isPlainObject(saved.request) ? saved.request : {};
  const savedImage = restoreImage(requestSource.image);
  const image = isPlainObject(options.image) && options.image.dataBase64 ? options.image : null;
  if (savedImage && !image) {
    notices.push('已保存的参考图预览当前不可用；识别结果和草稿仍在，重新识别前需要重新上传图片。');
  }

  let analysis = restoreAnalysis(saved.analysis);
  if (analysis && analysis.status === 'planned' && !analysis.draft) {
    notices.push('已保存的识别结果仍可查看，但可构建草稿不可用；需要重新识别后才能再次构建。');
  }

  const fromSaved = restoreCandidate(saved.candidate, saved.staticVerification);
  let candidate = fromSaved.candidate;
  let staticVerification = fromSaved.staticVerification;
  let runtimeVerification = restoreRuntime(saved.runtimeVerification);
  let candidateUnavailable = false;

  const checkedEdit = options.candidateCheck?.ok && options.candidateCheck.codeEdit;
  if (isPlainObject(saved.candidate) || candidateRestoreTarget(saved)) {
    if (options.candidateCheck !== undefined) {
      const checked = restoreCandidateCheck(options.candidateCheck);
      if (!checked || !checked.candidate) {
        candidate = null;
        staticVerification = null;
        runtimeVerification = null;
        candidateUnavailable = true;
        notices.push('候选文件当前不可用或未通过复核；识别结果与草稿已保留，可以重新构建。');
      } else {
        candidate = checked.candidate;
        staticVerification = checked.staticVerification;
        // 主进程复核是唯一权威：它说没有可采信的运行时证据，就不能沿用旧快照的 PASS。
        runtimeVerification = checked.runtimeVerification;
      }
    } else if (options.requireCandidateCheck === true) {
      candidate = null;
      staticVerification = null;
      runtimeVerification = null;
      candidateUnavailable = true;
      notices.push('候选需要在桌面应用中复核后才能恢复；识别结果与草稿已保留。');
    }
  }

  let status;
  let error = null;
  const savedStatus = Object.values(FRONTEND_STATUS).includes(saved.status)
    ? saved.status
    : FRONTEND_STATUS.IDLE;

  if (savedStatus === FRONTEND_STATUS.ADOPTED) {
    status = FRONTEND_STATUS.ADOPTED;
  } else if (candidate) {
    if (checkedEdit || (saved.codeEdit?.code === 'CODE_LOOP_PREVIEW_ONLY' && !options.candidateCheck)) {
      status = FRONTEND_STATUS.PARTIAL;
    } else if (runtimeVerification && runtimeVerification.status === FRONTEND_RUNTIME_STATUS.PASS) {
      status = FRONTEND_STATUS.READY;
    } else if (staticVerification && staticVerification.ok === true) {
      status = FRONTEND_STATUS.PARTIAL;
    } else {
      status = FRONTEND_STATUS.FAILED;
      error = {
        code: (staticVerification && staticVerification.code) || 'FRONTEND_STATIC_GATES_FAILED',
        message: (staticVerification && staticVerification.summary) || '候选静态门禁未通过，可以放弃后重新构建。',
      };
    }
  } else {
    status = statusForAnalysis(analysis) || (
      savedStatus === FRONTEND_STATUS.CANCELLED || savedStatus === FRONTEND_STATUS.FAILED
        ? savedStatus
        : FRONTEND_STATUS.IDLE
    );
  }

  if (BUSY_STATUSES.has(savedStatus) && !checkedEdit) {
    if (!candidate && !analysis) {
      status = FRONTEND_STATUS.FAILED;
      error = {
        code: 'FRONTEND_RESTORE_INTERRUPTED',
        message: '上次请求在应用退出前没有完成；图片与文字已保留，需要你明确重试后才会重新调用模型。',
      };
    }
    notices.push('上次任务在应用退出前仍在运行；已恢复当前进度，未自动继续。');
  }

  if (candidateUnavailable && !error) {
    error = {
      code: 'FRONTEND_CANDIDATE_UNAVAILABLE',
      message: '候选文件当前不可用；识别结果与草稿已保留，可以重新构建。',
    };
  }

  if (notices.length === 0 && analysis) {
    notices.push('已恢复上次识别结果；本次打开项目没有重新调用模型。');
  }

  const restored = createInitialFrontendReconstructState({
    schemaVersion: FRONTEND_RECONSTRUCT_SESSION_VERSION,
    status,
    runId: text(checkedEdit?.runId || saved.runId, 80) || null,
    revision: Number.isInteger(saved.revision) && saved.revision >= 0 ? saved.revision : 0,
    request: {
      ...base.request,
      utterance: normalizeUtterance(requestSource.utterance),
      targetPages: normalizeTargetPages(requestSource.targetPages),
      image,
      // 仅用于「App 启动时再次按资产回读」；不是请求字段，也不进入渲染契约。
      savedImage,
      baseTemplate: {
        id: 'ordering-base',
        version: text(requestSource.baseTemplate && requestSource.baseTemplate.version, 24) || '1.0.0',
      },
    },
    analysis,
    candidate,
    staticVerification,
    runtimeVerification,
    adoption: pickAdoption(saved.adoption),
    history: pickHistory(saved.history),
    discardedAt: text(saved.discardedAt, 40) || null,
    pendingOp: null,
    progress: null,
    error,
    notice: notices.join(' '),
    cancelRequested: false,
  });

  // T4：实验模式只回读摘要，状态一律回到 NOT_RUN —— 重开项目绝不自动重跑，
  // 也不把上次的 PASS 当成这一次的证据。
  const codeEdit = checkedEdit ? pickCodeEditSession({ ...saved.codeEdit, ...checkedEdit, status: 'NOT_RUN' })
    : restoreCodeEdit(saved.codeEdit);
  return { ...restored, codeEdit };
}

/* ------------------------------------------------------------------------- *
 * T4：「AI 直接改代码（实验）」 —— 白名单摘要 + 过程卡视图（纯函数）
 *
 * 边界（与整份模块一致）：
 * - 不拼 IPC 通道名、不读 window、不碰源码正文/图片正文/完整 prompt；
 * - 「轮次 n/N」的 N 默认值与 contracts/frontend-code-edit.v1.json 的
 *   limits.roundsDefault / roundsLimit 同值（新增测试用契约文件反向锁死，漂移即红）；
 *   真正的权威仍是主进程 code-loop（越界会被 CODE_LOOP_CONFIG_INVALID 拒掉）；
 * - 没有真实事件就只能是 NOT_RUN：跑过界面、有候选、有截图都不构成 PASS。
 * ------------------------------------------------------------------------- */

/**
 * T8：DSL 链路总开关（产品决定：DSL 暂时整个从工作流下线）。
 *
 * `false` → 只留一条主流程：上传参考图 →「用 AI 重构前端（实验）」→ 过程卡 → 采用/撤销；
 * 「识别并生成候选方案」「构建候选工程」「验证候选工程（微信）」由候选面板按这个常量隐藏，
 * **既有组件逻辑一行不删** —— 想回退只改这一行为 `true`。
 * `true` → 恢复既有 DSL 三按钮与全部文案，行为与 t27 之前完全一致。
 */
export const FRONTEND_DSL_ENABLED = false;

/** 实验模式：默认关闭（关闭时既有 DSL 链路行为与文案完全不变）。 */
export const FRONTEND_CODE_EDIT_MODES = Object.freeze({ DSL: 'dsl', CODE: 'code' });

/** code-loop 的起点模式（与主进程 t26 的 payload 口径同值，不自造字段）。 */
export const FRONTEND_CODE_EDIT_START_MODES = Object.freeze({ BASE: 'base', ATTEMPT: 'attempt' });

/**
 * runId 的形态由契约 `patterns.runId` 定（唯一事实源，主进程也用它校验）。
 *
 * 这里只是**显示前的兜底校验**，不是第二份权威：新增测试会反向比对
 * `contracts/frontend-reconstruct.v1.json` 里的正则字符串，漂移即红。
 */
export const FRONTEND_RUN_ID_PATTERN = /^frun-[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;

/** 过程卡四态 + 三个本地态（RUNNING/CANCELLED/UNAVAILABLE 不落盘）。 */
export const FRONTEND_CODE_EDIT_STATUS = Object.freeze({
  NOT_RUN: 'NOT_RUN',
  RUNNING: 'RUNNING',
  PASS: 'PASS',
  FAIL: 'FAIL',
  BLOCKED: 'BLOCKED',
  CANCELLED: 'CANCELLED',
  UNAVAILABLE: 'UNAVAILABLE',
});

/** 落盘只认这四态（RUNNING/CANCELLED/UNAVAILABLE 一律折成 NOT_RUN）。 */
const CODE_EDIT_PERSIST_STATUSES = new Set(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN']);

/** 轮次默认值与上限（与契约同值，由新增测试反向校验；不是新的权威来源）。 */
export const FRONTEND_CODE_EDIT_ROUNDS = Object.freeze({ default: 3, limit: 5 });

/**
 * 主进程 code-loop 的进度阶段 → 渲染进程受控标签。
 *
 * 只认这 8 个标签，其它 stage 一律折叠成「辅助步骤」——主进程再怎么变，
 * 界面也不会把未知字符串直接怼到屏幕上。
 */
export const FRONTEND_CODE_EDIT_STAGE_LABELS = Object.freeze({
  materialize: '准备候选文件',
  plan: '生成补丁',
  edit: '应用补丁到候选',
  write: '落盘候选',
  compose: '静态校验',
  'mini-check': '小程序静态校验',
  consistency: '产物一致性检查',
  wechat: '微信真实验证',
  observable: '可观察项对照',
  done: '结束本轮',
});

const CODE_EDIT_STATUS_LABELS = Object.freeze({
  NOT_RUN: '尚未生成候选',
  RUNNING: '正在生成候选',
  PASS: '候选已生成，待你验收',
  FAIL: '本轮未生成候选',
  BLOCKED: '候选生成 BLOCKED（未验收）',
  CANCELLED: '已取消',
  UNAVAILABLE: '暂不可用（主进程未开启通道）',
});

const CODE_EDIT_STATUS_TONES = Object.freeze({
  NOT_RUN: 'idle',
  RUNNING: 'running',
  PASS: 'ok',
  FAIL: 'fail',
  BLOCKED: 'warn',
  CANCELLED: 'idle',
  UNAVAILABLE: 'warn',
});

const CODE_EDIT_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,59}$/;
const CODE_EDIT_STEP_STATES = new Set(['running', 'done', 'fail']);
const CODE_EDIT_MAX_STEPS = 8;
const CODE_EDIT_MAX_ISSUES = 8;

/**
 * 端点级错误码 → 人话（按主 agent 确认的口径，不自造成功语义）。
 *
 * 422/CODE_EDIT_* 一律是「本轮无可用补丁」，绝不描述成「完成但没改动」。
 *
 * @param {string} code            错误码（可带 FRONTEND_ 前缀）
 * @param {string} [detailMessage] 主进程/服务端返回的具体 message。
 *   入参校验类错误（PAYLOAD_INVALID / *_REQUEST_INVALID 等）必须优先展示它 ——
 *   主进程早已给出「不认识的参数：previewOnly」这种精确原因，丢掉它用户只能看到
 *   「入参校验未通过」而无从排查（2026-12-07 真实踩到：主进程未重启导致新键被拒，
 *   界面却只说一句笼统话）。
 */
export function describeCodeEditFailure(code, detailMessage) {
  const raw = typeof code === 'string' ? code.trim() : '';
  if (!raw) return '本轮没有拿到可用的补丁，未做任何修改。';
  const detail = typeof detailMessage === 'string' ? detailMessage.trim() : '';
  // 主进程的码带 `FRONTEND_` 前缀（如 FRONTEND_PAYLOAD_INVALID），服务端/循环的码不带。
  // 之前只按「不带前缀」的字面量匹配，于是主进程侧的码全部落到兜底句，用户只看到
  // 「本轮未通过」而看不到真正原因（2026-12-07 真实踩到：点按钮 9ms 失败，界面说不出为什么）。
  // 这里统一剥掉前缀再匹配，两条路径的人话语义保持同一份。
  const value = raw.startsWith('FRONTEND_') ? raw.slice('FRONTEND_'.length) : raw;
  if (value === 'CHANNEL_UNAVAILABLE' || value === 'CODE_LOOP_UNAVAILABLE') {
    return '实验通道暂不可用（主进程未开启），本次没有运行。';
  }
  if (value === 'IDENTITY_MISSING') return '项目还没就绪：请先打开（或新建）一个项目，再点「用 AI 重构前端（实验）」。';
  if (value === 'TARGET_PAGES_MISSING') return '请先勾选要改的目标页。';
  // T8：Base 起跑（免 attempt）后新增的起点物化失败码，同样给人话而不是笼统失败。
  if (value === 'BASE_SOURCE_MISSING') return 'Base 骨架真源找不到，本次没有起跑（检查安装完整性后可重试）。';
  // 主进程侧的入参与身份码：这些码以前全部落到兜底句，用户只能看到「本轮未通过」。
  if (value === 'PROJECT_ID_INVALID') return '项目标识格式不对，本次没有起跑（重新打开项目后再试）。';
  if (value === 'RUN_ID_INVALID') return '这次运行的 runId 格式不对，本次没有起跑（重新构建候选后再试）。';
  if (value === 'WORKSPACE_NOT_OWNED') return '这个候选目录不属于当前项目，本次没有起跑（拒绝越权写入）。';
  if (value === 'ATTEMPT_MISSING') return '找不到这个候选轮次，本次没有起跑（重新构建候选后再试）。';
  if (value === 'TARGET_PAGES_INVALID') return '目标页只支持「首页」和「菜单页」，本次没有起跑。';
  if (value === 'IMAGE_INVALID') return '参考图数据无法解析，本次没有起跑（换一张 PNG/JPG 再试）。';
  if (value === 'IMAGE_TYPE') return '参考图只支持 PNG / JPG / WebP，本次没有起跑。';
  if (value === 'IMAGE_TOO_LARGE') return '参考图太大了，本次没有起跑（压小后再试）。';
  if (value === 'UTTERANCE_TOO_LONG') return '补充要求太长了，本次没有起跑（精简后再试）。';
  if (value === 'BUSY') return '这个项目已经有一次运行在跑，本次没有起跑（等它结束或取消后重试）。';
  if (value === 'BASE_SOURCE_INVALID') return 'Base 骨架真源不可用（缺 app.json 或目录异常），本次没有起跑。';
  if (value === 'BASE_COPY_FAILED' || value === 'BASE_METADATA_FAILED') {
    return 'Base 骨架没能复制成候选；已清理干净，可以直接重试。';
  }
  if (value === 'WORKSPACE_INVALID') return '项目私有工作区不可用，本次没有起跑。';
  if (value === 'PAYLOAD_INVALID') {
    // 主进程已给出精确原因（如「不认识的参数：previewOnly」），优先展示，别用笼统话盖掉。
    return detail
      ? '这次请求没通过主进程的入参校验：' + detail
      : '这次请求没通过主进程的入参校验，没有发出任何修改。';
  }
  if (value === 'ATTEMPT_INVALID') return '这个候选轮次号不可用：留空可以按 Base 骨架重新起跑。';
  if (value === 'CODE_TURN_MODEL_TRUNCATED' || value === 'CODE_LOOP_TURN_TRUNCATED') {
    return '模型输出被截断，本轮补丁整轮作废（不做部分应用）。';
  }
  if (value === 'CODE_TURN_TIME_LIMIT' || value === 'CODE_LOOP_WALL_CLOCK_EXCEEDED') {
    return '本轮代码补丁生成超时，整轮作废。';
  }
  if (value === 'CODE_TURN_MODEL_UNAVAILABLE') return '模型暂时不可用，本轮没有产出任何补丁。';
  if (value === 'CODE_TURN_REQUEST_INVALID' || value === 'CODE_TURN_CONTRACT_MISMATCH'
    || value === 'CODE_LOOP_REQUEST_REJECTED' || value === 'CODE_LOOP_INPUT_INVALID') {
    return '这次请求没有通过主进程/服务端的入参校验，没有发出修改。';
  }
  if (value === 'CODE_TURN_ABORTED' || value === 'CODE_LOOP_CANCELLED') return '已取消，最近的修改已回滚。';
  if (value === 'CODE_LOOP_RUNTIME_BLOCKED') return '微信验证不可用（BLOCKED），不构成通过。';
  if (value === 'CODE_LOOP_ROUNDS_EXHAUSTED') return '本轮没有生成可用候选，请调整要求后重试。';
  if (value === 'CODE_LOOP_APPLY_REJECTED') return '补丁被沙箱拒绝，本轮没有写盘。';
  // 同一个 attempt 再跑一轮时，投影目录（overlay-<round>）已存在会必然 EEXIST：
  // 这是 fail-closed 设计而不是偶发 bug —— 必须说清楚「要重建候选」，别让用户反复重试。
  if (value === 'CODE_LOOP_PROJECTION_FAILED') {
    return '候选文件刷新失败，请重试；不会自动调用微信验收。';
  }
  // 回滚失败不能当普通失败静默处理：可能已有部分写入，必须让用户重建候选。
  if (value === 'CODE_LOOP_ROLLBACK_FAILED') {
    return '回滚没有完全成功：可能已有部分写入，请重新构建候选后再采用（当前候选文件不可信）。';
  }
  if (value === 'CODE_LOOP_CONFIG_INVALID') return '轮次或时间上限不合法，本次没有运行。';
  // 预览模式（用户主动勾选）：补丁已落盘、静态校验已跑，没跑微信真实验证。
  // 用户要「能采用候选按骨架继续生成小程序」，所以文案指向「可采用」而不是「不算通过」。
  if (value === 'CODE_LOOP_PREVIEW_ONLY') {
    return '候选已生成：请预览确认，验收由你自行完成；不满意可继续修改。';
  }
  if (value === 'CODE_EDIT_DUPLICATE_COMPONENT') {
    return '已拒绝重复造组件：请修改 Base 已有组件，不能保留模板和复刻两套同职责实现。';
  }
  // 2026-12-07：下面这两个码原来会被 /^CODE_EDIT_/ 兜住，拿到「本轮无可用补丁（模型提案
  // 未通过 code-edit 校验）」这句与事实无关的解释 —— 用户以为模型没写出东西，实际补丁已落盘、
  // 卡的是微信运行时里某条交互没取得结论。这会把排查方向带偏，必须先于 CODE_EDIT_ 前缀判断。
  if (value === 'CODE_EDIT_RUNTIME_INTERACTION_NOT_RUN') {
    return '微信运行时里有一条关键交互没取得结论（BLOCKED），本轮不构成通过；补丁已落盘，详见上方判定。';
  }
  if (value === 'CODE_EDIT_RUNTIME_INTERACTION_FAIL') {
    return '微信运行时里有一条关键交互真实失败，本轮不构成通过。';
  }
  if (value === 'CODE_EDIT_RUNTIME_PAGE_NOT_RUN') return '微信运行时里有页面没取得结论（BLOCKED），本轮不构成通过。';
  if (value === 'CODE_EDIT_RUNTIME_PAGE_FAIL') return '微信运行时里有页面真实失败，本轮不构成通过。';
  if (/^CODE_EDIT_/.test(value)) return '本轮无可用补丁（模型提案未通过 code-edit 校验）。';
  if (/^CODE_LOOP_/.test(value)) return '编辑—验证循环未通过，本轮不构成验收。';
  // 兜底句绝不吞掉码：未分类失败必须把码显示出来，否则用户和排查的人都只能看到
  // 「本轮未通过」—— 2026-12-07 就是这样白丢了一次真实验证机会。
  if (/^[A-Z][A-Z0-9_]{2,63}$/.test(raw)) {
    return `本轮未通过（未分类失败码 ${raw}），未产生确认的修改。`;
  }
  return '本轮未通过，未产生确认的修改。';
}

function codeEditStageLabel(stage) {
  return typeof stage === 'string' && FRONTEND_CODE_EDIT_STAGE_LABELS[stage]
    ? FRONTEND_CODE_EDIT_STAGE_LABELS[stage]
    : '辅助步骤';
}

/** 只保留白名单阶段、最多 8 步；未知 stage 折叠成辅助步骤，不带任何参数/正文。 */
function normalizeCodeEditSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const normalized = [];
  for (const step of list) {
    if (!isPlainObject(step)) continue;
    const stage = typeof step.stage === 'string' && FRONTEND_CODE_EDIT_STAGE_LABELS[step.stage]
      ? step.stage
      : null;
    if (!stage) continue;
    normalized.push({
      stage,
      label: codeEditStageLabel(stage),
      state: CODE_EDIT_STEP_STATES.has(step.state) ? step.state : 'running',
      round: Number.isInteger(step.round) && step.round > 0 ? step.round : null,
    });
  }
  return normalized.slice(-CODE_EDIT_MAX_STEPS);
}

function codeEditStatusOfResult(result) {
  if (!isPlainObject(result)) return FRONTEND_CODE_EDIT_STATUS.NOT_RUN;
  const code = typeof result.code === 'string' ? result.code : '';
  if (code === 'CODE_LOOP_CANCELLED' || code === 'CODE_TURN_ABORTED') {
    return FRONTEND_CODE_EDIT_STATUS.CANCELLED;
  }
  const status = typeof result.status === 'string' ? result.status.toUpperCase() : '';
  if (status === 'PASS') {
    // PASS 只可能来自主进程真实 verifyRuntime；本地再确认一遍 ok/status 成对。
    return result.ok === true ? FRONTEND_CODE_EDIT_STATUS.PASS : FRONTEND_CODE_EDIT_STATUS.FAIL;
  }
  if (status === 'BLOCKED') return FRONTEND_CODE_EDIT_STATUS.BLOCKED;
  if (status === 'NOT_RUN') return FRONTEND_CODE_EDIT_STATUS.NOT_RUN;
  if (status === 'FAIL') return FRONTEND_CODE_EDIT_STATUS.FAIL;
  return result.ok === true ? FRONTEND_CODE_EDIT_STATUS.NOT_RUN : FRONTEND_CODE_EDIT_STATUS.FAIL;
}

function codeEditElapsedLabel(elapsedMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null;
  const seconds = elapsedMs / 1000;
  if (seconds < 1) return `${Math.max(1, Math.round(elapsedMs))}ms`;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds % 60)}s`;
}

/**
 * 过程卡视图（纯函数）。
 *
 * input：{ mode, phase, result, progress, steps, maxRounds, startedAt, endedAt, now }
 * - phase 是面板本地阶段（idle/running/done/unavailable）；result 是 IPC 真实返回；
 * - 没有任何真实数据时 status 一定是 NOT_RUN，绝不因为「面板打开过」而给 PASS。
 */
export function buildCodeEditProcessView(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const mode = source.mode === true;
  const phase = source.phase === 'running' || source.phase === 'done' || source.phase === 'unavailable'
    ? source.phase
    : 'idle';
  const result = isPlainObject(source.result) ? source.result : null;
  const steps = normalizeCodeEditSteps(source.steps);

  let status = FRONTEND_CODE_EDIT_STATUS.NOT_RUN;
  if (phase === 'unavailable') status = FRONTEND_CODE_EDIT_STATUS.UNAVAILABLE;
  else if (phase === 'running') status = FRONTEND_CODE_EDIT_STATUS.RUNNING;
  else if (result) status = codeEditStatusOfResult(result);

  const code = result && typeof result.code === 'string' && CODE_EDIT_CODE_PATTERN.test(result.code)
    ? result.code
    : null;

  const maxRounds = Number.isInteger(source.maxRounds) && source.maxRounds > 0
    ? source.maxRounds
    : FRONTEND_CODE_EDIT_ROUNDS.default;
  const progress = isPlainObject(source.progress) ? source.progress : null;
  const roundFromProgress = progress && Number.isInteger(progress.round) && progress.round > 0
    ? progress.round
    : null;
  const roundFromResult = result && Number.isInteger(result.rounds) && result.rounds > 0
    ? Math.min(result.rounds, maxRounds)
    : null;
  const current = roundFromProgress !== null
    ? Math.min(roundFromProgress, maxRounds)
    : (roundFromResult !== null ? roundFromResult : (status === FRONTEND_CODE_EDIT_STATUS.RUNNING ? 1 : 0));

  const startedAt = Number.isFinite(source.startedAt) ? source.startedAt : null;
  const endedAt = Number.isFinite(source.endedAt) ? source.endedAt : null;
  const now = Number.isFinite(source.now) ? source.now : null;
  let elapsedMs = null;
  if (startedAt !== null) {
    const end = endedAt !== null ? endedAt : now;
    if (end !== null) elapsedMs = Math.max(0, end - startedAt);
  }

  const issues = (Array.isArray(result && result.issues) ? result.issues : [])
    .slice(0, CODE_EDIT_MAX_ISSUES)
    .map((issue) => {
      const issueCode = issue && typeof issue.code === 'string' && CODE_EDIT_CODE_PATTERN.test(issue.code)
        ? issue.code
        : null;
      return { code: issueCode, label: describeCodeEditFailure(issueCode) };
    });

  // T8：起点与本次真正跑的 attempt 号。
  // - 主进程返回体里的 `attempt`（Base 模式下由它新分配）优先，用来回填过程卡；
  // - 没有返回体时才退回宿主注入的 attempt（有候选时沿用既有 attempt 号）。
  const attemptFromResult = result && Number.isInteger(result.attempt) && result.attempt >= 1
    ? result.attempt
    : null;
  const attemptFromHost = Number.isInteger(source.attempt) && source.attempt >= 1 ? source.attempt : null;
  const attempt = attemptFromResult !== null ? attemptFromResult : attemptFromHost;
  // t34：返回体新增 runId（只有能过契约 patterns.runId 才回传，否则是 null）。
  // 一律**照抄**返回体里的值，不从 attempt 目录名或前缀正则里抠。
  const runIdFromResult = result && typeof result.runId === 'string'
    && FRONTEND_RUN_ID_PATTERN.test(result.runId)
    ? result.runId
    : null;
  const runIdFromHost = typeof source.runId === 'string' && FRONTEND_RUN_ID_PATTERN.test(source.runId.trim())
    ? source.runId.trim()
    : null;
  const runId = runIdFromResult !== null ? runIdFromResult : runIdFromHost;
  const runIdLabel = runId !== null ? runId : '未分配';
  const attemptLabel = attempt !== null ? `attempt-${attempt}` : '未分配';
  const startMode = source.startMode === FRONTEND_CODE_EDIT_START_MODES.ATTEMPT
    ? FRONTEND_CODE_EDIT_START_MODES.ATTEMPT
    : (source.startMode === FRONTEND_CODE_EDIT_START_MODES.BASE
      ? FRONTEND_CODE_EDIT_START_MODES.BASE
      : (attemptFromHost !== null ? FRONTEND_CODE_EDIT_START_MODES.ATTEMPT : FRONTEND_CODE_EDIT_START_MODES.BASE));
  let startLabel = '起点：还没起跑';
  if (attempt !== null) {
    startLabel = startMode === FRONTEND_CODE_EDIT_START_MODES.BASE
      ? `起点：Base 骨架（本次分配 attempt-${attempt}）`
      : `起点：已有候选 attempt-${attempt}`;
  }

  const passed = status === FRONTEND_CODE_EDIT_STATUS.PASS;
  const candidateGenerated = code === 'CODE_LOOP_PREVIEW_ONLY' || result?.candidateGenerated === true;
  // 主进程/服务端返回的具体 message（如「不认识的参数：previewOnly」）：
  // 入参校验类错误必须把它透给 describeCodeEditFailure，否则用户只看到笼统话无从排查。
  const resultMessage = result && typeof result.message === 'string' ? result.message : '';
  // 有候选（预览生成 / 旧 PASS 记录）就不再给「不能采用」的理由：验收由用户自己做。
  const adoptBlockedReason = !mode || candidateGenerated || passed
    ? null
    : (code ? describeCodeEditFailure(code, resultMessage) : CODE_EDIT_STATUS_LABELS[status]);

  const summary = result && typeof result.summary === 'string' ? text(safeString(result.summary), 240) : '';
  const fallbackHeadline = candidateGenerated
    ? '请预览后自行验收，未运行微信实时验收。'
    : (passed
      ? CODE_EDIT_STATUS_LABELS.PASS
      : (code ? describeCodeEditFailure(code, resultMessage) : CODE_EDIT_STATUS_LABELS[status]));
  const headline = candidateGenerated
    ? (result?.staticOk === false ? '本地静态编译未通过，请检查候选。' : '请预览后决定是否采用。')
    : status === FRONTEND_CODE_EDIT_STATUS.RUNNING
    ? '正在按参考图改候选代码…'
    : (status === FRONTEND_CODE_EDIT_STATUS.NOT_RUN && !candidateGenerated && !code
      ? '上传参考图后开始。'
      : (summary || fallbackHeadline));

  return {
    mode,
    status,
    statusLabel: candidateGenerated ? '候选已生成，待你验收' : CODE_EDIT_STATUS_LABELS[status],
    tone: CODE_EDIT_STATUS_TONES[status],
    headline: safeString(headline) || '',
    // T8：过程卡要显示「起点 + runId + attempt」：Base 起跑时这两个值由主进程给出。
    startMode,
    startLabel,
    attempt,
    attemptLabel,
    runId,
    runIdLabel,
    runsOnBase: startMode === FRONTEND_CODE_EDIT_START_MODES.BASE,
    rounds: {
      current,
      total: maxRounds,
      label: current > 0 ? `第 ${current}/${maxRounds} 轮` : '尚未进入轮次',
    },
    turns: result && Number.isInteger(result.turns) && result.turns >= 0 ? result.turns : 0,
    elapsedMs,
    elapsedLabel: codeEditElapsedLabel(elapsedMs),
    steps: steps.map((step) => ({ stage: step.stage, label: step.label, state: step.state })),
    issues,
    code,
    // 主进程只回相对证据路径；这里再挡一次绝对路径/反斜杠。
    evidenceRelative: result && typeof result.evidenceRelative === 'string'
      && !/^[A-Za-z]:|^[\\/]/.test(result.evidenceRelative)
      ? text(result.evidenceRelative, 200)
      : null,
    rollbackLabel: result && isPlainObject(result.rollback) && result.rollback.ok === true
      ? '已回滚到本轮之前的快照'
      : (result && isPlainObject(result.rollback) && result.rollback.ok === false ? '回滚未完全成功' : null),
    canAdopt: !mode || candidateGenerated,
    adoptBlockedReason,
    persisted: {
      mode: mode ? FRONTEND_CODE_EDIT_MODES.CODE : FRONTEND_CODE_EDIT_MODES.DSL,
      status,
      rounds: current,
      maxRounds,
      turns: result && Number.isInteger(result.turns) ? result.turns : 0,
      elapsedMs,
      code,
      runId,
      attempt,
      steps: steps.map((step) => ({ stage: step.stage, state: step.state, round: step.round })),
      updatedAt: text(source.updatedAt, 40) || null,
    },
  };
}

/**
 * 主进程 code-loop 的入参（严格白名单：projectId/runId/attempt/mode/targetPages/image/
 * instructions/maxRounds/wallClockMs，多一个都不发）。
 *
 * T8 起两种起点，口径与主进程 t26 完全一致（不自造字段）：
 * - `mode: 'base'`：不带 attempt，主进程先把 Base 真源物化成一个**新** attempt 再跑；
 *   runId 也可以不带（由主进程分配 `frun-base-<base36>`）—— 所以「没有候选也能启动」。
 * - `mode: 'attempt'`：必须带 1–9999 的 attempt，完全走既有归属/路径/attempt.json 校验。
 * 没显式给 mode 时按 attempt 有无推断，与主进程默认一致。
 *
 * 缺 projectId（项目没就绪）时明确失败并给出人话原因——绝不「先发一个猜测的 payload 试试」。
 */
export function normalizeCodeEditStartPayload(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const projectId = text(source.projectId, 80).trim();
  const runId = text(source.runId, 80).trim();
  const attempt = Number.isInteger(source.attempt) && source.attempt >= 1 && source.attempt <= 9999
    ? source.attempt
    : null;
  if (!projectId) return { ok: false, code: 'IDENTITY_MISSING', message: describeCodeEditFailure('IDENTITY_MISSING') };
  const requestedMode = source.mode === FRONTEND_CODE_EDIT_START_MODES.BASE
    || source.mode === FRONTEND_CODE_EDIT_START_MODES.ATTEMPT
    ? source.mode
    : null;
  const mode = requestedMode
    || (attempt !== null ? FRONTEND_CODE_EDIT_START_MODES.ATTEMPT : FRONTEND_CODE_EDIT_START_MODES.BASE);
  if (mode === FRONTEND_CODE_EDIT_START_MODES.ATTEMPT && attempt === null) {
    return { ok: false, code: 'IDENTITY_MISSING', message: describeCodeEditFailure('IDENTITY_MISSING') };
  }
  // 与主进程同一条硬规则：mode=base 不接受 attempt（号由主进程分配）。
  if (mode === FRONTEND_CODE_EDIT_START_MODES.BASE && attempt !== null) {
    return { ok: false, code: 'PAYLOAD_INVALID', message: describeCodeEditFailure('PAYLOAD_INVALID') };
  }
  const targetPages = normalizeTargetPages(source.targetPages);
  if (!targetPages.length) {
    return { ok: false, code: 'TARGET_PAGES_MISSING', message: describeCodeEditFailure('TARGET_PAGES_MISSING') };
  }
  const payload = {
    revision: Number.isInteger(source.revision) && source.revision >= 0 ? source.revision : 0,
    projectId,
    mode,
    attempt: mode === FRONTEND_CODE_EDIT_START_MODES.ATTEMPT ? attempt : null,
    targetPages,
  };
  // runId 只在有时才带：Base 起跑可以由主进程分配。
  if (runId) payload.runId = runId;
  const instructions = normalizeUtterance(source.instructions);
  if (instructions) payload.instructions = instructions;
  if (Number.isInteger(source.maxRounds) && source.maxRounds >= 1) {
    payload.maxRounds = Math.min(source.maxRounds, FRONTEND_CODE_EDIT_ROUNDS.limit);
  }
  if (Number.isInteger(source.wallClockMs) && source.wallClockMs > 0) {
    payload.wallClockMs = source.wallClockMs;
  }
  // 2026-12-07 用户要求：先看 AI 写出来的结果，暂不跑 dryRun/微信验证/可观察项对照。
  // 只认严格的 true；缺省或其它值一律按完整流程跑（不猜、不夹取）。
  // 参考图主流程始终只生成候选；实时微信验收已移除，不再发送历史 previewOnly 开关。
  payload.previewOnly = true;
  const image = isPlainObject(source.image) ? source.image : null;
  if (image && typeof image.dataBase64 === 'string' && image.dataBase64
    && typeof image.mediaType === 'string' && image.mediaType) {
    payload.image = {
      mediaType: text(image.mediaType, 40),
      dataBase64: image.dataBase64,
      bytes: Number.isInteger(image.bytes) && image.bytes >= 0 ? image.bytes : null,
    };
  }
  return { ok: true, payload };
}

/** 落盘摘要（字段白名单）：模式/轮次/状态/耗时/runId/attempt/受控步骤，不含任何正文。 */
export function pickCodeEditSession(codeEdit) {
  const source = isPlainObject(codeEdit) ? codeEdit : {};
  const status = CODE_EDIT_PERSIST_STATUSES.has(source.status)
    ? source.status
    : FRONTEND_CODE_EDIT_STATUS.NOT_RUN;
  const steps = normalizeCodeEditSteps(source.steps).map((step) => ({
    stage: step.stage,
    state: step.state,
    round: step.round,
  }));
  return {
    mode: source.mode === FRONTEND_CODE_EDIT_MODES.CODE ? FRONTEND_CODE_EDIT_MODES.CODE : FRONTEND_CODE_EDIT_MODES.DSL,
    status,
    rounds: Number.isInteger(source.rounds) && source.rounds >= 0 ? Math.min(source.rounds, FRONTEND_CODE_EDIT_ROUNDS.limit) : 0,
    maxRounds: Number.isInteger(source.maxRounds) && source.maxRounds >= 1
      ? Math.min(source.maxRounds, FRONTEND_CODE_EDIT_ROUNDS.limit)
      : FRONTEND_CODE_EDIT_ROUNDS.default,
    turns: Number.isInteger(source.turns) && source.turns >= 0 ? source.turns : 0,
    elapsedMs: Number.isFinite(source.elapsedMs) && source.elapsedMs >= 0 ? Math.round(source.elapsedMs) : null,
    code: typeof source.code === 'string' && CODE_EDIT_CODE_PATTERN.test(source.code) ? source.code : null,
    runId: text(source.runId, 80) || null,
    attempt: Number.isInteger(source.attempt) && source.attempt >= 1 ? source.attempt : null,
    steps,
    updatedAt: text(source.updatedAt, 40) || null,
  };
}

/** 重开项目：只回读摘要，状态强行回到 NOT_RUN（绝不沿用上次 PASS）。 */
export function restoreCodeEdit(saved) {
  const picked = pickCodeEditSession(saved);
  return {
    ...picked,
    status: FRONTEND_CODE_EDIT_STATUS.NOT_RUN,
    rounds: 0,
    elapsedMs: null,
    steps: [],
    restoredFrom: picked.status,
  };
}
