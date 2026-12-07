'use strict';

/**
 * T7：从 Base 真源直接物化候选（脱离 DSL 依赖）。
 *
 * 产品方向变了：AI 不再先产出受控 JSON DSL，而是**以 Base 骨架为起点**，
 * 看参考图直接改代码。所以链路需要一个「不需要已有 attempt」的起点：
 * 把真源 `templates/base/ordering-base/1.0.0/src` 整棵复制成
 * `<userData>/projects/<projectId>/frontend-runs/<runId>/attempts/attempt-<n>/candidate/`，
 * 并按既有 workspace 约定写 attempt.json / run.json（**不新造 schema**，
 * 只用 workspace.cjs 已有的 beginAttempt / writeJsonAtomic / recordAttempt）。
 *
 * 边界：
 * - 候选只写应用私有目录，绝不写 `templates/**`、`miniprogram/**`（真源只读）；
 * - base 真源缺失、含 symlink/junction、超出体积上限 → fail-closed，
 *   并把刚建的 attempt 目录整个清掉（不留半成品，避免 attempt 号被幽灵占掉）；
 * - 本模块不做任何「模型/网络/验证」动作，只负责落一个可编译起点。
 */

const fs = require('node:fs');
const path = require('node:path');

const workspace = require('./workspace.cjs');
const { ATTEMPT_SCHEMA_VERSION } = require('./materialize.cjs');
const { treeSha256 } = require('../../scripts/composer/digest.cjs');

const CODES = Object.freeze({
  WORKSPACE_INVALID: 'FRONTEND_WORKSPACE_INVALID',
  BASE_SOURCE_MISSING: 'FRONTEND_BASE_SOURCE_MISSING',
  BASE_SOURCE_INVALID: 'FRONTEND_BASE_SOURCE_INVALID',
  BASE_COPY_FAILED: 'FRONTEND_BASE_COPY_FAILED',
  METADATA_FAILED: 'FRONTEND_BASE_METADATA_FAILED',
  ATTEMPT_FAILED: 'FRONTEND_ATTEMPT_FAILED',
  INPUT_INVALID: 'FRONTEND_PAYLOAD_INVALID',
});

/** 真源相对路径（相对仓库根）。只认这一份，不从 `miniprogram/` 镜像取。 */
const BASE_SRC_RELATIVE = 'templates/base/ordering-base/1.0.0/src';
const BASE_VERSION = '1.0.0';
/** base 骨架的边界（比候选整树还松一点，只防"复制一整个 node_modules"这类事故）。 */
const MAX_BASE_FILES = 2000;
const MAX_BASE_BYTES = 32 * 1024 * 1024;
const PAGE_DIR = 'pages';

function ok(extra) {
  return Object.assign({ ok: true }, extra || {});
}

function fail(code, target, message, details) {
  return {
    ok: false,
    code,
    path: target || null,
    message: typeof message === 'string' && message !== '' ? message : String(code),
    details: details || null,
  };
}

function boundedDetail(error) {
  const text = error && (error.code || error.message) ? String(error.code || error.message) : 'UNKNOWN';
  return text.length > 160 ? text.slice(0, 160) : text;
}

function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

/**
 * 解析 base 真源目录：默认真源，允许显式覆盖（测试/诊断用）。
 * 只要不是目录、或没有 app.json，就当"不是可编译骨架"（fail-closed，不猜）。
 */
function resolveBaseSrcDir(baseSrcDir) {
  if (baseSrcDir !== undefined && baseSrcDir !== null && baseSrcDir !== '') {
    if (typeof baseSrcDir !== 'string') {
      return fail(CODES.INPUT_INVALID, 'baseSrcDir', 'baseSrcDir 必须是字符串');
    }
    const resolved = path.isAbsolute(baseSrcDir)
      ? path.normalize(baseSrcDir)
      : path.resolve(workspace.REPO_ROOT, baseSrcDir);
    let stats;
    try {
      stats = fs.lstatSync(resolved);
    } catch (error) {
      return fail(CODES.BASE_SOURCE_MISSING, resolved, 'base 真源不存在：' + boundedDetail(error));
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return fail(CODES.BASE_SOURCE_INVALID, resolved, 'base 真源必须是普通目录（不接受链接）');
    }
    return ok({ dir: resolved, relative: toPosix(path.relative(workspace.REPO_ROOT, resolved)) || '.' });
  }
  const defaultDir = path.join(workspace.REPO_ROOT, BASE_SRC_RELATIVE);
  let stats;
  try {
    stats = fs.lstatSync(defaultDir);
  } catch (error) {
    return fail(CODES.BASE_SOURCE_MISSING, BASE_SRC_RELATIVE, 'base 真源不存在：' + boundedDetail(error));
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    return fail(CODES.BASE_SOURCE_INVALID, BASE_SRC_RELATIVE, 'base 真源必须是普通目录（不接受链接）');
  }
  return ok({ dir: defaultDir, relative: BASE_SRC_RELATIVE });
}

/**
 * 遍历 base 真源的**文件清单**（相对 POSIX 路径），不带内容。
 *
 * 这里先走一遍再复制：任何 symlink/junction、非法路径、超限都当场失败，
 * 这样即使后面复制到一半出事，也能保证"我们没往候选里塞过链接"。
 */
function listBaseFiles(baseDir) {
  const files = [];
  const dirs = [];
  let totalBytes = 0;
  const failFrom = (error) => fail(
    CODES.BASE_SOURCE_INVALID,
    baseDir,
    'base 真源不可用：' + String((error && (error.message || error.code)) || 'UNKNOWN').slice(0, 160),
  );
  const walk = (current, relative) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      throw Object.assign(new Error('base 真源不可读：' + boundedDetail(error)), { code: 'READ_FAILED' });
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const nextRelative = relative === '' ? entry.name : relative + '/' + entry.name;
      if (entry.name === '.' || entry.name === '..' || entry.name.includes('\\')) {
        throw Object.assign(new Error('base 真源出现非法文件名'), { code: 'NAME_INVALID' });
      }
      const stats = fs.lstatSync(absolute);
      if (stats.isSymbolicLink()) {
        throw Object.assign(new Error('base 真源含符号链接：' + nextRelative), { code: 'LINK_FOUND' });
      }
      if (stats.isDirectory()) {
        dirs.push(nextRelative);
        walk(absolute, nextRelative);
        continue;
      }
      if (!stats.isFile()) {
        throw Object.assign(new Error('base 真源含非普通文件：' + nextRelative), { code: 'ENTRY_UNSUPPORTED' });
      }
      totalBytes += stats.size;
      if (files.length + 1 > MAX_BASE_FILES) {
        throw Object.assign(new Error('base 真源文件数超过上限 ' + MAX_BASE_FILES), { code: 'TOO_MANY_FILES' });
      }
      if (totalBytes > MAX_BASE_BYTES) {
        throw Object.assign(new Error('base 真源总体积超过上限'), { code: 'TOO_LARGE' });
      }
      files.push({ path: nextRelative, bytes: stats.size });
    }
  };
  try {
    walk(baseDir, '');
  } catch (error) {
    return failFrom(error);
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return ok({ files, dirs, totalBytes });
}

/** 逐文件复制（不 dereference：链接在 listBaseFiles 阶段就已经拒绝）。 */
function copyBaseTree(baseDir, destDir, listing) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const dir of listing.dirs) {
    fs.mkdirSync(path.join(destDir, dir), { recursive: true });
  }
  for (const file of listing.files) {
    const target = path.join(destDir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(baseDir, file.path), target);
  }
}

/**
 * 仅存在于镜像的用户资产（2026-12-07 真实事故）。
 *
 * `pages/home/index.json` 引用了 `/components/poster-carousel/index`，但该组件只在
 * `miniprogram/` 镜像里，真源 `templates/base/ordering-base/1.0.0/src` 没有它
 * （AGENTS.md 记为「仅存在于镜像里的用户资产，同步脚本保留不删」）。
 * 后果：物化出的候选从一开始就是坏的 —— mini:check 报
 * `components/poster-carousel: 缺少 index.js/wxml/wxss/json`，参考图运行永远
 * 走不到微信验证。
 *
 * 这里在 staging 阶段把缺失的组件从镜像补齐。**只补「真源页面已经引用、但真源里没有」
 * 的组件**，不引入任何真源未引用的文件；镜像不可读时如实跳过（不猜、不伪造），
 * 让 mini:check 自己报出来。
 */
function supplementMirrorOnlyComponents(stagingDir, mirrorRoot) {
  const added = [];
  if (typeof mirrorRoot !== 'string' || mirrorRoot === '' || !fs.existsSync(mirrorRoot)) return added;

  // 收集 staging 里所有 usingComponents 引用的组件路径（页面 json + app.json）。
  const referenced = new Set();
  const collect = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else if (entry.name.endsWith('.json')) {
        let parsed;
        try { parsed = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
        const using = parsed && typeof parsed === 'object' ? parsed.usingComponents : null;
        if (!using || typeof using !== 'object') continue;
        for (const target of Object.values(using)) {
          if (typeof target !== 'string' || target === '') continue;
          // 只认工程根相对路径（/components/xxx/index）；页面相对路径由页面自己负责。
          if (!target.startsWith('/')) continue;
          referenced.add(target.slice(1));
        }
      }
    }
  };
  collect(stagingDir);

  for (const relative of referenced) {
    const target = path.join(stagingDir, relative);
    const hasAny = ['.wxml', '.js', '.json', '.wxss'].some((ext) => fs.existsSync(target + ext));
    if (hasAny) continue;
    const mirrorDir = path.dirname(path.join(mirrorRoot, relative));
    if (!fs.existsSync(mirrorDir)) continue;
    let entries;
    try { entries = fs.readdirSync(mirrorDir, { withFileTypes: true }); } catch { continue; }
    const base = path.basename(relative);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.startsWith(base + '.')) continue;
      const from = path.join(mirrorDir, entry.name);
      const to = path.join(path.dirname(target), entry.name);
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
        added.push(path.relative(stagingDir, to).split(path.sep).join('/'));
      } catch {
        /* 单个文件复制失败不阻断：让 mini:check 如实报出来 */
      }
    }
  }
  return added;
}

/**
 * 从候选树实际内容列出文件（POSIX 相对路径，排序稳定）。
 * 用于 attempt.json 的 files 字段 —— 必须反映候选树真实内容，
 * 不能用真源清单（staging 阶段可能补齐了镜像独有组件）。
 */
function listCandidateFiles(candidateDir) {
  const files = [];
  const walk = (current, relative) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      return;
    }
    for (const entry of entries) {
      const nextRelative = relative === '' ? entry.name : relative + '/' + entry.name;
      if (entry.name === '.' || entry.name === '..' || entry.name.includes('\\')) continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute, nextRelative);
        continue;
      }
      if (!entry.isFile()) continue;
      files.push(nextRelative);
    }
  };
  walk(candidateDir, '');
  return files.sort();
}

/** 从候选里读页面 id（`pages/<id>/**`），只作元数据展示用。 */
function readPageIds(candidateDir) {
  const pagesDir = path.join(candidateDir, PAGE_DIR);
  let entries;
  try {
    entries = fs.readdirSync(pagesDir, { withFileTypes: true });
  } catch (error) {
    return [];
  }
  const pages = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(entry.name)) continue;
    pages.push(entry.name);
  }
  return pages.sort();
}

function defaultRunId(now) {
  const stamp = Number(typeof now === 'function' ? now() : Date.now()).toString(36).replace(/[^a-z0-9]/gi, '');
  return 'frun-base-' + stamp;
}

/**
 * 物化一个「Base 起点」候选 attempt。
 *
 * @param {object} options
 * @param {string} options.userDataDir  应用私有根（绝对路径）
 * @param {string} options.projectId    项目 id（只接受既有 PROJECT_ID_PATTERN）
 * @param {string} [options.runId]      运行 id；缺省时按时间戳生成 `frun-base-<base36>`
 * @param {string} [options.baseSrcDir] 覆盖真源目录（默认 templates/base/ordering-base/1.0.0/src）
 * @param {string} [options.baseVersion] 覆盖 base 版本号（默认 1.0.0）
 * @param {() => number} [options.now]  注入时钟（测试用）
 * @returns {{ok:true, attempt:number, attemptDir:string, runId:string, candidateFiles:string[],
 *            candidate:object, files:string[], integrity:string, baseSrcDir:string}
 *         | {ok:false, code:string, message:string, path:string|null}}
 */
function materializeBaseCandidate(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.userDataDir !== 'string' || !path.isAbsolute(opts.userDataDir)) {
    return fail(CODES.INPUT_INVALID, 'userDataDir', 'userDataDir 必须是绝对路径');
  }
  if (typeof opts.projectId !== 'string' || opts.projectId === '') {
    return fail(CODES.INPUT_INVALID, 'projectId', 'projectId 必须是字符串');
  }
  const runId = typeof opts.runId === 'string' && opts.runId !== '' ? opts.runId : defaultRunId(opts.now);
  if (!workspace.RUN_ID_PATTERN.test(runId)) {
    return fail(CODES.INPUT_INVALID, 'runId', 'runId 形态不合法：' + String(runId).slice(0, 60));
  }
  const baseVersion = typeof opts.baseVersion === 'string' && opts.baseVersion !== '' ? opts.baseVersion : BASE_VERSION;

  const baseResolved = resolveBaseSrcDir(opts.baseSrcDir);
  if (!baseResolved.ok) return baseResolved;
  const baseDir = baseResolved.dir;

  const listing = listBaseFiles(baseDir);
  if (!listing.ok) return listing;
  if (listing.files.length === 0) {
    return fail(CODES.BASE_SOURCE_INVALID, baseDir, 'base 真源里没有任何文件');
  }
  const hasAppJson = listing.files.some((file) => file.path === 'app.json');
  if (!hasAppJson) {
    return fail(CODES.BASE_SOURCE_INVALID, baseDir, 'base 真源缺少 app.json（不是可编译骨架）');
  }

  const created = workspace.createWorkspace({ userDataDir: opts.userDataDir, projectId: opts.projectId, runId });
  if (!created.ok) {
    return fail(
      CODES.WORKSPACE_INVALID,
      'workspace',
      '私有工作区不可用：' + String(created.message || created.code || '').slice(0, 120),
    );
  }
  // attempt 号由既有实现分配（现有 attempts 目录最大值 +1），天然不复用、不覆盖。
  const begun = workspace.beginAttempt(created);
  if (!begun.ok) {
    return fail(CODES.ATTEMPT_FAILED, 'attempt', '无法分配 attempt 目录：' + boundedDetail(begun && (begun.code || begun.message)));
  }
  const { attempt, attemptDir, stagingDir, attemptsDir } = begun;
  const candidateDir = path.join(attemptDir, 'candidate');

  /** 失败一律清干净：staging 与整个 attempt 目录都不留。 */
  const cleanup = () => {
    try {
      if (stagingDir && fs.existsSync(stagingDir)) workspace.removeStaging(stagingDir, attemptDir);
    } catch (error) {
      /* 清理失败也要继续删 attempt 目录 */
    }
    try {
      if (fs.existsSync(attemptDir)) workspace.removeAttempt(attemptDir, attemptsDir);
    } catch (error) {
      /* 上面的删除失败时，至少让调用方看到 fail-closed 结论 */
    }
  };

  try {
    // 先全部复制到 staging，再整体 rename 成 candidate：要么完整起点，要么什么都没有。
    copyBaseTree(baseDir, stagingDir, listing);
    // 补齐「真源页面已引用、但真源里没有」的镜像独有组件（见 supplementMirrorOnlyComponents）。
    supplementMirrorOnlyComponents(stagingDir, path.join(workspace.REPO_ROOT, 'miniprogram'));
    const staged = fs.readdirSync(stagingDir);
    if (staged.length === 0) {
      cleanup();
      return fail(CODES.BASE_COPY_FAILED, stagingDir, '复制后候选目录为空');
    }
    fs.renameSync(stagingDir, candidateDir);
  } catch (error) {
    cleanup();
    return fail(CODES.BASE_COPY_FAILED, baseDir, '复制 base 真源失败：' + boundedDetail(error));
  }

  try {
    const integrity = treeSha256(candidateDir);
    // 候选文件清单必须从**候选树实际内容**读，不能用真源 listing：
    // staging 阶段可能补齐了镜像独有组件（见 supplementMirrorOnlyComponents），
    // 用真源清单会让 attempt.json 的 files 漏记那些文件，下游按 files 校验时对不上。
    const candidateFiles = listCandidateFiles(candidateDir);
    const pages = readPageIds(candidateDir);
    const createdAt = new Date(Number(typeof opts.now === 'function' ? opts.now() : Date.now())).toISOString();
    const candidateId = 'base-' + String(integrity).replace(/^sha256:/, '').slice(0, 12);

    // 结构与 materialize.cjs 完全一致，只是没有 DSL 草稿与 overlay：
    // draftDigest / overlay 如实留 null（overlay 由循环每轮 reproject 现建）。
    const attemptMeta = {
      schemaVersion: ATTEMPT_SCHEMA_VERSION,
      projectId: created.projectId,
      runId: created.runId,
      attempt,
      createdAt,
      status: 'committed',
      candidate: {
        id: candidateId,
        version: baseVersion,
        integrity,
        draftDigest: null,
        pages,
        requiresSlots: [],
      },
      overlay: null,
      files: candidateFiles,
      degradations: [],
    };
    const metaWrite = workspace.writeJsonAtomic(path.join(attemptDir, workspace.ATTEMPT_FILE), attemptMeta);
    if (!metaWrite.ok) {
      cleanup();
      return fail(CODES.METADATA_FAILED, 'attempt.json', 'attempt.json 写入失败：' + boundedDetail(metaWrite));
    }
    const recorded = workspace.recordAttempt(created, {
      attempt,
      createdAt,
      candidateId,
      candidateVersion: baseVersion,
      integrity,
    });
    if (!recorded.ok) {
      // run.json 没登记 → 后续 resolveAttempt 会判成「不是本应用创建」，等于留了个幽灵候选。
      cleanup();
      return fail(CODES.METADATA_FAILED, 'run.json', 'run.json 登记失败：' + boundedDetail(recorded));
    }

    return ok({
      attempt,
      attemptDir,
      candidateDir,
      runId: created.runId,
      runDir: created.runDir,
      candidateFiles,
      candidate: attemptMeta.candidate,
      files: candidateFiles,
      integrity,
      baseSrcDir: baseDir,
      baseRelative: baseResolved.relative,
      totalBytes: listing.totalBytes,
      attemptMeta,
    });
  } catch (error) {
    cleanup();
    return fail(CODES.METADATA_FAILED, 'attempt', '候选元数据落盘失败：' + boundedDetail(error));
  }
}

module.exports = {
  CODES,
  BASE_SRC_RELATIVE,
  BASE_VERSION,
  MAX_BASE_FILES,
  MAX_BASE_BYTES,
  resolveBaseSrcDir,
  listBaseFiles,
  readPageIds,
  defaultRunId,
  materializeBaseCandidate,
};
