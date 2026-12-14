'use strict';

/**
 * code-edit 沙箱**执行器**（T2，plan §3.3 / §4-T2）。
 *
 * 定位：服务端只出 `code-edit.v1` 提案（见 `contracts/frontend-code-edit.v1.json`），
 * 由**桌面主进程**在这里把提案落到候选 attempt：`write` / `patch` / `delete`。
 * 本模块不做任何网络、不起进程、不接受任意命令，只在一个已校验的候选目录内写文件。
 *
 * 三条不可让步的性质：
 *
 * 1. **全或无（all-or-nothing）**：先把整份提案在**内存虚拟视图**里跑一遍（路径闸门 + 内容扫描 +
 *    大小上限 + diff 应用 + 结果正文复扫），任何一条不通过 → 整轮一个字节都不写，
 *    返回结构化 `rejected[]`（`code` 取契约 issueCodes、`reason` 是更细的稳定 slug）。
 * 2. **写前快照 + 可回滚**：落盘前对**本次将被触碰的每个路径**做快照（内容寻址 blob +
 *    manifest），落盘中途任何 IO 失败都自动回滚；对外也导出 `createSnapshot` / `rollback`，
 *    供上层按轮次整体回滚。回滚后单位级字节一致（快照 blob 带 sha256，回滚后复算校验）。
 * 3. **路径防护两道闸门**：策略层做词法校验（`code-edit-policy.cjs`），执行层再对每一级父目录
 *    复用 `workspace.cjs` 的 `resolveInside` / `auditPath` / `isLinkLike` / `realpathOf` 做物理校验，
 *    symlink / junction / `..` / 绝对路径 / 盘符一律拒绝。
 *
 * 日志：只记 `path` / 字节数 / code / reason / 快照 id，**从不**打印文件正文、diff 正文、密钥或绝对路径。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const contract = require('./code-edit-contract.generated.cjs');
const policy = require('./code-edit-policy.cjs');
const {
  resolveInside,
  assertSafeRelativePath,
  auditPath,
  isLinkLike,
  isInsideOrEqual,
  realpathOf,
  ensureDirectory,
  assertCanonicalDir,
  writeJsonAtomic,
  randomSuffix,
  samePath,
} = require('./workspace.cjs');

const { LIMITS, ISSUE, HOST_CODES, REASONS, rejection } = policy;

const CANDIDATE_DIR_NAME = 'candidate';
const SNAPSHOT_DIR_NAME = '.code-edit-snapshots';
const BLOB_DIR_NAME = 'blobs';
const MANIFEST_FILE = 'snapshot.json';
const SNAPSHOT_SCHEMA_VERSION = 'frontend-code-edit-snapshot.v1';
const SNAPSHOT_ID_PATTERN = /^snap-[0-9a-z]{1,12}-[0-9a-f]{8}$/;
const MAX_SNAPSHOT_PATHS = 64;

function ok(extra) {
  return Object.assign({ ok: true }, extra);
}

/**
 * 结构化失败：`path` 一律是**相对标识**（如 `pages/home/index.wxml` / `snapshots` / `root`），
 * 消息里出现的绝对路径（盘符 / UNC / POSIX 多段路径）统一替换成 `<path>`——
 * 这样结果与日志里永远只有 attempt 相对路径 + errno code，不含盘符、用户主目录、attemptDir 全路径。
 */
function fail(code, reason, target, message) {
  return { ok: false, code, reason, path: target || '.', message: scrubAbsolutePaths(message) };
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * 绝对路径脱敏：盘符路径 / UNC 路径 / POSIX 多段绝对路径统一替换成 `<path>`。
 * 结果和日志里只应出现 attempt 相对路径，绝不允许把用户主目录或本机布局带出去。
 */
const ABSOLUTE_PATH_TOKEN = /[A-Za-z]:[\\/][^\s'"]+|\\\\[^\s'"]+|\/(?:[^\s'"/]+\/)+[^\s'"/]*/g;

function scrubAbsolutePaths(text) {
  const value = text === undefined || text === null ? '' : String(text);
  return value.replace(ABSOLUTE_PATH_TOKEN, '<path>');
}

/** 异常只回 errno code + 脱敏后的短文本（不把绝对路径、文件正文或异常对象带进结果）。 */
function boundedDetail(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  const message = scrubAbsolutePaths(error && typeof error.message === 'string' ? error.message : '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (code) return message === '' || message.startsWith(code) ? (message || code) : code + ' (' + message + ')';
  return message === '' ? 'UNKNOWN' : message;
}

function toPosix(value) {
  return String(value).split(path.sep).join('/');
}

function noopLogger() {}

function safeLog(logger, event) {
  if (typeof logger !== 'function') return;
  try {
    logger(event);
  } catch (error) {
    /* 日志监听器出错不得影响沙箱结果（也不是失败原因）。 */
  }
}

/* ------------------------------------------------------------------ *
 * 候选根解析与路径物理防护
 * ------------------------------------------------------------------ */

/**
 * 解析本次编辑的候选根：`<attemptDir>/candidate`（materialize 提交后的候选目录），
 * 也允许显式传 `root`，但必须**位于 attemptDir 之内**且是规范目录（非链接、realpath 一致）。
 */
function resolveEditRoot(options) {
  const opts = options || {};
  const attemptDir = opts.attemptDir;
  if (typeof attemptDir !== 'string' || attemptDir === '' || !path.isAbsolute(attemptDir)) {
    return fail(HOST_CODES.ROOT_INVALID, 'ROOT_INVALID', 'attemptDir', '必须提供绝对路径的 attempt 目录');
  }
  const attemptResolved = path.resolve(attemptDir);
  let attemptStats;
  try {
    attemptStats = fs.lstatSync(attemptResolved);
  } catch (error) {
    return fail(HOST_CODES.ROOT_INVALID, 'ROOT_INVALID', 'attemptDir', 'attempt 目录不可读：' + boundedDetail(error));
  }
  if (attemptStats.isSymbolicLink()) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, 'attemptDir', 'attempt 目录不得是符号链接');
  }
  if (!attemptStats.isDirectory()) {
    return fail(HOST_CODES.ROOT_INVALID, 'ROOT_INVALID', 'attemptDir', 'attempt 目录必须是目录');
  }
  const attemptCanonical = assertCanonicalDir(attemptResolved);
  if (!attemptCanonical.ok) {
    return fail(HOST_CODES.ROOT_INVALID, 'ROOT_INVALID', 'attemptDir', 'attempt 目录不是规范目录（可能是 junction）：' + attemptCanonical.message);
  }
  const attemptReal = attemptCanonical.realDir;

  const root = opts.root === undefined ? path.join(attemptResolved, CANDIDATE_DIR_NAME) : opts.root;
  if (typeof root !== 'string' || root === '' || !path.isAbsolute(root)) {
    return fail(HOST_CODES.ROOT_INVALID, 'ROOT_INVALID', 'root', '候选根必须是绝对路径');
  }
  const rootResolved = path.resolve(root);
  if (!isInsideOrEqual(attemptResolved, rootResolved)) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, 'root', '候选根必须位于本次 attempt 目录内');
  }
  const audited = auditPath(attemptResolved, attemptReal, rootResolved);
  if (!audited.ok) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, 'root', '候选根路径存在链接或越界：' + audited.message);
  }
  const rootCanonical = assertCanonicalDir(rootResolved);
  if (!rootCanonical.ok) {
    return fail(HOST_CODES.ROOT_INVALID, 'ROOT_INVALID', 'root', '候选根不是规范目录：' + rootCanonical.message);
  }
  return ok({ attemptDir: attemptResolved, attemptReal, root: rootResolved, rootReal: rootCanonical.realDir });
}

/**
 * 检查一个相对路径对应的磁盘目标：父目录逐级 audit（挡 junction/symlink 逃逸），
 * 目标已存在时拒绝链接与目录。返回 `{ ok:true, target, exists, buffer? }` 或结构化拒绝。
 */
function inspectTarget(root, rootReal, relative) {
  const resolved = resolveInside(root, relative, undefined, { maxLength: LIMITS.maxPathChars });
  if (!resolved.ok) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, relative, '路径越出候选目录：' + resolved.message);
  }
  const target = resolved.target;
  const parent = path.dirname(target);
  if (!isInsideOrEqual(root, parent)) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, relative, '目标父目录越出候选目录');
  }
  const parentAudited = auditPath(root, rootReal, parent);
  if (!parentAudited.ok) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, relative, '目标父目录存在符号链接/junction 或越界：' + parentAudited.message);
  }
  if (!fs.existsSync(target)) return ok({ target, exists: false });
  let stats;
  try {
    stats = fs.lstatSync(target);
  } catch (error) {
    return fail(HOST_CODES.IO_FAILED, 'IO_FAILED', relative, '无法读取目标：' + boundedDetail(error));
  }
  if (stats.isSymbolicLink() || isLinkLike(target)) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, relative, '目标不得是符号链接或 junction');
  }
  if (stats.isDirectory()) {
    return fail(ISSUE.PATH_OUT_OF_SCOPE, REASONS.TARGET_IS_DIRECTORY, relative, '目标必须是文件，不能是目录');
  }
  let real;
  try {
    real = realpathOf(target);
  } catch (error) {
    return fail(HOST_CODES.IO_FAILED, 'IO_FAILED', relative, '无法解析目标真实路径：' + boundedDetail(error));
  }
  if (!samePath(real, target) || !isInsideOrEqual(rootReal, real)) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, relative, '目标真实路径不在候选目录内');
  }
  let buffer;
  try {
    buffer = fs.readFileSync(target);
  } catch (error) {
    return fail(HOST_CODES.IO_FAILED, 'IO_FAILED', relative, '无法读取目标正文：' + boundedDetail(error));
  }
  return ok({ target, exists: true, buffer });
}

/** 同目录临时文件 + rename 的原子写（`wx` 独占创建，失败不留半截文件）。 */
function atomicWriteFile(target, buffer) {
  const dir = path.dirname(target);
  const temp = path.join(dir, '.' + path.basename(target) + '.' + randomSuffix() + '.tmp');
  try {
    fs.writeFileSync(temp, buffer, { flag: 'wx' });
    fs.renameSync(temp, target);
    return ok();
  } catch (error) {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch (ignored) {
      /* 清理失败不掩盖原始错误 */
    }
    return fail(HOST_CODES.IO_FAILED, 'IO_FAILED', path.basename(target), '原子写入失败：' + boundedDetail(error));
  }
}

function removeFileSafely(target) {
  let stats;
  try {
    stats = fs.lstatSync(target);
  } catch (error) {
    return fail(HOST_CODES.IO_FAILED, 'IO_FAILED', path.basename(target), '无法读取待删文件：' + boundedDetail(error));
  }
  if (stats.isSymbolicLink() || isLinkLike(target) || !stats.isFile()) {
    return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, path.basename(target), '待删目标不是普通文件');
  }
  try {
    fs.unlinkSync(target);
    return ok();
  } catch (error) {
    return fail(HOST_CODES.IO_FAILED, 'IO_FAILED', path.basename(target), '删除失败：' + boundedDetail(error));
  }
}

/** 列出一棵树的全部文件与目录（相对 POSIX）。遇到链接直接失败（快照不接受链接）。 */
function listTree(root) {
  const files = [];
  const dirs = [];
  const walk = (relative) => {
    const dir = relative === '.' ? root : path.join(root, relative);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return fail(HOST_CODES.IO_FAILED, 'IO_FAILED', relative, '无法读取目录：' + boundedDetail(error));
    }
    for (const entry of entries) {
      const child = relative === '.' ? entry.name : relative + '/' + entry.name;
      const full = path.join(root, child);
      let stats;
      try {
        stats = fs.lstatSync(full);
      } catch (error) {
        return fail(HOST_CODES.IO_FAILED, 'IO_FAILED', child, '无法读取条目：' + boundedDetail(error));
      }
      if (stats.isSymbolicLink() || isLinkLike(full)) {
        return fail(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, child, '候选树内不得存在符号链接/junction');
      }
      if (stats.isDirectory()) {
        dirs.push(child);
        const nested = walk(child);
        if (!nested.ok) return nested;
      } else if (stats.isFile()) {
        files.push(child);
      }
    }
    return ok();
  };
  const walked = walk('.');
  if (!walked.ok) return walked;
  files.sort();
  dirs.sort();
  return ok({ files, dirs });
}

/* ------------------------------------------------------------------ *
 * 快照 / 回滚
 * ------------------------------------------------------------------ */

function nextSnapshotId() {
  return 'snap-' + Date.now().toString(36) + '-' + randomSuffix();
}

/** 记录「写入前还不存在」的祖先目录（相对 POSIX，由深到浅），回滚时按需清理空目录。 */
function collectMissingDirs(root, relative, into) {
  const segments = relative.split('/');
  segments.pop(); // 去掉文件名
  let current = '';
  for (const segment of segments) {
    current = current === '' ? segment : current + '/' + segment;
    const full = path.join(root, current);
    if (!fs.existsSync(full)) into.add(current);
  }
}

/**
 * 写前快照。默认只快照 `paths`（本次会触碰的文件），`scope:'full'` 时快照整棵候选树。
 *
 * 布局（绝对目录不进结果/日志；对外只用 `<id>` 或 `.code-edit-snapshots/<id>` 相对标识）：
 * ```
 * <attemptDir>/.code-edit-snapshots/<snapshotId>/
 *   snapshot.json            清单（schemaVersion/id/scope/rootRelative/files/createdDirs）
 *   blobs/<sha256>.bin       正文（内容寻址，天然去重；回滚时复算摘要）
 * ```
 */
function createSnapshot(options) {
  const opts = options || {};
  const createdAt = typeof opts.createdAt === 'string' ? opts.createdAt : new Date().toISOString();
  try {
    const resolvedRoot = resolveEditRoot(opts);
    if (!resolvedRoot.ok) return resolvedRoot;
    const { attemptDir, attemptReal, root, rootReal } = resolvedRoot;

    const scope = opts.scope === 'full' ? 'full' : 'paths';
    let paths;
    let allDirs;
    if (scope === 'full') {
      const listed = listTree(root);
      if (!listed.ok) return listed;
      paths = listed.files;
      allDirs = listed.dirs;
    } else {
      if (!Array.isArray(opts.paths) || opts.paths.length === 0) {
        return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'paths', '必须提供需要快照的相对路径列表');
      }
      if (opts.paths.length > MAX_SNAPSHOT_PATHS) {
        return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'paths', '单次快照路径数超过上限 ' + MAX_SNAPSHOT_PATHS);
      }
      paths = [...new Set(opts.paths.map(String))].sort();
    }

    const snapshotsDir = path.join(attemptDir, SNAPSHOT_DIR_NAME);
    const snapshotsEnsured = ensureDirectory(attemptDir, attemptReal, snapshotsDir);
    if (!snapshotsEnsured.ok) {
      return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'snapshots', '无法创建快照目录：' + snapshotsEnsured.message);
    }
    const snapshotsCanonical = assertCanonicalDir(snapshotsDir);
    if (!snapshotsCanonical.ok) {
      return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'snapshots', '快照目录不是规范目录：' + snapshotsCanonical.message);
    }

    let snapshotId = nextSnapshotId();
    let snapshotDir = path.join(snapshotsDir, snapshotId);
    let created = false;
    for (let attemptIndex = 0; attemptIndex < 4 && !created; attemptIndex += 1) {
      try {
        fs.mkdirSync(snapshotDir, { recursive: false, mode: 0o700 });
        created = true;
      } catch (error) {
        if (error.code !== 'EEXIST') {
          return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'snapshots', '无法创建快照目录：' + boundedDetail(error));
        }
        snapshotId = nextSnapshotId();
        snapshotDir = path.join(snapshotsDir, snapshotId);
      }
    }
    if (!created) return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'snapshots', '快照目录分配冲突过多');

    const snapshotCanonical = assertCanonicalDir(snapshotDir);
    if (!snapshotCanonical.ok) {
      return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'snapshots', '快照目录不是规范目录：' + snapshotCanonical.message);
    }
    const blobsDir = path.join(snapshotDir, BLOB_DIR_NAME);
    const blobsEnsured = ensureDirectory(snapshotDir, snapshotCanonical.realDir, blobsDir);
    if (!blobsEnsured.ok) {
      return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'snapshots', '无法创建快照正文目录：' + blobsEnsured.message);
    }

    const files = [];
    const createdDirs = new Set();
    for (const relative of paths) {
      const inspected = inspectTarget(root, rootReal, relative);
      if (!inspected.ok) {
        return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', relative, '待快照路径不可用：' + inspected.message);
      }
      if (!inspected.exists) {
        files.push({ path: relative, exists: false, bytes: 0, sha256: null });
        collectMissingDirs(root, relative, createdDirs);
        continue;
      }
      const digest = sha256(inspected.buffer);
      const blobPath = path.join(blobsDir, digest + '.bin');
      if (!fs.existsSync(blobPath)) {
        const writtenBlob = atomicWriteFile(blobPath, inspected.buffer);
        if (!writtenBlob.ok) {
          return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', relative, '快照正文写入失败：' + writtenBlob.message);
        }
      }
      files.push({ path: relative, exists: true, bytes: inspected.buffer.length, sha256: digest });
    }

    let rootRelative = toPosix(path.relative(attemptDir, root));
    if (rootRelative === '') rootRelative = '.';
    const manifest = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      id: snapshotId,
      createdAt,
      scope,
      rootRelative,
      files,
      createdDirs: [...createdDirs].sort(),
    };
    if (scope === 'full') manifest.dirs = allDirs;

    const manifestWrite = writeJsonAtomic(path.join(snapshotDir, MANIFEST_FILE), manifest);
    if (!manifestWrite.ok) {
      return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', 'snapshots', '快照清单写入失败：' + manifestWrite.message);
    }

    return ok({
      snapshot: {
        id: snapshotId,
        // 对外只给**相对标识**（相对 attemptDir 的 POSIX 路径）；绝对目录是本模块内部实现细节，
        // 由 rollback({ attemptDir, snapshotId }) / { attemptDir, snapshot } 自己重新解析。
        snapshotDir: SNAPSHOT_DIR_NAME + '/' + snapshotId,
        createdAt,
        scope,
        rootRelative,
        files,
        createdDirs: manifest.createdDirs,
        dirs: manifest.dirs,
        manifest,
      },
      manifest,
    });
  } catch (error) {
    return fail(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', '.', '快照异常：' + boundedDetail(error));
  }
}

/** 读取一个已存在的快照（id 只接受本模块生成的形状，目录必须是规范目录）。
 *  返回值里的绝对 `snapshotDir` **只在模块内部**使用，不得回流到 applyProposal 的结果或日志。 */
function loadSnapshot(attemptDirInput, snapshotId) {
  try {
    if (typeof attemptDirInput !== 'string' || attemptDirInput === '' || !path.isAbsolute(attemptDirInput)) {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'attemptDir', '必须提供绝对路径的 attempt 目录');
    }
    const attemptDir = path.resolve(attemptDirInput);
    const attemptCanonical = assertCanonicalDir(attemptDir);
    if (!attemptCanonical.ok) {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'attemptDir', 'attempt 目录不可用：' + attemptCanonical.message);
    }
    if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotId', '快照 id 非法');
    }
    const snapshotDir = path.join(attemptDir, SNAPSHOT_DIR_NAME, snapshotId);
    if (!fs.existsSync(snapshotDir)) {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotId', '快照不存在');
    }
    const canonical = assertCanonicalDir(snapshotDir);
    if (!canonical.ok) {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotId', '快照目录不是规范目录：' + canonical.message);
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, MANIFEST_FILE), 'utf8'));
    } catch (error) {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotId', '快照清单不可读：' + boundedDetail(error));
    }
    if (!manifest || manifest.schemaVersion !== SNAPSHOT_SCHEMA_VERSION || manifest.id !== snapshotId || !Array.isArray(manifest.files)) {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotId', '快照清单与 id 不匹配');
    }
    if (typeof manifest.rootRelative !== 'string' || manifest.rootRelative === '') {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotId', '快照清单缺少候选根');
    }
    if (manifest.rootRelative !== '.') {
      const safeRoot = assertSafeRelativePath(manifest.rootRelative, undefined, { maxLength: LIMITS.maxPathChars });
      if (!safeRoot.ok) return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotId', '快照候选根路径非法');
    }
    return ok({ attemptDir, snapshotDir, manifest });
  } catch (error) {
    return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', '.', '读取快照异常：' + boundedDetail(error));
  }
}

/**
 * 回滚到某个快照：`{ attemptDir, snapshotId }`，或传 `{ attemptDir, snapshot }`（只读其中的相对标识
 * `id` / `snapshotDir`）。绝对快照目录只在**本模块内部**解析，返回值与入参都不携带绝对路径。
 *
 * 恢复是**字节级**的：正文从 blob 读回、复算 sha256、原子写、再读回复算一次；
 * 快照里记录为「原本不存在」的文件会被删除，写入时新建的空目录会被清理；
 * `scope:'full'` 时还会删除快照之后新增的文件与目录。
 */
function rollback(options) {
  const opts = options || {};
  try {
    const fromSnapshot = opts.snapshot && typeof opts.snapshot === 'object' ? opts.snapshot : null;
    if (fromSnapshot && typeof fromSnapshot.snapshotDir === 'string') {
      const expected = SNAPSHOT_DIR_NAME + '/' + String(fromSnapshot.id);
      if (fromSnapshot.snapshotDir !== expected) {
        return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotDir', '快照相对标识与 id 不一致');
      }
    }
    const snapshotId = opts.snapshotId !== undefined ? opts.snapshotId : (fromSnapshot ? fromSnapshot.id : undefined);
    const loaded = loadSnapshot(opts.attemptDir, snapshotId);
    if (!loaded.ok) return loaded;
    const { attemptDir, snapshotDir, manifest } = loaded;

    const root = manifest.rootRelative === '.' ? attemptDir : path.join(attemptDir, manifest.rootRelative);
    const resolvedRoot = resolveEditRoot({ attemptDir, root });
    if (!resolvedRoot.ok) {
      return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', manifest.rootRelative, '回滚目标根不可用：' + resolvedRoot.message);
    }
    const { root: rootPath, rootReal } = resolvedRoot;

    const restored = [];
    const removed = [];
    const prunedDirs = [];

    for (const entry of manifest.files) {
      if (!entry || typeof entry.path !== 'string' || typeof entry.exists !== 'boolean') {
        return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', 'snapshotId', '快照清单条目非法');
      }
      const resolved = resolveInside(rootPath, entry.path, undefined, { maxLength: LIMITS.maxPathChars });
      if (!resolved.ok) {
        return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '快照记录路径非法');
      }
      const target = resolved.target;
      if (entry.exists) {
        if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '快照条目缺少正文摘要');
        }
        const blobPath = path.join(snapshotDir, BLOB_DIR_NAME, entry.sha256 + '.bin');
        let buffer;
        try {
          buffer = fs.readFileSync(blobPath);
        } catch (error) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '快照正文缺失：' + boundedDetail(error));
        }
        if (sha256(buffer) !== entry.sha256 || buffer.length !== entry.bytes) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '快照正文摘要与清单不一致');
        }
        const parentEnsured = ensureDirectory(rootPath, rootReal, path.dirname(target));
        if (!parentEnsured.ok) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '无法恢复父目录：' + parentEnsured.message);
        }
        const written = atomicWriteFile(target, buffer);
        if (!written.ok) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '回滚写入失败：' + written.message);
        }
        let actual;
        try {
          actual = fs.readFileSync(target);
        } catch (error) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '回滚后无法读回：' + boundedDetail(error));
        }
        if (sha256(actual) !== entry.sha256) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '回滚后字节与快照不一致');
        }
        restored.push(entry.path);
        continue;
      }
      if (fs.existsSync(target)) {
        const removal = removeFileSafely(target);
        if (!removal.ok) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', entry.path, '无法删除快照时并不存在的文件：' + removal.message);
        }
        removed.push(entry.path);
      }
    }

    if (Array.isArray(manifest.createdDirs) && manifest.createdDirs.length > 0) {
      const deepestFirst = [...manifest.createdDirs].sort((a, b) => b.split('/').length - a.split('/').length);
      for (const dir of deepestFirst) {
        const resolved = resolveInside(rootPath, String(dir), undefined, { maxLength: LIMITS.maxPathChars });
        if (!resolved.ok) continue;
        try {
          if (fs.existsSync(resolved.target) && fs.readdirSync(resolved.target).length === 0) {
            fs.rmdirSync(resolved.target);
            prunedDirs.push(String(dir));
          }
        } catch (error) {
          /* 目录非空或已被删除：保留即可，不影响字节级恢复 */
        }
      }
    }

    if (manifest.scope === 'full' && Array.isArray(manifest.dirs)) {
      const listed = listTree(rootPath);
      if (!listed.ok) return listed;
      const knownFiles = new Set(manifest.files.map((entry) => entry.path));
      for (const file of listed.files) {
        if (knownFiles.has(file)) continue;
        const resolved = resolveInside(rootPath, file, undefined, { maxLength: LIMITS.maxPathChars });
        if (!resolved.ok) continue;
        const removal = removeFileSafely(resolved.target);
        if (!removal.ok) {
          return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', file, '无法删除快照之后新增的文件：' + removal.message);
        }
        removed.push(file);
      }
      const knownDirs = new Set(manifest.dirs);
      const currentDirs = [...listed.dirs].sort((a, b) => b.split('/').length - a.split('/').length);
      for (const dir of currentDirs) {
        if (knownDirs.has(dir)) continue;
        const resolved = resolveInside(rootPath, dir, undefined, { maxLength: LIMITS.maxPathChars });
        if (!resolved.ok) continue;
        try {
          if (fs.readdirSync(resolved.target).length === 0) {
            fs.rmdirSync(resolved.target);
            prunedDirs.push(dir);
          }
        } catch (error) {
          /* 目录非空：保留 */
        }
      }
    }

    return ok({ restored, removed, prunedDirs, snapshotId: manifest.id, scope: manifest.scope, rootRelative: manifest.rootRelative });
  } catch (error) {
    return fail(HOST_CODES.ROLLBACK_FAILED, 'ROLLBACK_FAILED', '.', '回滚异常：' + boundedDetail(error));
  }
}

/* ------------------------------------------------------------------ *
 * 应用提案
 * ------------------------------------------------------------------ */

function failure(rejected, logger) {
  for (const entry of rejected.slice(0, 5)) {
    safeLog(logger, { event: 'reject', code: entry.code, reason: entry.reason, path: entry.path || '.', opIndex: entry.opIndex });
  }
  return {
    ok: false,
    applied: false,
    code: rejected.length > 0 ? rejected[0].code : HOST_CODES.IO_FAILED,
    rejected,
    files: [],
    snapshot: null,
  };
}

/**
 * 把一份**已校验**的 code-edit.v1 提案应用到候选 attempt。
 *
 * @param {object} options
 * @param {object} options.proposal              code-edit.v1 提案（服务端产物）
 * @param {string} options.attemptDir            本次 attempt 目录（绝对路径）
 * @param {string} [options.root]                候选根（默认 `<attemptDir>/candidate`，必须位于 attemptDir 内）
 * @param {string} [options.userDataDir]         URL 白名单默认位置 `<userDataDir>/frontend-code-edit/request-domains.json`
 * @param {string} [options.allowlistFile]       URL 白名单文件（绝对路径）
 * @param {string[]} [options.urlAllowlist]      直接给域名白名单（测试/宿主注入）
 * @param {(event:object)=>void} [options.logger] 只接收 path/bytes/code 等元数据
 * @param {string} [options.createdAt]           仅测试注入
 * @returns {object} `{ ok, applied, rejected[], files[], snapshot, stats }`
 */
function applyProposal(options) {
  const opts = options || {};
  const logger = typeof opts.logger === 'function' ? opts.logger : noopLogger;
  try {
    const resolvedRoot = resolveEditRoot(opts);
    if (!resolvedRoot.ok) return failure([rejection(resolvedRoot.code, resolvedRoot.reason, resolvedRoot.message, { path: resolvedRoot.path })], logger);
    const { attemptDir, root, rootReal } = resolvedRoot;
    const createdAt = typeof opts.createdAt === 'string' ? opts.createdAt : new Date().toISOString();

    const allowlist = policy.loadUrlAllowlist({
      allowlist: opts.urlAllowlist,
      allowlistFile: opts.allowlistFile,
      userDataDir: opts.userDataDir,
    });
    safeLog(logger, { event: 'allowlist', configured: allowlist.configured, hosts: allowlist.hosts.length, source: allowlist.source });

    // 第一步：提案整体校验（纯内存）。任何一条不过 → 整轮不落盘。
    // 2026-12-14：不再按「组件目录是否存在」拒绝新建组件（用户要求按参考图重建界面），
    // 路径白名单与载荷校验照旧。
    const validated = policy.validateProposal(opts.proposal, { allowlist });
    if (!validated.ok) return failure(validated.rejected, logger);

    // 第二步：在虚拟视图里跑完整轮（读盘但不写盘），再次校验补丁应用结果。
    const proposal = opts.proposal;
    const virtual = new Map();
    const steps = [];
    const rejected = [];

    const readVirtual = (relative) => {
      if (virtual.has(relative)) return virtual.get(relative);
      const inspected = inspectTarget(root, rootReal, relative);
      if (!inspected.ok) {
        return { ok: false, rejection: rejection(inspected.code, inspected.reason, inspected.message, { path: relative }) };
      }
      const state = inspected.exists
        ? { ok: true, exists: true, text: inspected.buffer.toString('utf8'), bytes: inspected.buffer.length }
        : { ok: true, exists: false, text: null, bytes: 0 };
      virtual.set(relative, state);
      return state;
    };

    for (let index = 0; index < proposal.operations.length; index += 1) {
      const operation = proposal.operations[index];
      const relative = operation.path;
      const state = readVirtual(relative);
      if (!state.ok) {
        rejected.push(state.rejection);
        continue;
      }

      if (operation.op === 'delete') {
        if (!state.exists) {
          rejected.push(
            rejection(ISSUE.PATH_OUT_OF_SCOPE, REASONS.DELETE_TARGET_MISSING, 'delete 目标不存在：' + relative, {
              opIndex: index,
              op: operation.op,
              path: relative,
            }),
          );
          continue;
        }
        virtual.set(relative, { ok: true, exists: false, text: null, bytes: 0 });
        steps.push({ relative, op: operation.op, existedBefore: true });
        continue;
      }

      let nextText;
      if (operation.op === 'write') {
        nextText = operation.content;
      } else {
        if (!state.exists) {
          rejected.push(
            rejection(ISSUE.DIFF_MALFORMED, REASONS.DIFF_TARGET_MISSING, 'patch 目标文件不存在（不得凭空创建）：' + relative, {
              opIndex: index,
              op: operation.op,
              path: relative,
            }),
          );
          continue;
        }
        const applied = policy.applyUnifiedDiff(state.text, operation.unifiedDiff);
        if (!applied.ok) {
          rejected.push(
            rejection(applied.code, applied.reason, applied.message, {
              opIndex: index,
              op: operation.op,
              path: relative,
            }),
          );
          continue;
        }
        nextText = applied.content;
      }

      const nextBytes = Buffer.byteLength(nextText, 'utf8');
      if (nextBytes > LIMITS.maxContentBytesPerFile) {
        rejected.push(
          rejection(ISSUE.CONTENT_TOO_LARGE, REASONS.FILE_TOO_LARGE, '应用后单文件 ' + nextBytes + ' 字节，超过上限 ' + LIMITS.maxContentBytesPerFile, {
            opIndex: index,
            op: operation.op,
            path: relative,
          }),
        );
        continue;
      }
      // 结果正文复扫：patch 的正文是拼出来的，必须按落盘后的完整内容再扫一次。
      const scan = policy.scanContent(nextText, { allowlist });
      if (scan) {
        rejected.push(rejection(scan.code, scan.reason, scan.message, { opIndex: index, op: operation.op, path: relative }));
        continue;
      }

      virtual.set(relative, { ok: true, exists: true, text: nextText, bytes: nextBytes });
      steps.push({ relative, op: operation.op, text: nextText, existedBefore: state.exists });
    }

    if (rejected.length > 0) return failure(rejected, logger);
    if (steps.length === 0) {
      return failure([rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, '提案没有产生任何可执行操作')], logger);
    }

    // 第三步：写前快照（只快照本次会触碰的路径）。
    const snapshotResult = createSnapshot({
      attemptDir,
      root,
      paths: steps.map((step) => step.relative),
      scope: 'paths',
      createdAt,
    });
    if (!snapshotResult.ok) {
      return failure([rejection(HOST_CODES.SNAPSHOT_FAILED, 'SNAPSHOT_FAILED', '写前快照失败：' + snapshotResult.message, { path: snapshotResult.path })], logger);
    }
    const snapshot = snapshotResult.snapshot;
    safeLog(logger, { event: 'snapshot', id: snapshot.id, files: snapshot.files.length, scope: snapshot.scope });

    // 第四步：落盘（原子写 + 写后摘要复算）。中途任何失败 → 用刚建的快照整体回滚。
    const files = [];
    const commitRejected = [];
    for (const step of steps) {
      const rootCheck = assertCanonicalDir(root);
      if (!rootCheck.ok) {
        commitRejected.push(rejection(HOST_CODES.IO_FAILED, 'IO_FAILED', '候选根在写入过程中不再是规范目录：' + rootCheck.message, { path: step.relative }));
        break;
      }
      const resolved = resolveInside(root, step.relative, undefined, { maxLength: LIMITS.maxPathChars });
      if (!resolved.ok) {
        commitRejected.push(rejection(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, '落盘前路径复核失败', { path: step.relative }));
        break;
      }
      const target = resolved.target;

      if (step.op === 'delete') {
        const removal = removeFileSafely(target);
        if (!removal.ok) {
          commitRejected.push(rejection(removal.code, removal.reason, removal.message, { path: step.relative }));
          break;
        }
        files.push({ path: step.relative, op: step.op, action: 'deleted', bytes: 0, sha256: null, existedBefore: true });
        safeLog(logger, { event: 'delete', path: step.relative });
        continue;
      }

      const parentEnsured = ensureDirectory(root, rootCheck.realDir, path.dirname(target));
      if (!parentEnsured.ok) {
        commitRejected.push(rejection(HOST_CODES.IO_FAILED, 'IO_FAILED', '父目录创建/校验失败：' + parentEnsured.message, { path: step.relative }));
        break;
      }
      // TOCTOU 兜底：写入前一瞬再确认目标没被换成符号链接/junction。
      let replacedWithLink = false;
      try {
        if (fs.existsSync(target)) replacedWithLink = fs.lstatSync(target).isSymbolicLink() || isLinkLike(target);
      } catch (error) {
        commitRejected.push(rejection(HOST_CODES.IO_FAILED, 'IO_FAILED', '写入前无法复核目标：' + boundedDetail(error), { path: step.relative }));
        break;
      }
      if (replacedWithLink) {
        commitRejected.push(rejection(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, '写入前发现目标被换成符号链接/junction', { path: step.relative }));
        break;
      }
      const buffer = Buffer.from(step.text, 'utf8');
      const written = atomicWriteFile(target, buffer);
      if (!written.ok) {
        commitRejected.push(rejection(written.code, written.reason, written.message, { path: step.relative }));
        break;
      }
      let actual;
      try {
        actual = fs.readFileSync(target);
      } catch (error) {
        commitRejected.push(rejection(HOST_CODES.IO_FAILED, 'IO_FAILED', '写入后无法读回：' + boundedDetail(error), { path: step.relative }));
        break;
      }
      const digest = sha256(actual);
      if (digest !== sha256(buffer)) {
        commitRejected.push(rejection(HOST_CODES.IO_FAILED, 'IO_FAILED', '写入后摘要与预期不一致', { path: step.relative }));
        break;
      }
      files.push({
        path: step.relative,
        op: step.op,
        action: 'written',
        bytes: buffer.length,
        sha256: digest,
        existedBefore: step.existedBefore,
      });
      safeLog(logger, { event: 'write', path: step.relative, bytes: buffer.length });
    }

    if (commitRejected.length > 0) {
      const rolledBack = rollback({ attemptDir, snapshot });
      safeLog(logger, { event: 'rollback', ok: rolledBack.ok, restored: rolledBack.ok ? rolledBack.restored.length : 0 });
      return {
        ok: false,
        applied: false,
        code: commitRejected[0].code,
        rejected: commitRejected,
        files: [],
        snapshot: { id: snapshot.id, snapshotDir: snapshot.snapshotDir, createdAt: snapshot.createdAt, scope: snapshot.scope },
        rollback: rolledBack.ok
          ? { ok: true, restored: rolledBack.restored, removed: rolledBack.removed, prunedDirs: rolledBack.prunedDirs }
          : { ok: false, code: rolledBack.code, message: rolledBack.message },
      };
    }

    const writtenCount = files.filter((file) => file.action === 'written').length;
    const deletedCount = files.filter((file) => file.action === 'deleted').length;
    return ok({
      applied: true,
      rejected: [],
      files,
      snapshot: {
        id: snapshot.id,
        snapshotDir: snapshot.snapshotDir,
        createdAt: snapshot.createdAt,
        scope: snapshot.scope,
        files: snapshot.files,
        createdDirs: snapshot.createdDirs,
      },
      stats: {
        operations: proposal.operations.length,
        written: writtenCount,
        deleted: deletedCount,
        bytes: files.reduce((total, file) => total + file.bytes, 0),
      },
      summary: typeof proposal.summary === 'string' ? proposal.summary : '',
      requestId: proposal.requestId,
    });
  } catch (error) {
    return failure([rejection(HOST_CODES.IO_FAILED, 'IO_FAILED', '沙箱执行异常：' + boundedDetail(error))], logger);
  }
}

module.exports = {
  CANDIDATE_DIR_NAME,
  SNAPSHOT_DIR_NAME,
  SNAPSHOT_SCHEMA_VERSION,
  SNAPSHOT_ID_PATTERN,
  MANIFEST_FILE,
  BLOB_DIR_NAME,
  // 契约/策略再导出，调用方只需要一个入口。
  CONTRACT_VERSION: contract.CONTRACT_VERSION,
  PROPOSAL_SCHEMA_VERSION: contract.PROPOSAL_SCHEMA_VERSION,
  LIMITS,
  ISSUE,
  HOST_CODES,
  REASONS,
  DIFF_LIMITS: policy.DIFF_LIMITS,
  applyProposal,
  createSnapshot,
  loadSnapshot,
  rollback,
  resolveEditRoot,
  inspectTarget,
  listTree,
};
