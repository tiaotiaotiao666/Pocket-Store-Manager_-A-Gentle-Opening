'use strict';

/**
 * P5：已采用候选前端的「项目私有 overlay」解析与快照白名单（Electron 主进程）。
 *
 * 两个职责都只碰应用私有工作区：
 * 1. `pickAdoption`：project.json 只允许存 id/version/摘要/相对路径/Plan 引用/验证状态；
 *    base64、本机绝对路径、原始 trace 与大错误文本一律丢弃（与 renderer 的
 *    `src/domain/projectSnapshot.mjs` 同形，测试做字节级对齐）。
 * 2. `inspectAdoption` / `resolveExportOverlay`：按 projectId+runId+attempt 推导目录，
 *    逐段 canonical 复核，校验 attempt.json / run.json / overlay 注册表摘要，
 *    确认「重开项目」和「正式导出」用的是同一个候选 overlay。
 *
 * 安全不变量：绝不接受调用方传入的目录；不写全局 templates/miniprogram/Registry；
 * 返回体不含本机绝对路径。
 */

const fs = require('node:fs');
const path = require('node:path');

const workspace = require('./workspace.cjs');
const { verifyOverlay, overlayAssetRoots } = require('./registry-overlay.cjs');
const digest = require('../../scripts/composer/digest.cjs');

const SCHEMA_VERSION = 'frontend-candidate-adoption.v1';
const STATUSES = Object.freeze(['none', 'adopted', 'unavailable']);
const RUNTIME_STATUSES = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN']);

const LIMITS = Object.freeze({
  maxText: 120,
  maxId: 80,
  maxVersion: 24,
  maxPath: 240,
  maxIssueChars: 160,
  maxScreenshots: 24,
  maxPreviousDepth: 1,
  maxMetaBytes: 128 * 1024,
});

const CODES = Object.freeze({
  INVALID: 'FRONTEND_CANDIDATE_INVALID',
  MISSING: 'FRONTEND_CANDIDATE_MISSING',
  UNVERIFIED: 'FRONTEND_CANDIDATE_UNVERIFIED',
  DIGEST_MISMATCH: 'FRONTEND_DIGEST_MISMATCH',
  OVERLAY_MISSING: 'FRONTEND_OVERLAY_MISSING',
  OVERLAY_MISMATCH: 'FRONTEND_OVERLAY_MISMATCH',
  WORKSPACE_INVALID: 'FRONTEND_WORKSPACE_INVALID',
  // B1：采用与导出闸门（全部为主进程按磁盘记录判定，忽略渲染层自报）
  NOT_ADOPTED: 'FRONTEND_CANDIDATE_NOT_ADOPTED',
  ADOPTION_MISMATCH: 'FRONTEND_CANDIDATE_ADOPTION_MISMATCH',
  RUNTIME_EVIDENCE_MISSING: 'FRONTEND_RUNTIME_EVIDENCE_MISSING',
  RUNTIME_EVIDENCE_STALE: 'FRONTEND_RUNTIME_EVIDENCE_STALE',
  RUNTIME_FAILED: 'FRONTEND_RUNTIME_FAILED',
  PARTIAL_NOT_CONFIRMED: 'FRONTEND_PARTIAL_NOT_CONFIRMED',
});

/** attempt 下的采用记录与运行时证据文件名（与 frontend-reconstruct-ipc 写入侧一致）。 */
const ADOPTION_RECORD_FILE = 'adopted.json';
const RUNTIME_EVIDENCE_FILE = 'frontend-runtime.json';
const RUNTIME_EVIDENCE_DIR = /^runtime(?:-([1-9][0-9]?))?$/;
const MAX_EVIDENCE_BYTES = 512 * 1024;

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const DRIVE_PATTERN = /^[A-Za-z]:/;
const RUN_ID_PATTERN = /^frun-[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
const CANDIDATE_OVERLAY_KEYS = Object.freeze([
  'projectId',
  'runId',
  'attempt',
  'candidateId',
  'candidateVersion',
  'integrity',
  'runtimeStatus',
  'repairs',
]);

function canonicalRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > LIMITS.maxPath) return null;
  if (value !== value.trim() || value.includes('\\') || value.includes('\0')) return null;
  if (value.startsWith('/') || DRIVE_PATTERN.test(value)) return null;
  const segments = value.split('/');
  if (!segments.every((segment) => segment && segment !== '.' && segment !== '..')) return null;
  return value;
}

function looksLikeBlob(value) {
  return typeof value === 'string' && value.length > 400 && /^[A-Za-z0-9+/=\s]+$/.test(value);
}

function candidateText(value, maxLength) {
  if (typeof value !== 'string' || looksLikeBlob(value)) return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function candidateDigest(value) {
  return typeof value === 'string' && SHA256_PATTERN.test(value) ? value : null;
}

function pickPlan(raw) {
  const plan = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const pack = plan.frontendPack && typeof plan.frontendPack === 'object' ? plan.frontendPack : {};
  const base = plan.baseTemplate && typeof plan.baseTemplate === 'object' ? plan.baseTemplate : {};
  return {
    planId: candidateText(plan.planId, 60) || null,
    planVersion: candidateText(plan.planVersion, 24) || null,
    frontendPack: {
      id: candidateText(pack.id, LIMITS.maxId) || null,
      version: candidateText(pack.version, LIMITS.maxVersion) || null,
    },
    baseTemplate: {
      id: candidateText(base.id, 40) || 'ordering-base',
      version: candidateText(base.version, LIMITS.maxVersion) || null,
    },
  };
}

function pickVerification(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    static: source.static === 'pass' ? 'pass' : (source.static === 'fail' ? 'fail' : 'unknown'),
    runtime: RUNTIME_STATUSES.includes(source.runtime) ? source.runtime : 'NOT_RUN',
    repairs: Number.isInteger(source.repairs) && source.repairs >= 0 && source.repairs <= 2 ? source.repairs : 0,
    screenshots: Number.isInteger(source.screenshots) && source.screenshots >= 0
      ? Math.min(source.screenshots, LIMITS.maxScreenshots)
      : 0,
    checkedAt: candidateText(source.checkedAt, 40) || null,
  };
}

function pickEvidence(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    dryRunRelative: canonicalRelativePath(source.dryRunRelative),
    runtimeRelative: canonicalRelativePath(source.runtimeRelative),
  };
}

function pickIssue(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = candidateText(raw.code, 60);
  const message = candidateText(raw.message, LIMITS.maxIssueChars);
  if (!code && !message) return null;
  return {
    code: code || CODES.INVALID,
    message: message || '已采用的候选前端当前不可用，已回退到 Base 页面。',
  };
}

function emptyAdoption() {
  return {
    schemaVersion: SCHEMA_VERSION,
    status: 'none',
    candidateId: null,
    candidateVersion: null,
    integrity: null,
    runId: null,
    projectId: null,
    attempt: null,
    overlayRelative: null,
    attemptRelative: null,
    registryDigest: null,
    plan: pickPlan(null),
    verification: pickVerification(null),
    evidence: pickEvidence(null),
    adoptedAt: null,
    userAccepted: false,
    previous: null,
    issue: null,
    verified: false,
  };
}

/** 与 projectSnapshot.pickFrontendCandidate 同形：白名单 + 越界/大文本剥离 + 失败关闭。 */
function pickAdoption(raw, options = {}) {
  const empty = emptyAdoption();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const depth = Number.isInteger(options.depth) && options.depth >= 0 ? options.depth : 0;
  const declared = STATUSES.includes(raw.status) ? raw.status : 'none';
  if (declared === 'none') return empty;

  const candidateId = candidateText(raw.candidateId, LIMITS.maxId);
  const candidateVersion = candidateText(raw.candidateVersion, LIMITS.maxVersion);
  const integrity = candidateDigest(raw.integrity);
  const overlayRelative = canonicalRelativePath(raw.overlayRelative);
  const attemptRelative = canonicalRelativePath(raw.attemptRelative);
  const registryDigest = candidateDigest(raw.registryDigest);
  const plan = pickPlan(raw.plan);
  const verification = pickVerification(raw.verification);
  const evidence = pickEvidence(raw.evidence);
  const identity = {
    candidateId: candidateId || null,
    candidateVersion: candidateVersion || null,
    integrity,
    runId: RUN_ID_PATTERN.test(candidateText(raw.runId, 80)) ? candidateText(raw.runId, 80) : null,
    projectId: candidateText(raw.projectId, LIMITS.maxId) || null,
    attempt: Number.isInteger(raw.attempt) && raw.attempt >= 1 && raw.attempt <= 9999 ? raw.attempt : null,
    plan,
    verification,
    evidence,
    adoptedAt: candidateText(raw.adoptedAt, 40) || null,
    userAccepted: raw.userAccepted === true,
  };
  if (!candidateId || !candidateVersion) {
    return { ...empty, ...identity, status: 'unavailable', issue: { code: CODES.INVALID, message: '候选记录缺少 id/version，已回退到 Base 页面。' } };
  }
  // 用户验收的直接代码候选没有 DSL overlay，只有候选工程目录；它的身份靠 integrity 复核。
  if (declared === 'adopted' && !overlayRelative && !identity.userAccepted) {
    return { ...empty, ...identity, status: 'unavailable', issue: { code: CODES.OVERLAY_MISSING, message: '候选 overlay 引用缺失，已回退到 Base 页面。' } };
  }
  if (declared === 'adopted' && !integrity) {
    return { ...empty, ...identity, status: 'unavailable', issue: { code: CODES.DIGEST_MISMATCH, message: '候选摘要缺失，已回退到 Base 页面。' } };
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    status: declared,
    ...identity,
    overlayRelative,
    attemptRelative,
    registryDigest,
    previous: depth < LIMITS.maxPreviousDepth && raw.previous && typeof raw.previous === 'object'
      ? pickAdoption(raw.previous, { depth: depth + 1 })
      : null,
    issue: declared === 'unavailable'
      ? (pickIssue(raw.issue) || { code: CODES.INVALID, message: '已采用的候选前端当前不可用，已回退到 Base 页面。' })
      : null,
    verified: false,
  };
}

function readJsonBounded(file, limit) {
  let stats;
  try {
    stats = fs.statSync(file);
  } catch (error) {
    return { ok: false, code: 'ENOENT', message: '文件不存在' };
  }
  if (!stats.isFile() || stats.size > limit) {
    return { ok: false, code: 'TOO_LARGE', message: '文件体积超过上限或不是普通文件' };
  }
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { ok: false, code: 'INVALID', message: 'JSON 无法解析' };
  }
}

function fail(code, message, details) {
  return { ok: false, code, message, details: details || null };
}

/**
 * 按 projectId+runId+attempt 解析 attempt 目录（不创建任何东西）。
 * 只接受 id：调用方给不了目录。
 */
function resolveAttempt(userDataDir, projectId, runId, attempt) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    return fail(CODES.WORKSPACE_INVALID, '应用私有目录不可用，无法确认候选 overlay');
  }
  if (typeof projectId !== 'string' || !workspace.PROJECT_ID_PATTERN.test(projectId)) {
    return fail(CODES.INVALID, '候选记录缺少合法的 projectId');
  }
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    return fail(CODES.INVALID, '候选记录缺少合法的 runId');
  }
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 9999) {
    return fail(CODES.INVALID, '候选记录缺少合法的 attempt');
  }
  const paths = workspace.workspacePaths({ userDataDir, projectId, runId });
  if (!paths.ok) {
    return fail(CODES.WORKSPACE_INVALID, '候选工作区路径不可用');
  }
  const attemptDir = path.join(paths.attemptsDir, 'attempt-' + attempt);
  if (!workspace.isInsideOrEqual(paths.attemptsDir, attemptDir)) {
    return fail(CODES.WORKSPACE_INVALID, '候选目录越界');
  }
  if (!fs.existsSync(attemptDir)) {
    return fail(CODES.MISSING, '候选 attempt 已不存在（可能被清理），请重新生成');
  }
  const audit = workspace.auditPath(paths.userDataDir, paths.userDataReal, attemptDir);
  if (!audit.ok) {
    return fail(CODES.WORKSPACE_INVALID, '候选目录不规范（可能存在链接或越界）');
  }
  const canonical = workspace.assertCanonicalDir(attemptDir);
  if (!canonical.ok) {
    return fail(CODES.WORKSPACE_INVALID, '候选目录不是规范目录');
  }
  const metaRead = readJsonBounded(path.join(attemptDir, 'attempt.json'), LIMITS.maxMetaBytes);
  if (!metaRead.ok) {
    return fail(CODES.MISSING, '候选 attempt.json 不可用：' + metaRead.message);
  }
  const meta = metaRead.value;
  if (!meta || typeof meta !== 'object'
    || meta.schemaVersion !== 'frontend-attempt.v1'
    || meta.projectId !== projectId
    || meta.runId !== runId
    || meta.attempt !== attempt
    || meta.status !== 'committed'
    || !meta.candidate || typeof meta.candidate !== 'object') {
    return fail(CODES.INVALID, '候选 attempt.json 与请求的身份不一致');
  }
  const run = workspace.readRun(paths);
  const registered = Boolean(run
    && run.schemaVersion === 'frontend-run.v1'
    && run.projectId === projectId
    && run.runId === runId
    && Array.isArray(run.attempts)
    && run.attempts.some((entry) => entry && entry.attempt === attempt
      && entry.candidateId === meta.candidate.id
      && entry.integrity === meta.candidate.integrity));
  if (!registered) {
    return fail(CODES.INVALID, '候选 attempt 未在本应用的 run.json 里登记');
  }
  return {
    ok: true,
    attemptDir,
    meta,
    overlayDir: path.join(attemptDir, 'overlay'),
    attemptRelative: path.relative(paths.userDataDir, attemptDir).replace(/\\/g, '/'),
    overlayRelative: path.relative(paths.userDataDir, path.join(attemptDir, 'overlay')).replace(/\\/g, '/'),
  };
}

/**
 * 直接代码候选：只认本次 attempt 的 candidate/，不混入旧 DSL Registry。
 * 摘要口径必须与物化侧（base-candidate）和导出侧（export-adopted）同一个 `treeSha256`，
 * 否则「采用时记的摘要」与「重开/导出时算的摘要」会永远对不上。
 */
function verifyDirectCandidate(attemptInfo) {
  const root = path.join(attemptInfo.attemptDir, 'candidate');
  if (!fs.existsSync(path.join(root, 'app.json'))) {
    return fail(CODES.MISSING, '候选工程目录或 app.json 不存在');
  }
  const integrity = digest.treeSha256(root);
  return { ok: true, directProjectRoot: root, integrity, registryDigest: null, assetRoots: [] };
}

function verifyOverlayForCandidate(attemptInfo, candidateId, candidateVersion, integrity) {
  if (!fs.existsSync(attemptInfo.overlayDir)) {
    return fail(CODES.MISSING, '候选 overlay 目录已不存在');
  }
  let verified;
  try {
    verified = verifyOverlay({ overlayRoot: attemptInfo.overlayDir });
  } catch (error) {
    return fail(CODES.INVALID, '候选 overlay 校验异常');
  }
  if (!verified.ok) {
    return fail(CODES.DIGEST_MISMATCH, '候选 overlay 摘要不一致：' + (verified.message || verified.code || '校验失败'));
  }
  const key = candidateId + '@' + candidateVersion;
  const candidate = verified.loaded && verified.loaded.byKey ? verified.loaded.byKey.get(key) : null;
  if (!candidate || candidate.kind !== 'frontend-pack') {
    return fail(CODES.OVERLAY_MISMATCH, '候选 overlay 中没有 ' + key + ' 这个 FrontendPack');
  }
  if (integrity && candidate.integrity !== integrity) {
    return fail(CODES.DIGEST_MISMATCH, '候选 integrity 与 overlay 不一致');
  }
  return {
    ok: true,
    overlayRoot: attemptInfo.overlayDir,
    assetRoots: overlayAssetRoots(attemptInfo.overlayDir),
    integrity: candidate.integrity,
    registryDigest: verified.registryDigest
      || (verified.loaded && verified.loaded.registryDigest)
      || null,
  };
}

/**
 * 重开项目时的完整性校验：快照里的 adoption 必须能对上同一 attempt 的 overlay 与摘要。
 */
function inspectAdoption(options = {}) {
  const adoption = pickAdoption(options.adoption);
  if (adoption.status !== 'adopted') {
    return fail(adoption.issue ? adoption.issue.code : CODES.INVALID, adoption.issue ? adoption.issue.message : '没有已采用的候选前端');
  }
  const resolved = resolveAttempt(options.userDataDir, options.projectId, adoption.runId, adoption.attempt);
  if (!resolved.ok) return resolved;
  const meta = resolved.meta;
  if (meta.candidate.id !== adoption.candidateId || meta.candidate.version !== adoption.candidateVersion) {
    return fail(CODES.OVERLAY_MISMATCH, '快照候选与 attempt.json 不是同一个候选');
  }
  const direct = fs.existsSync(path.join(resolved.attemptDir, 'candidate', 'app.json'));
  // 直接代码候选（用户验收）改过 candidate/ 源码，attempt.json 的 integrity 是物化时的旧值，
  // 真实身份以候选树摘要为准，因此这里不能拿旧摘要判漂移。
  if (!adoption.userAccepted && adoption.integrity && meta.candidate.integrity !== adoption.integrity) {
    return fail(CODES.DIGEST_MISMATCH, '快照候选摘要与 attempt.json 不一致');
  }
  if (adoption.overlayRelative && adoption.overlayRelative !== resolved.overlayRelative) {
    return fail(CODES.OVERLAY_MISMATCH, '快照 overlay 引用与当前工作区不一致');
  }
  const verified = direct
    ? verifyDirectCandidate(resolved)
    : verifyOverlayForCandidate(resolved, adoption.candidateId, adoption.candidateVersion, adoption.integrity);
  if (!verified.ok) return verified;
  if (adoption.integrity && adoption.integrity !== verified.integrity) {
    return fail(CODES.DIGEST_MISMATCH, '候选工程在采用后发生了变化，请重新验收');
  }
  if (!direct && adoption.registryDigest && verified.registryDigest && adoption.registryDigest !== verified.registryDigest) {
    return fail(CODES.DIGEST_MISMATCH, '候选 overlay 注册表摘要与快照不一致');
  }
  return {
    ok: true,
    adoption: { ...adoption, verified: true },
    overlayRoot: verified.overlayRoot || verified.directProjectRoot,
    directProjectRoot: verified.directProjectRoot || null,
    assetRoots: verified.assetRoots,
    candidate: {
      candidateId: adoption.candidateId,
      candidateVersion: adoption.candidateVersion,
      integrity: verified.integrity,
      runtimeStatus: adoption.verification.runtime,
      repairs: adoption.verification.repairs,
    },
    verification: adoption.verification,
    attemptRelative: resolved.attemptRelative,
    overlayRelative: resolved.overlayRelative,
  };
}

function readJsonFileBounded(file, maxBytes) {
  let stats;
  try {
    stats = fs.statSync(file);
  } catch (error) {
    return { ok: false, code: 'missing' };
  }
  if (!stats.isFile() || stats.size > maxBytes) return { ok: false, code: 'invalid' };
  try {
    const text = fs.readFileSync(file, 'utf8');
    const value = JSON.parse(text);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, code: 'invalid' };
  }
}

/** 读取 attempt 下的采用记录；缺失或损坏都返回结构化失败。 */
function readAdoptionRecord(attemptDir) {
  const read = readJsonFileBounded(path.join(attemptDir, ADOPTION_RECORD_FILE), MAX_EVIDENCE_BYTES);
  if (!read.ok) {
    return fail(CODES.NOT_ADOPTED, '这个候选还没有被采用：找不到采用记录');
  }
  if (!read.value || typeof read.value !== 'object' || Array.isArray(read.value)) {
    return fail(CODES.NOT_ADOPTED, '采用记录格式不可用，已阻断导出；请重新采用这个候选');
  }
  return { ok: true, record: read.value };
}

/** 读取 attempt 下最新一次微信运行时证据（runtime / runtime-2 / …）。 */
function readLatestRuntimeEvidence(attemptDir) {
  const dir = path.join(attemptDir, 'verification');
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return fail(CODES.RUNTIME_EVIDENCE_MISSING, '还没有微信运行时验证证据；不能把未验证的候选当成成果导出');
  }
  const ranked = entries
    .filter((entry) => entry.isDirectory() && RUNTIME_EVIDENCE_DIR.test(entry.name))
    .map((entry) => ({ name: entry.name, rank: Number((RUNTIME_EVIDENCE_DIR.exec(entry.name) || [])[1] || 1) }))
    .sort((a, b) => b.rank - a.rank);
  if (ranked.length === 0) {
    return fail(CODES.RUNTIME_EVIDENCE_MISSING, '还没有微信运行时验证证据；不能把未验证的候选当成成果导出');
  }
  const dirName = ranked[0].name;
  const read = readJsonFileBounded(path.join(dir, dirName, RUNTIME_EVIDENCE_FILE), MAX_EVIDENCE_BYTES);
  if (!read.ok || !read.value || typeof read.value !== 'object' || Array.isArray(read.value)) {
    return fail(CODES.RUNTIME_EVIDENCE_MISSING, '微信运行时证据不可读，已阻断导出；请重新验证');
  }
  return { ok: true, dirName, evidence: read.value };
}

/**
 * B1 采用闸门（供 adopt 与 export 共用）：
 * 1) adopted.json 必须存在，且 candidateId / version / integrity 与 attempt.json 一致；
 * 2) 运行时状态只认主进程从 attempt 目录读到的最新证据，忽略调用方自报；
 * 3) 证据必须属于同一个候选（含 integrity），否则视为过期；
 * 4) FAIL 一律拒绝，partial 确认不得覆盖；
 * 5) 非 PASS 只有「采用记录里明确记录过 partialConfirmed 且状态一致」才放行。
 */
function adoptionGate(options = {}) {
  const attemptDir = options.attemptDir;
  const meta = options.meta;
  if (typeof attemptDir !== 'string' || !meta || !meta.candidate) {
    return fail(CODES.INVALID, '采用闸门缺少候选上下文，已阻断');
  }
  const expectedId = meta.candidate.id;
  const expectedVersion = meta.candidate.version;
  const expectedIntegrity = meta.candidate.integrity;

  const adopted = readAdoptionRecord(attemptDir);
  if (!adopted.ok) return adopted;
  const record = adopted.record;
  if (record.candidateId !== expectedId) {
    return fail(CODES.ADOPTION_MISMATCH, '采用记录里的候选与当前 attempt 不是同一个候选，已阻断');
  }
  if (record.candidateVersion !== expectedVersion) {
    return fail(CODES.ADOPTION_MISMATCH, '采用记录里的候选版本与当前 attempt 不一致，已阻断');
  }
  if (!record.userAccepted && record.integrity !== expectedIntegrity) {
    return fail(CODES.ADOPTION_MISMATCH, '采用记录里的候选摘要与当前 attempt 不一致，已阻断');
  }

  // 新参考图候选由用户明确验收，导出不再读取或要求任何微信运行时证据。
  if (record.userAccepted === true) {
    return {
      ok: true,
      runtimeStatus: 'NOT_RUN',
      partialConfirmed: false,
      evidenceDirName: null,
      evidenceGeneratedAt: null,
      adoptedAt: candidateText(record.adoptedAt, 40) || null,
    };
  }
  const runtime = readLatestRuntimeEvidence(attemptDir);
  if (!runtime.ok) return runtime;
  const evidence = runtime.evidence;
  const evidenceCandidate = evidence && evidence.candidate && typeof evidence.candidate === 'object'
    ? evidence.candidate
    : null;
  if (!evidenceCandidate || evidenceCandidate.id !== expectedId || evidenceCandidate.version !== expectedVersion) {
    return fail(CODES.RUNTIME_EVIDENCE_STALE, '微信运行时证据不属于当前候选（可能已重建），请重新验证后再导出');
  }
  if (evidenceCandidate.integrity !== expectedIntegrity) {
    return fail(CODES.RUNTIME_EVIDENCE_STALE, '微信运行时证据的候选摘要与当前候选不一致，请重新验证');
  }
  const status = RUNTIME_STATUSES.includes(evidence.status) ? evidence.status : 'NOT_RUN';
  const generatedAt = candidateText(evidence.generatedAt, 40) || null;
  if (status === 'FAIL') {
    return fail(CODES.RUNTIME_FAILED, '微信真实编译/关键交互验证失败（FAIL）；该候选不能采用，也不能导出');
  }
  // 证据必须与采用记录指向同一次验证；否则就是「采用之后证据又变了」。
  const recordedEvidence = record.evidence && typeof record.evidence === 'object' ? record.evidence : null;
  if (!recordedEvidence || recordedEvidence.dirName !== runtime.dirName || recordedEvidence.generatedAt !== generatedAt) {
    return fail(CODES.RUNTIME_EVIDENCE_STALE, '采用之后微信验证证据发生了变化，请重新确认后再导出');
  }
  if (status !== 'PASS' && record.partialConfirmed !== true) {
    return fail(CODES.PARTIAL_NOT_CONFIRMED, '微信验证未完成（' + status + '）；采用与导出都需要单独确认 partial');
  }
  return {
    ok: true,
    runtimeStatus: status,
    partialConfirmed: record.partialConfirmed === true,
    evidenceDirName: runtime.dirName,
    evidenceGeneratedAt: generatedAt,
    adoptedAt: candidateText(record.adoptedAt, 40) || null,
  };
}

/**
 * 正式导出入口：渲染进程只传候选 id，主进程按 id 解析同一 overlay 并校验摘要。
 * 缺 overlay / 摘要漂移 / Plan 与候选不一致都返回结构化失败，调用方必须阻断导出。
 * B1：overlay 校验通过后还要过采用闸门（adopted.json + 最新真实证据）。
 */
function resolveExportOverlay(options = {}) {
  const overlay = options.candidateOverlay;
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) {
    return fail(CODES.OVERLAY_MISSING, 'Plan 引用了候选 FrontendPack，但请求里没有候选 overlay');
  }
  const unknown = Object.keys(overlay).filter((key) => !CANDIDATE_OVERLAY_KEYS.includes(key));
  if (unknown.length > 0) {
    return fail(CODES.INVALID, '候选 overlay 只接受受控 id，不接受路径或额外字段');
  }
  const candidateId = candidateText(overlay.candidateId, LIMITS.maxId);
  const candidateVersion = candidateText(overlay.candidateVersion, LIMITS.maxVersion);
  const integrity = candidateDigest(overlay.integrity);
  if (!candidateId) return fail(CODES.INVALID, '候选 overlay 缺少 candidateId');
  const resolved = resolveAttempt(options.userDataDir, overlay.projectId, overlay.runId, overlay.attempt);
  if (!resolved.ok) return resolved;
  const meta = resolved.meta;
  const version = candidateVersion || meta.candidate.version;
  if (meta.candidate.id !== candidateId) {
    return fail(CODES.OVERLAY_MISMATCH, '候选 overlay 与 attempt.json 不是同一个候选');
  }
  if (candidateVersion && meta.candidate.version !== candidateVersion) {
    return fail(CODES.OVERLAY_MISMATCH, '候选版本与 attempt.json 不一致');
  }
  // 直接代码候选（用户验收）改过 candidate/ 源码，attempt.json 里的 integrity 是物化时的旧值：
  // 它的真实身份以候选树摘要为准，所以这里不能用旧摘要判漂移。
  const direct = fs.existsSync(path.join(resolved.attemptDir, 'candidate', 'app.json'));
  if (integrity && !direct && meta.candidate.integrity !== integrity) {
    return fail(CODES.DIGEST_MISMATCH, '候选摘要与 attempt.json 不一致');
  }
  const frontendPack = options.frontendPack && typeof options.frontendPack === 'object' ? options.frontendPack : null;
  if (frontendPack && (frontendPack.id !== candidateId || (frontendPack.version && frontendPack.version !== version))) {
    return fail(CODES.OVERLAY_MISMATCH, 'Plan 的 frontendPack 与候选 overlay 不一致');
  }
  const verified = direct
    ? verifyDirectCandidate(resolved)
    : verifyOverlayForCandidate(resolved, candidateId, version, integrity || meta.candidate.integrity);
  if (!verified.ok) return verified;
  if (direct && integrity && integrity !== verified.integrity) {
    return fail(CODES.DIGEST_MISMATCH, '候选工程在采用后发生了变化，请重新验收');
  }
  // B1：只信任磁盘上的 adopted.json；用户验收候选不读微信证据。
  const gate = adoptionGate({ attemptDir: resolved.attemptDir, meta });
  if (!gate.ok) return gate;
  return {
    ok: true,
    overlayRoot: verified.overlayRoot || verified.directProjectRoot,
    directProjectRoot: verified.directProjectRoot || null,
    assetRoots: verified.assetRoots,
    candidate: {
      candidateId,
      candidateVersion: version,
      integrity: verified.integrity,
      attempt: overlay.attempt,
      runId: overlay.runId,
      projectId: overlay.projectId,
      runtimeStatus: gate.runtimeStatus,
      partialConfirmed: gate.partialConfirmed,
      adoptedAt: gate.adoptedAt,
      repairs: Number.isInteger(overlay.repairs) && overlay.repairs >= 0 && overlay.repairs <= 2 ? overlay.repairs : 0,
      usedOverlay: true,
      // 直接代码候选：产物就是候选工程本体（没有 DSL overlay），导出侧据此走整棵复制。
      direct: Boolean(verified.directProjectRoot),
    },
    attemptRelative: resolved.attemptRelative,
    overlayRelative: resolved.overlayRelative,
  };
}

module.exports = {
  SCHEMA_VERSION,
  STATUSES,
  LIMITS,
  CODES,
  ADOPTION_RECORD_FILE,
  RUNTIME_EVIDENCE_FILE,
  CANDIDATE_OVERLAY_KEYS,
  canonicalRelativePath,
  pickAdoption,
  emptyAdoption,
  resolveAttempt,
  inspectAdoption,
  resolveExportOverlay,
  verifyOverlayForCandidate,
  readAdoptionRecord,
  readLatestRuntimeEvidence,
  adoptionGate,
};
