'use strict';

/**
 * E-ALL core-negative 探针夹具。
 *
 * 硬边界（t2 任务约定）：
 *  - 只 require 产品模块的**公开入口**（createRunCoordinator / createAgentToolsIpc / createDirectWorkspaceRuntime /
 *    versions.initProject），不复制实现、不改产品源码；
 *  - 临时 userData 一律建在 os.tmpdir()，用完即删，仓库里除证据目录外零写入；
 *  - 所有"在途"时刻都用**可控 Promise**（deferred）制造，不用 sleep/定时器，保证竞态确定可复现。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..', '..');
const AGENT_WORKSPACE_DIR = path.join(REPO, 'desktop', 'agent-workspace');
const ACTIVE_ROOTS = new Set();

function loadModule(name) {
  // eslint-disable-next-line global-require
  return require(path.join(AGENT_WORKSPACE_DIR, name + '.cjs'));
}

function loadCoordinator() {
  return require(path.join(AGENT_WORKSPACE_DIR, 'run-coordinator.cjs'));
}

function loadIpcFacade() {
  return require(path.join(REPO, 'desktop', 'agent-tools-ipc.cjs'));
}

/** 一个受控的可挂起/放行 Promise（禁止 sleep 的关键工具）。 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tempRoot(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e-all-' + (prefix || 'probe') + '-'));
  ACTIVE_ROOTS.add(dir);
  return dir;
}

/** 当前仍存在（未清理）的临时根：run.cjs 用它做"仓库零写入 + 临时目录自清"守卫。 */
function activeTempRoots() {
  return Array.from(ACTIVE_ROOTS).filter((dir) => fs.existsSync(dir));
}

function removeTree(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    /* 清理失败不掩盖断言结果 */
  }
  ACTIVE_ROOTS.delete(dir);
}

/**
 * 一次性临时工作区：initProject 会从 Base 真源派生 v1（与 startRun 的当前版本同源）。
 * 返回的 dispose 会删掉整个临时根。
 */
function createWorkspace(options) {
  const opts = options || {};
  const projectId = opts.projectId || 'proj-e-all';
  const userDataDir = tempRoot(opts.prefix || 'ws');
  const versionsMod = loadModule('versions');
  const init = versionsMod.initProject({ userDataDir, projectId });
  if (!init.ok) {
    removeTree(userDataDir);
    throw new Error('initProject 失败：' + JSON.stringify(init));
  }
  return {
    projectId,
    userDataDir,
    dispose: () => removeTree(userDataDir),
  };
}

function workspaceDirOf(userDataDir, projectId) {
  return path.join(userDataDir, 'projects', projectId, 'agent-workspace');
}

function runDirOf(userDataDir, projectId, runId) {
  return path.join(workspaceDirOf(userDataDir, projectId), 'runs', runId);
}

function attemptDirOf(userDataDir, projectId, run) {
  return path.join(runDirOf(userDataDir, projectId, run.runId), 'turns', run.turnId, 'attempts', run.attemptId);
}

function attemptFileOf(userDataDir, projectId, run) {
  return path.join(attemptDirOf(userDataDir, projectId, run), 'attempt.json');
}

function runFileOf(userDataDir, projectId, runId) {
  return path.join(runDirOf(userDataDir, projectId, runId), 'run.json');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256OfFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 递归快照（相对路径 → 字节数 + sha256），用于证明"零写入 / 摘要不变"。 */
function snapshotTree(dir) {
  const out = {};
  const walk = (current, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full, relative);
      else if (entry.isFile()) out[relative] = fs.statSync(full).size + '|' + sha256OfFile(full);
    }
  };
  walk(dir, '');
  return out;
}

/** 两份快照的差异（只用于把"到底写了什么"写进证据）。 */
function diffSnapshots(before, after) {
  const added = [];
  const removed = [];
  const changed = [];
  for (const key of Object.keys(after)) {
    if (!(key in before)) added.push(key);
    else if (before[key] !== after[key]) changed.push(key);
  }
  for (const key of Object.keys(before)) {
    if (!(key in after)) removed.push(key);
  }
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

/**
 * direct 通道替身：按调用序号决定"立刻成功 / 立刻失败 / 挂起等放行"。
 * 挂起用 deferred，放行由用例自己调用 release(index) —— 全程零 sleep。
 */
function createDirectHarness(options) {
  const opts = options || {};
  const calls = [];
  const arrivals = new Map();
  const gates = new Map();
  let nextIndex = 0;

  function arrivalOf(index) {
    if (!arrivals.has(index)) arrivals.set(index, deferred());
    return arrivals.get(index);
  }

  function gateOf(index) {
    if (!gates.has(index)) gates.set(index, deferred());
    return gates.get(index);
  }

  const runtime = {
    describe: () => ({ ready: true, hasCoordinator: true, hasTransport: true, defaultTransport: false }),
    invoke: async (input) => {
      const index = nextIndex;
      nextIndex += 1;
      const record = {
        index,
        at: new Date().toISOString(),
        requestKeys: input && input.request ? Object.keys(input.request).sort() : [],
        request: input && input.request ? input.request : null,
        context: input && input.context ? input.context : null,
      };
      calls.push(record);
      arrivalOf(index).resolve(record);
      const mode = typeof opts.modeFor === 'function' ? opts.modeFor(index, record) : 'hold';
      if (mode === 'ok') return { ok: true, data: { modelCalls: 1, latencyMs: 1 } };
      if (mode === 'fail') {
        return { ok: false, code: opts.failCode || 'AGENT_TXN_ABORTED', message: '探针替身：direct 失败', issues: [] };
      }
      await gateOf(index).promise;
      if (typeof opts.afterRelease === 'function') return opts.afterRelease(index, record);
      return { ok: true, data: { modelCalls: 1, latencyMs: 3 } };
    },
  };

  return {
    runtime,
    calls,
    callCount: () => calls.length,
    arrived: (index) => arrivalOf(index).promise,
    release: (index) => gateOf(index).resolve(),
    lastCall: () => (calls.length > 0 ? calls[calls.length - 1] : null),
  };
}

/**
 * 检查注册表替身：只实现公开契约（definitions + runCheck + verifyWechat）。
 * `composer.dry-run` 会真的导出目录并算导出树摘要，否则 submit/adopt 门禁会（正确地）拒绝。
 */
function createFakeChecks(options) {
  const opts = options || {};
  const composerDigest = require(path.join(REPO, 'scripts', 'composer', 'digest.cjs'));
  const state = { calls: [], gate: null, exportTreeDigest: null, issues: opts.issues || [] };
  const definitions = {
    'source.check': { subject: 'attempt' },
    'composer.dry-run': { subject: 'attempt' },
    'mini.check': { subject: 'export' },
    'output.consistency': { subject: 'export' },
  };
  return {
    state,
    registry: {
      definitions,
      listChecks: () => Object.keys(definitions).map((checkId) => ({ checkId })),
      runCheck: async (request) => {
        state.calls.push(request.checkId);
        if (state.gate) await state.gate.promise;
        if (request.checkId === 'composer.dry-run') {
          const exportedRoot = path.join(request.exportParentDir, 'dry-run');
          fs.mkdirSync(exportedRoot, { recursive: true });
          fs.writeFileSync(path.join(exportedRoot, 'probe-export.txt'), 'probe export\n', 'utf8');
          state.exportTreeDigest = composerDigest.treeSha256(exportedRoot);
          return {
            ok: true,
            checkId: request.checkId,
            status: 'PASS',
            durationMs: 1,
            subjectKind: 'attempt',
            exportedRoot,
            exportTreeDigest: state.exportTreeDigest,
            fileCount: 1,
            issues: [],
          };
        }
        const isExport = request.checkId === 'mini.check' || request.checkId === 'output.consistency';
        return {
          ok: true,
          checkId: request.checkId,
          status: 'PASS',
          durationMs: 1,
          subjectKind: isExport ? 'export' : 'attempt',
          ...(isExport && state.exportTreeDigest ? { exportTreeDigest: state.exportTreeDigest } : {}),
          issues: Array.isArray(state.issues) ? state.issues.slice() : [],
        };
      },
      verifyWechat: async () => ({
        ok: true, status: 'BLOCKED', durationMs: 1, pages: [], interactions: [], screenshots: [], issues: [],
      }),
    },
  };
}

const DEFAULT_RUN_INPUT = Object.freeze({
  targetPage: 'menu',
  operation: 'edit-page',
  utterance: '探针：把菜单页的商品卡改成两列',
});

/** startRun + ctx 组装（探针统一入口；startRun 失败直接抛错，避免后续断言全跑在假状态上）。 */
function startRunWith(coordinator, projectId, overrides) {
  const input = { projectId, ...DEFAULT_RUN_INPUT, ...(overrides || {}) };
  const run = coordinator.startRun(input);
  if (!run || run.ok !== true) throw new Error('startRun 失败：' + JSON.stringify(run));
  return {
    run,
    ctx: { projectId, runId: run.runId, turnId: run.turnId, attemptId: run.attemptId },
  };
}

/** 走公开工具面跑完四项检查（顺序与冻结文档一致）。 */
async function runFourChecks(coordinator, ctx) {
  const results = [];
  for (const checkId of ['source.check', 'composer.dry-run', 'mini.check', 'output.consistency']) {
    // eslint-disable-next-line no-await-in-loop
    const result = await coordinator.invokeTool({
      projectId: ctx.projectId,
      runId: ctx.runId,
      turnId: ctx.turnId,
      attemptId: ctx.attemptId,
      tool: 'run_check',
      args: { checkId },
    });
    results.push({ checkId, result });
  }
  return results;
}

/** 分批写文件（batchMaxFiles=32，所以探针自己按 32 切）。 */
async function writeFilesBatched(coordinator, ctx, files, batchSize) {
  const size = Number.isInteger(batchSize) ? batchSize : 32;
  const results = [];
  for (let index = 0; index < files.length; index += size) {
    const slice = files.slice(index, index + size);
    // eslint-disable-next-line no-await-in-loop
    const result = await coordinator.invokeTool({
      projectId: ctx.projectId,
      runId: ctx.runId,
      turnId: ctx.turnId,
      attemptId: ctx.attemptId,
      tool: 'write_files',
      args: { changes: slice.map((item) => ({ path: item.path, content: item.content })) },
    });
    results.push({ count: slice.length, result });
    if (!result || result.ok !== true) break;
  }
  return results;
}

/** 两份元数据的差异键（用于精确断言"只允许 directTurns/updatedAt 变，其它一律不许变"）。 */
function metaChangedKeys(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const changed = [];
  for (const key of keys) {
    if (JSON.stringify(before ? before[key] : undefined) !== JSON.stringify(after ? after[key] : undefined)) {
      changed.push(key);
    }
  }
  return changed.sort();
}

/** attempt 目录的三段快照：attempt.json + candidate 树 + verification 树。 */
function snapshotAttempt(attemptDir) {
  return {
    meta: readJsonOrNull(path.join(attemptDir, 'attempt.json')),
    candidate: snapshotTree(path.join(attemptDir, 'candidate')),
    verification: snapshotTree(path.join(attemptDir, 'verification')),
  };
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return null;
  }
}

/* --------------------------- 脱敏断言 --------------------------- */

const ABSOLUTE_WINDOWS = /[A-Za-z]:[\\/][^\s"'`<>|]*/;
const ABSOLUTE_UNC = /\\\\[^\s"'`<>|\\]+[\\/]/;
const DATA_URI = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/i;
const SECRET_SHAPE = /(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{12,}|AKIA[0-9A-Z]{16})/;

/** 结果里不得出现：绝对路径 / 私有根 / base64 data URI / 密钥形状 / 指定的敏感串。 */
function assertNoLeak(value, needles, label) {
  const text = JSON.stringify(value);
  const problems = [];
  if (ABSOLUTE_WINDOWS.test(text)) problems.push('出现盘符绝对路径：' + (text.match(ABSOLUTE_WINDOWS) || [''])[0]);
  if (ABSOLUTE_UNC.test(text)) problems.push('出现 UNC 路径：' + (text.match(ABSOLUTE_UNC) || [''])[0]);
  if (DATA_URI.test(text)) problems.push('出现 base64 data URI');
  if (SECRET_SHAPE.test(text)) problems.push('出现密钥形状：' + (text.match(SECRET_SHAPE) || [''])[0]);
  for (const needle of needles || []) {
    if (typeof needle === 'string' && needle !== '' && text.includes(needle)) {
      problems.push('出现敏感串：' + String(needle).slice(0, 40));
    }
  }
  if (problems.length > 0) {
    throw new Error((label ? label + '：' : '') + problems.join('；') + '｜样本 ' + text.slice(0, 400));
  }
}

/** 对象键集合断言：多一个键就是"形状漂移"，会直接让渲染层读错字段。 */
function assertKeys(value, expected, label) {
  const actual = Object.keys(value || {}).sort();
  const want = expected.slice().sort();
  if (JSON.stringify(actual) !== JSON.stringify(want)) {
    throw new Error((label ? label + '：' : '') + '字段集合不符：期望 ' + JSON.stringify(want)
      + '，实际 ' + JSON.stringify(actual));
  }
}

module.exports = {
  REPO,
  AGENT_WORKSPACE_DIR,
  loadModule,
  loadCoordinator,
  loadIpcFacade,
  deferred,
  tempRoot,
  activeTempRoots,
  removeTree,
  createWorkspace,
  workspaceDirOf,
  runDirOf,
  attemptDirOf,
  attemptFileOf,
  runFileOf,
  readJson,
  sha256OfFile,
  snapshotTree,
  diffSnapshots,
  metaChangedKeys,
  snapshotAttempt,
  readJsonOrNull,
  createDirectHarness,
  createFakeChecks,
  DEFAULT_RUN_INPUT,
  startRunWith,
  runFourChecks,
  writeFilesBatched,
  assertNoLeak,
  assertKeys,
};
