'use strict';

/**
 * P2：adopted 版本树 → 可交付目录的**真实导出执行器**（纯主进程，无 Electron / 无 shell）。
 *
 * 契约（`rounds/E-CLOSE/TASK.md` §3）：
 * 1. 只接受 项目/run/turn/attempt + 既有安全目标位置 token（`__default__` / `__preview__`）；
 *    目标父目录由**调用方（主进程）**按 token 解析后以绝对路径注入，本模块不接受任意绝对路径字符串；
 * 2. 只允许已 adopted 的 attempt：核对当前版本指针、`adoptedVersionId`、候选 `treeDigest`、
 *    派生 `exportTreeDigest`（**重算**，不信登记值），任一处不一致即 `AGENT_EVIDENCE_STALE`/身份不符，零导出；
 * 3. 源树只复用 adopt 时已校验过的**派生导出树**（`attempt.json#exportRelative`），复制而不重新 compose；
 * 4. 目标目录名固定推导 `<parent>/adopted-<projectId>-<versionId>`；已存在且非空 → 拒绝，绝不覆盖；
 * 5. 失败/取消 → 删除本次创建的目标目录（预先存在的空目录只删本次复制进去的条目），不留半成品；
 * 6. AppID 默认**不写**：只有调用方显式给 `appId` 才走既有 `desktop/appid-postprocess.cjs#applyAppid`，
 *    并保留侧车与重算口径；结果里同时记录原候选 `sourceExportTreeDigest` 与新树 `exportTreeDigest`，不混称。
 *
 * 复用而非另写：
 * - 摘要：`scripts/composer/digest.cjs#treeSha256`（与 adopt 期同一口径，含同一 exclude 名单）；
 * - 清单：`desktop/agent-workspace/manifest.cjs`；
 * - 复制：`desktop/agent-workspace/workspace.cjs#copySourceTree`（唯一一份“只复制真实文件、不跟随链接”）；
 * - 路径安全：`desktop/agent-workspace/paths.cjs`（canonical 化、链接识别、安全递归删除）；
 * - 版本身份：`desktop/agent-workspace/versions.cjs#verifyExportIdentity`。
 *
 * 本模块**不写**任何 attempt/version 元数据：adopted attempt 不可变，导出事实只经返回值交给
 * IPC → facade → 面板（面板永不预写「已导出」）。
 */

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./paths.cjs');
const constants = require('./constants.cjs');
const manifestMod = require('./manifest.cjs');
const workspaceMod = require('./workspace.cjs');
const versionsMod = require('./versions.cjs');
const composerDigest = require('../../scripts/composer/digest.cjs');

const { CODES } = constants;

/** 导出执行器专属错误码（稳定，测试逐项断言）。 */
const EXPORT_CODES = Object.freeze({
  NOT_ADOPTED: 'AGENT_EXPORT_NOT_ADOPTED',
  EVIDENCE_STALE: 'AGENT_EVIDENCE_STALE',
  SOURCE_MISSING: 'AGENT_EXPORT_SOURCE_MISSING',
  TARGET_NOT_EMPTY: 'AGENT_EXPORT_TARGET_NOT_EMPTY',
  TARGET_INVALID: 'AGENT_EXPORT_TARGET_INVALID',
  FAILED: 'AGENT_EXPORT_FAILED',
  APPID_FAILED: 'AGENT_EXPORT_APPID_FAILED',
  CANCELLED: 'AGENT_CANCELLED',
  IDENTITY_MISMATCH: CODES.EXPORT_IDENTITY_MISMATCH,
  VERSION_NOT_FOUND: CODES.VERSION_NOT_FOUND,
});

/** 既有安全目标位置 token：只允许这两个（由主进程解析成绝对父目录）。 */
const TARGET_TOKENS = Object.freeze(['__default__', '__preview__']);

/**
 * 重算导出树摘要时的排除名单。
 *
 * 必须与 `desktop/agent-workspace/run-coordinator.cjs` adopt 期重算完全一致
 * （`composition.lock.json` / `generation-report.json` / `生成报告.md` 是 compose 校验完产物树之后
 * 才写的元数据，不属于候选源码）。`test/agent-workspace.export-adopted.test.cjs` 有同源断言。
 */
const EXPORT_DIGEST_EXCLUDE = Object.freeze(['composition.lock.json', 'generation-report.json', '生成报告.md']);

/** 目标目录固定前缀：明确区别于项目既有 composer 导出物，两者不是同一条链。 */
const TARGET_NAME_PREFIX = 'adopted-';
const APPID_PATTERN = /^wx[0-9a-f]{16}$/;
const MAX_NAME_LENGTH = 96;

function boundedMessage(text, max) {
  const limit = Number.isInteger(max) && max > 0 ? max : 240;
  const message = typeof text === 'string' && text ? text : '导出失败';
  return message.length > limit ? message.slice(0, limit - 3) + '...' : message;
}

function failure(code, message) {
  return { ok: false, code, path: '.', message: boundedMessage(message) };
}

function ok(extra) {
  return Object.assign({ ok: true }, extra);
}

/** attempt 只接受 `3` 或 `attempt-3`（与 B1 同一口径，不另写正则）。 */
function parseAttemptNumber(value) {
  if (Number.isInteger(value)) return value >= 1 && value <= 9999 ? value : null;
  if (typeof value === 'string') {
    const matched = constants.ATTEMPT_ID_PATTERN.exec(value);
    return matched ? Number(matched[1]) : null;
  }
  return null;
}

/** `<projectId>-<versionId>` 里的 projectId 只允许 [A-Za-z0-9._-]（PROJECT_ID_PATTERN 已保证），再修 Windows 尾巴。 */
function folderSegmentOf(projectId, versionId) {
  const raw = String(projectId) + '-' + String(versionId);
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '-').replace(/[. ]+$/g, '');
  return (TARGET_NAME_PREFIX + cleaned).slice(0, MAX_NAME_LENGTH);
}

/** 目标目录名（固定推导，测试与面板共用同一函数，不各算一遍）。 */
function targetNameOf(projectId, versionId) {
  return folderSegmentOf(projectId, versionId);
}

/** 导出树摘要：与 adopt 期同一函数、同一 exclude 名单。 */
function exportTreeDigestOf(dir) {
  return composerDigest.treeSha256(dir, { exclude: EXPORT_DIGEST_EXCLUDE.slice() });
}

function fileCountOf(dir) {
  return composerDigest.listTree(dir).length;
}

/* ------------------------------------------------------------------ */
/* 只读：adopted 导出源（身份 + 摘要 + 源树位置）                        */
/* ------------------------------------------------------------------ */

function mapIdentityFailure(failed) {
  const code = failed && failed.code ? String(failed.code) : '';
  if (code === CODES.VERSION_NOT_FOUND) return EXPORT_CODES.VERSION_NOT_FOUND;
  if (code === CODES.EXPORT_IDENTITY_MISMATCH) return EXPORT_CODES.IDENTITY_MISMATCH;
  if (code === CODES.WORKSPACE_NOT_FOUND) return CODES.WORKSPACE_NOT_FOUND;
  return code || EXPORT_CODES.IDENTITY_MISMATCH;
}

/**
 * 校验并定位「已 adopted attempt 的派生导出树」，**只读**、零写入。
 *
 * @param {object} options
 * @param {string} options.projectId
 * @param {string} options.userDataDir 应用私有数据根（绝对路径，主进程给）
 * @param {string} options.runId
 * @param {string} options.turnId
 * @param {number|string} options.attempt
 * @param {string} [options.versionId] 只允许当前版本（缺省取 currentVersionId）
 */
function resolveAdoptedExportSource(options) {
  const opts = options || {};
  if (typeof opts.projectId !== 'string' || !paths.PROJECT_ID_PATTERN.test(opts.projectId)) {
    return failure(CODES.PROJECT_ID_INVALID, 'projectId 非法');
  }
  if (typeof opts.userDataDir !== 'string' || !path.isAbsolute(opts.userDataDir)) {
    return failure(CODES.ROOT_INVALID, '必须提供绝对路径的应用私有数据目录');
  }
  if (typeof opts.runId !== 'string' || !constants.RUN_ID_PATTERN.test(opts.runId)) {
    return failure(CODES.ID_INVALID, 'runId 非法');
  }
  if (typeof opts.turnId !== 'string' || !constants.TURN_ID_PATTERN.test(opts.turnId)) {
    return failure(CODES.ID_INVALID, 'turnId 非法');
  }
  const attemptNumber = parseAttemptNumber(opts.attempt);
  if (attemptNumber === null) return failure(CODES.ID_INVALID, 'attempt 非法（必须是 attempt-<1..9999>）');

  // 1) 版本身份：recomputes `versions/<id>/source` 摘要并与登记值/索引/采用记录比对。
  const identity = versionsMod.verifyExportIdentity({
    userDataDir: opts.userDataDir,
    projectId: opts.projectId,
    ...(typeof opts.versionId === 'string' && opts.versionId ? { versionId: opts.versionId } : {}),
  });
  if (!identity.ok) {
    return failure(mapIdentityFailure(identity), identity.message || '版本身份校验失败');
  }
  const versionId = identity.versionId;
  const adoption = identity.adoption && typeof identity.adoption === 'object' ? identity.adoption : null;
  if (!adoption) {
    return failure(EXPORT_CODES.NOT_ADOPTED, '当前版本没有采用记录：只有 adopted attempt 才能导出');
  }
  if (adoption.sourceKind !== 'agent-edit') {
    return failure(EXPORT_CODES.NOT_ADOPTED,
      '版本来源是 ' + String(adoption.sourceKind || 'unknown') + '，没有 adopted attempt 的派生导出树绑定');
  }
  if (adoption.runId !== opts.runId || adoption.attempt !== attemptNumber) {
    return failure(EXPORT_CODES.IDENTITY_MISMATCH, 'adopted attempt 与请求的 run/turn/attempt 不一致');
  }

  // 2) attempt.json：adopted 状态 + adoptedVersionId + 采用期重算过的导出树摘要
  const derived = workspaceMod.attemptPaths({
    userDataDir: opts.userDataDir,
    projectId: opts.projectId,
    runId: opts.runId,
    turnId: opts.turnId,
    attempt: attemptNumber,
  });
  if (!derived.ok) return failure(derived.code || CODES.WORKSPACE_NOT_FOUND, derived.message || 'attempt 路径不可用');
  const canonicalAttempt = paths.assertCanonicalDir(derived.attemptDir, CODES);
  if (!canonicalAttempt.ok) {
    return failure(EXPORT_CODES.SOURCE_MISSING, 'attempt 目录不可用或不是规范目录');
  }
  const read = manifestMod.readAttemptMeta({ attemptFile: derived.attemptFile, attemptDir: derived.attemptDir });
  if (!read.ok) return failure(EXPORT_CODES.NOT_ADOPTED, 'attempt 元数据不可读');
  const meta = read.meta || {};
  if (meta.status !== 'adopted') {
    return failure(EXPORT_CODES.NOT_ADOPTED, 'attempt 当前状态是 ' + String(meta.status || 'unknown') + '，只有 adopted 才能导出');
  }
  if (meta.adoptedVersionId !== versionId) {
    return failure(EXPORT_CODES.IDENTITY_MISMATCH,
      'attempt 采用的版本是 ' + String(meta.adoptedVersionId || 'unknown') + '，不是当前版本 ' + versionId);
  }

  // 3) 候选树摘要三方一致：版本 source（重算）/ 采用记录 integrity / attempt.json treeDigest
  const candidateTreeDigest = typeof meta.treeDigest === 'string' ? meta.treeDigest : null;
  if (!candidateTreeDigest || !adoption.integrity) {
    return failure(EXPORT_CODES.EVIDENCE_STALE, '缺少候选 treeDigest 绑定，按陈旧证据处理');
  }
  if (candidateTreeDigest !== adoption.integrity || adoption.integrity !== identity.treeDigest) {
    return failure(EXPORT_CODES.EVIDENCE_STALE,
      '候选 treeDigest 与版本 source / 采用记录不一致（重算不符），拒绝导出');
  }

  // 4) 派生导出树位置（只认 attempt.json 里 adopt 期落下的相对引用）
  const exportRelative = typeof meta.exportRelative === 'string' ? meta.exportRelative : null;
  if (!exportRelative) {
    return failure(EXPORT_CODES.SOURCE_MISSING, 'adopt 期没有记录派生导出树（exportRelative 缺失），无法导出');
  }
  if (path.isAbsolute(exportRelative) || exportRelative.includes('\\')) {
    return failure(EXPORT_CODES.SOURCE_MISSING, '导出树相对引用不规范，拒绝使用');
  }
  const safeRelative = paths.assertSafeRelativePath(exportRelative, CODES, { maxLength: constants.LIMITS.maxPathLength });
  if (!safeRelative.ok) return failure(EXPORT_CODES.SOURCE_MISSING, '导出树相对引用非法');
  const exportRoot = path.resolve(derived.attemptDir, ...exportRelative.split('/'));
  if (!paths.isInside(derived.attemptDir, exportRoot)) {
    return failure(EXPORT_CODES.SOURCE_MISSING, '导出树越出本次 attempt 目录，拒绝使用');
  }
  const audited = paths.auditPath(derived.attemptDir, canonicalAttempt.realDir, exportRoot, CODES);
  if (!audited.ok) return failure(EXPORT_CODES.SOURCE_MISSING, '导出树路径审计失败');
  const canonicalExport = paths.assertCanonicalDir(exportRoot, CODES);
  if (!canonicalExport.ok) {
    return failure(EXPORT_CODES.SOURCE_MISSING, '派生导出树不存在或不是规范目录');
  }

  // 5) 导出树摘要重算：登记值缺失/不一致一律按陈旧证据处理（fail-closed）
  const recordedDigest = typeof meta.exportTreeDigest === 'string' ? meta.exportTreeDigest : null;
  if (!recordedDigest) {
    return failure(EXPORT_CODES.EVIDENCE_STALE, 'adopt 期没有记录 exportTreeDigest（旧格式/被改写），拒绝导出');
  }
  let actualDigest = null;
  try {
    actualDigest = exportTreeDigestOf(exportRoot);
  } catch (error) {
    return failure(EXPORT_CODES.EVIDENCE_STALE, '派生导出树无法重算摘要，拒绝导出');
  }
  if (actualDigest !== recordedDigest) {
    return failure(EXPORT_CODES.EVIDENCE_STALE, '派生导出树内容与 adopt 期摘要不一致（重算不符），拒绝导出');
  }

  return ok({
    projectId: opts.projectId,
    versionId,
    runId: opts.runId,
    turnId: opts.turnId,
    attempt: attemptNumber,
    attemptId: derived.attemptId,
    attemptDir: derived.attemptDir,
    exportRoot,
    exportRelative,
    exportTreeDigest: actualDigest,
    candidateTreeDigest,
    versionSourceTreeDigest: identity.treeDigest,
    adoption,
    targetPage: typeof meta.targetPage === 'string' ? meta.targetPage : null,
  });
}

/* ------------------------------------------------------------------ */
/* 写：导出                                                           */
/* ------------------------------------------------------------------ */

function appidKindOf(dir) {
  const appid = readProjectAppid(dir);
  if (appid === null) return 'missing';
  if (appid === 'touristappid') return 'touristappid';
  return APPID_PATTERN.test(appid) ? 'appid' : 'unknown';
}

function readProjectAppid(dir) {
  let configName = 'project.config.json';
  try {
    const appidMod = require('../appid-postprocess.cjs');
    if (typeof appidMod.PROJECT_CONFIG === 'string' && appidMod.PROJECT_CONFIG) configName = appidMod.PROJECT_CONFIG;
  } catch (error) {
    /* 拿不到常量时退回同名约定，只用于只读分类 */
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, configName), 'utf8'));
    return typeof parsed.appid === 'string' && parsed.appid ? parsed.appid.toLowerCase() : null;
  } catch (error) {
    return null;
  }
}

/** 删除本次创建的目标目录；预先存在的空目录只删本次复制进去的条目（不删既有目录）。 */
function cleanupTarget(targetDir, parentDir, createdByUs) {
  if (path.dirname(targetDir) !== parentDir) return false;
  if (createdByUs) return paths.removeTreeSafely(targetDir);
  let entries = [];
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch (error) {
    return false;
  }
  let allRemoved = true;
  for (const entry of entries) {
    if (!paths.removeTreeSafely(path.join(targetDir, entry.name))) allRemoved = false;
  }
  return allRemoved;
}

/** applyAppid 的回滚备份目录（`<parent>/.appid-backup/<name>-<stamp>`）由本次调用产生：成功复核后清掉。 */
function removeAppidBackup(backupDir, parentDir) {
  if (typeof backupDir !== 'string' || !backupDir) return false;
  if (!paths.isInside(parentDir, backupDir)) return false;
  if (path.basename(path.dirname(backupDir)) !== '.appid-backup') return false;
  return paths.removeTreeSafely(backupDir);
}

/**
 * 把 adopted 版本的派生导出树导出到受控目标位置。
 *
 * @param {object} options
 * @param {string} options.projectId
 * @param {string} options.userDataDir
 * @param {string} options.runId
 * @param {string} options.turnId
 * @param {number|string} options.attempt
 * @param {string} [options.versionId]
 * @param {string} options.targetToken `__default__` | `__preview__`（由主进程解析）
 * @param {string} options.exportParentDir 已解析的目标父目录（绝对路径，主进程按 token 给）
 * @param {string} [options.appId] 显式 wx AppID（缺省不写，保持候选导出树原样）
 * @param {() => number} [options.now] 时间源
 * @param {() => boolean} [options.shouldCancel] 取消探针（每步之间调用）
 */
function exportAdoptedVersion(options) {
  const opts = options || {};
  const clock = typeof opts.now === 'function' ? opts.now : Date.now;

  const token = opts.targetToken;
  if (typeof token !== 'string' || !TARGET_TOKENS.includes(token)) {
    return failure(EXPORT_CODES.TARGET_INVALID, '导出目标位置只接受既有 token（' + TARGET_TOKENS.join(' / ') + '）');
  }
  const appId = typeof opts.appId === 'string' && opts.appId.trim() ? opts.appId.trim().toLowerCase() : null;
  if (appId && !APPID_PATTERN.test(appId)) {
    return failure(EXPORT_CODES.APPID_FAILED, 'AppID 格式不正确（wx + 16 位十六进制）');
  }
  if (typeof opts.exportParentDir !== 'string' || !path.isAbsolute(opts.exportParentDir)) {
    return failure(EXPORT_CODES.TARGET_INVALID, '导出目标父目录必须由主进程按 token 解析后注入');
  }
  const shouldCancel = typeof opts.shouldCancel === 'function' ? opts.shouldCancel : () => false;

  const source = resolveAdoptedExportSource(opts);
  if (!source.ok) return source;
  if (shouldCancel()) return failure(EXPORT_CODES.CANCELLED, '导出已取消：没有创建任何目录');

  // 目标父目录：canonical 化（拒绝链接/仓库内路径），必要时逐段创建。
  const parent = paths.ensureCanonicalDirectory(opts.exportParentDir, CODES);
  if (!parent.ok) {
    return failure(EXPORT_CODES.TARGET_INVALID, '导出目标位置不可用（rejected=' + String(parent.code || 'unknown') + '）');
  }
  const targetName = targetNameOf(source.projectId, source.versionId);
  const targetDir = path.join(parent.dir, targetName);
  if (!paths.isInside(parent.dir, targetDir)) {
    return failure(EXPORT_CODES.TARGET_INVALID, '目标目录越出导出位置');
  }

  // 目标目录：必须不存在或为空；绝不覆盖既有导出。
  let createdByUs = false;
  if (fs.existsSync(targetDir)) {
    const existing = paths.assertCanonicalDir(targetDir, CODES);
    if (!existing.ok) return failure(EXPORT_CODES.TARGET_INVALID, '目标路径已存在且不是规范目录（链接/文件），拒绝导出');
    let entries = [];
    try {
      entries = fs.readdirSync(targetDir);
    } catch (error) {
      return failure(EXPORT_CODES.TARGET_INVALID, '目标目录不可读，拒绝导出');
    }
    if (entries.length > 0) {
      return failure(EXPORT_CODES.TARGET_NOT_EMPTY, '目标目录已存在且非空，拒绝覆盖既有导出：' + targetName);
    }
  } else {
    try {
      fs.mkdirSync(targetDir, { recursive: false, mode: 0o700 });
      createdByUs = true;
    } catch (error) {
      return failure(EXPORT_CODES.FAILED, '创建目标目录失败（code=' + String((error && error.code) || 'unknown') + '）');
    }
    const audited = paths.auditPath(parent.dir, parent.realDir, targetDir, CODES);
    if (!audited.ok) {
      cleanupTarget(targetDir, parent.dir, true);
      return failure(EXPORT_CODES.TARGET_INVALID, '目标目录审计失败（链接/越界），已清理');
    }
  }

  const discard = (code, message) => {
    cleanupTarget(targetDir, parent.dir, createdByUs);
    return failure(code, message);
  };

  // 复制（只复制真实文件、不跟随链接；沿用 B1 同一份实现）
  let copied = null;
  try {
    copied = workspaceMod.copySourceTree(source.exportRoot, targetDir, constants.LIMITS);
  } catch (error) {
    const reason = error && error.code ? String(error.code) : String((error && error.message) || 'unknown');
    return discard(EXPORT_CODES.FAILED, '复制派生导出树失败（' + reason + '），已清理本次目标目录');
  }
  if (shouldCancel()) {
    return discard(EXPORT_CODES.CANCELLED, '导出已取消：本次目标目录已删除');
  }

  // 复制后立刻复核：目标树摘要必须与 adopt 期摘要一致（同源，不重新 compose）
  let finalDigest = null;
  try {
    finalDigest = exportTreeDigestOf(targetDir);
  } catch (error) {
    return discard(EXPORT_CODES.FAILED, '导出目录摘要不可计算，已清理本次目标目录');
  }
  if (finalDigest !== source.exportTreeDigest) {
    return discard(EXPORT_CODES.FAILED, '导出目录摘要与 adopt 期导出树不一致，已清理本次目标目录');
  }

  const candidateAppidKind = appidKindOf(targetDir);
  let appidRecord = Object.freeze({
    applied: false,
    kind: candidateAppidKind,
    masked: null,
    sidecarRelative: null,
    backupRemoved: null,
  });

  if (appId) {
    let appidMod = null;
    try {
      appidMod = require('../appid-postprocess.cjs');
    } catch (error) {
      return discard(EXPORT_CODES.APPID_FAILED, 'AppID 后处理模块不可用');
    }
    let applied = null;
    try {
      applied = appidMod.applyAppid({ outputPath: targetDir, appid: appId, now: () => new Date(clock()) });
    } catch (error) {
      const reason = error && error.code ? String(error.code) : 'APPID_WRITE_FAILED';
      // applyAppid 自身失败会回滚；这里再兜底清一次本次目录，绝不留半成品。
      return discard(EXPORT_CODES.APPID_FAILED, 'AppID 写入失败（' + reason + '）：本次没有产生可用导出，目标目录已清理');
    }
    if (!applied || applied.verified !== true) {
      return discard(EXPORT_CODES.APPID_FAILED, 'AppID 写入后自检未通过（未 verified），已清理本次目标目录');
    }
    let appidDigest = null;
    try {
      appidDigest = exportTreeDigestOf(targetDir);
    } catch (error) {
      return discard(EXPORT_CODES.APPID_FAILED, 'AppID 写入后摘要不可计算，已清理本次目标目录');
    }
    finalDigest = appidDigest;
    const removed = applied.backupDir ? removeAppidBackup(applied.backupDir, parent.dir) : false;
    appidRecord = Object.freeze({
      applied: true,
      kind: 'appid',
      masked: typeof appidMod.maskAppid === 'function' ? appidMod.maskAppid(appId) : null,
      sidecarRelative: typeof appidMod.SIDECAR_FILE === 'string' ? appidMod.SIDECAR_FILE : null,
      backupRemoved: removed,
    });
    if (shouldCancel()) {
      return discard(EXPORT_CODES.CANCELLED, '导出已取消：本次目标目录已删除');
    }
  }

  // 最终复核：fileCount 与摘要都从**落盘的目标目录**重新算一次，不用复制时的中间值冒充。
  let finalFileCount = 0;
  let verifiedDigest = null;
  try {
    finalFileCount = fileCountOf(targetDir);
    verifiedDigest = exportTreeDigestOf(targetDir);
  } catch (error) {
    return discard(EXPORT_CODES.FAILED, '导出目录复核失败，已清理本次目标目录');
  }
  if (verifiedDigest !== finalDigest || finalFileCount === 0) {
    return discard(EXPORT_CODES.FAILED, '导出目录复核摘要不一致，已清理本次目标目录');
  }

  return ok({
    status: 'EXPORTED',
    projectId: source.projectId,
    versionId: source.versionId,
    runId: source.runId,
    turnId: source.turnId,
    attemptId: source.attemptId,
    targetToken: token,
    // 只给目录名与父目录的 token，不回传任何绝对路径
    targetName,
    exportRelative: source.exportRelative,
    fileCount: finalFileCount,
    totalBytes: copied && Number.isFinite(copied.totalBytes) ? copied.totalBytes : 0,
    // 两个摘要分别记录，不混称：源 = adopt 期已校验的派生导出树；最终 = 落盘目标目录（含 AppID 后处理）
    sourceExportTreeDigest: source.exportTreeDigest,
    exportTreeDigest: verifiedDigest,
    versionSourceTreeDigest: source.versionSourceTreeDigest,
    candidateTreeDigest: source.candidateTreeDigest,
    appid: appidRecord,
    at: new Date(clock()).toISOString(),
  });
}

module.exports = {
  EXPORT_CODES,
  TARGET_TOKENS,
  EXPORT_DIGEST_EXCLUDE,
  TARGET_NAME_PREFIX,
  targetNameOf,
  exportTreeDigestOf,
  resolveAdoptedExportSource,
  exportAdoptedVersion,
};
