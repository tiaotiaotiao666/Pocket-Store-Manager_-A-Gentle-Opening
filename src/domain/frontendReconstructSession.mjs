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
  const cloned = cloneSafeJson(candidate);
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

/**
 * project.json 的 `frontendReconstruct` → 内存状态。
 *
 * options.image：已从项目资产回读成功的图片（含 dataBase64/previewUrl）。
 * options.candidateCheck：主进程对未采用候选的只读复核结果；没有它时保留快照里的
 * 候选引用，但调用方必须明确这是「尚未复核」而不是已通过。
 */
export function restoreFrontendReconstructSession(saved, options = {}) {
  const base = createInitialFrontendReconstructState();
  if (!isPlainObject(saved)) return base;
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

  if (isPlainObject(saved.candidate)) {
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
    if (runtimeVerification && runtimeVerification.status === FRONTEND_RUNTIME_STATUS.PASS) {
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

  if (BUSY_STATUSES.has(savedStatus)) {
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

  return createInitialFrontendReconstructState({
    schemaVersion: FRONTEND_RECONSTRUCT_SESSION_VERSION,
    status,
    runId: text(saved.runId, 80) || null,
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
}
