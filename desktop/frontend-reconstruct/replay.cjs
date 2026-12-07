'use strict';

/**
 * H10：离线重放器（桌面侧）。
 *
 * 目的：一次真实运行**失败**之后，仍能把「我们这层」的失败形态原样复现出来。
 * 循环里的顺序是 { code-turn → code-edit 落盘 → 投影刷新 → dryRun → 微信 verify → compare }，
 * 其中唯一不可复现的是**模型那一步**；本模块把模型那一步固定成「回放 capture 里的提案」，
 * 其余步骤全部跑生产代码，于是 apply/投影/dryRun/verify/compare 这段的行为可以被逐轮对照。
 *
 * 硬边界：
 * 1. **不联网、不调模型**：本模块只 require `node:fs` / `node:path` / `node:crypto`，
 *    编排入口（`runCodeLoop`）与各步依赖全部由调用方注入 —— 没有 http/fetch/dns 的余地。
 * 2. **只读 capture**：重放前后对 `replay/round-<n>.json` 重算 sha256 并断言一致，
 *    重放器不可能通过「把证据改好」来制造通过。
 * 3. **不就地重放**：把整个 attempt 目录复制到 `<attemptDir>/.replay-work/round-<n>/`
 *    （复制时排除 `code-loop/`、`replay/`、`code-edit-overlays/`），再用本轮写前快照回到
 *    干净起点；原始 `candidate/` 前后树摘要必须一致，否则视为重放污染。
 *
 * 原文层里**没有**参考图 base64（只有 imageDigest），也没有模型 messages：
 * 因此纯重放只能验证「输入同形 + 我们这层行为」，提示词/工具观测类改动必须半重放。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REPLAY_DIR_NAME = 'replay';
const WORK_DIR_NAME = '.replay-work';
const CANDIDATE_DIR_NAME = 'candidate';
const EVIDENCE_DIR_NAME = 'code-loop';
const OVERLAY_DIR_NAME = 'code-edit-overlays';
const CAPTURE_SCHEMA_VERSION = 'frontend-code-loop-replay.v1';
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_COPY_FILES = 4000;
/** 复制 attempt 时不带过去的东西：证据与原文层（重放要重新生成），旧 overlay（必须重建）。 */
const EXCLUDED_TOP_LEVEL = new Set([EVIDENCE_DIR_NAME, REPLAY_DIR_NAME, WORK_DIR_NAME, OVERLAY_DIR_NAME]);

const STAGES = Object.freeze({
  APPLY: 'apply',
  PROJECTION: 'projection',
  DRY_RUN: 'dry-run',
  VERIFY: 'verify',
  OBSERVABLE: 'observable',
});

function fail(code, message, extra) {
  return Object.assign({ ok: false, code, message }, extra || {});
}

/** 文件摘要：`sha256:<hex>`（与 code-loop 的摘要口径一致）。 */
function sha256OfFile(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return 'sha256:' + hash.digest('hex');
}

/**
 * 候选树摘要：只用于「重放没有改写 candidate/」的自证，
 * 不进证据、不参与业务判断。
 */
function treeDigest(root) {
  const entries = [];
  const walk = (relative) => {
    const dir = relative ? path.join(root, relative) : root;
    let list;
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return;
    }
    for (const entry of list) {
      const child = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      if (!entry.isFile()) continue;
      let bytes;
      try {
        bytes = fs.readFileSync(path.join(root, child));
      } catch (error) {
        continue;
      }
      entries.push(child + ':' + crypto.createHash('sha256').update(bytes).digest('hex'));
    }
  };
  walk('');
  entries.sort();
  return 'sha256:' + crypto.createHash('sha256').update(entries.join('\n')).digest('hex');
}

function readJsonFile(file) {
  try {
    const bytes = fs.statSync(file).size;
    if (bytes > MAX_CAPTURE_BYTES) return fail('REPLAY_CAPTURE_INVALID', 'capture 文件超出上限：' + bytes);
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return fail('REPLAY_CAPTURE_UNREADABLE', 'capture 不可读：' + String(error && error.message ? error.message : error));
  }
}

/** 读一轮的原文层 capture，并给出它的 sha256（用于「只读」自证）。 */
function readCapture(attemptDir, round) {
  if (typeof attemptDir !== 'string' || !path.isAbsolute(attemptDir)) {
    return fail('REPLAY_INPUT_INVALID', 'attemptDir 必须是绝对路径');
  }
  if (!Number.isInteger(round) || round < 1) {
    return fail('REPLAY_INPUT_INVALID', 'round 必须是 ≥1 的整数');
  }
  const file = path.join(attemptDir, REPLAY_DIR_NAME, 'round-' + round + '.json');
  if (!fs.existsSync(file)) {
    return fail('REPLAY_CAPTURE_MISSING', '本轮没有原文层 capture：' + REPLAY_DIR_NAME + '/round-' + round + '.json');
  }
  const read = readJsonFile(file);
  if (!read.ok) return read;
  const capture = read.value;
  if (!capture || typeof capture !== 'object' || capture.schemaVersion !== CAPTURE_SCHEMA_VERSION) {
    return fail('REPLAY_CAPTURE_INVALID', 'capture 形态不合法（schemaVersion 必须是 ' + CAPTURE_SCHEMA_VERSION + '）');
  }
  if (!capture.proposal || !Array.isArray(capture.proposal.operations)) {
    return fail('REPLAY_CAPTURE_INVALID', 'capture 缺少提案正文（proposal.operations）');
  }
  return { ok: true, file, capture, sha256: sha256OfFile(file) };
}

/** 递归复制目录（跳过符号链接以外的特例不做特殊处理：attempt 目录是我们自己写的）。 */
function copyTree(src, dest) {
  let files = 0;
  const copyDir = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      if (entry.isDirectory()) {
        copyDir(source, target);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files >= MAX_COPY_FILES) throw new Error('COPY_LIMIT_EXCEEDED');
      fs.copyFileSync(source, target);
      files += 1;
    }
  };
  try {
    copyDir(src, dest);
    return { ok: true, files };
  } catch (error) {
    return fail('REPLAY_COPY_FAILED', '复制 attempt 目录失败：' + String(error && error.message ? error.message : error));
  }
}

/** 只复制顶层允许的目录（不含证据/原文层/旧 overlay）。 */
function stageWorkTree(attemptDir, workDir) {
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });
    let files = 0;
    for (const entry of fs.readdirSync(attemptDir, { withFileTypes: true })) {
      if (EXCLUDED_TOP_LEVEL.has(entry.name)) continue;
      const source = path.join(attemptDir, entry.name);
      const target = path.join(workDir, entry.name);
      if (entry.isDirectory()) {
        const copied = copyTree(source, target);
        if (!copied.ok) return copied;
        files += copied.files;
        continue;
      }
      if (!entry.isFile()) continue;
      fs.copyFileSync(source, target);
      files += 1;
    }
    return { ok: true, files };
  } catch (error) {
    return fail('REPLAY_COPY_FAILED', '准备工作树失败：' + String(error && error.message ? error.message : error));
  }
}

/** 从步骤结果推「失败发生在哪一步」——这就是重放要复现的失败形态的一半。 */
function failingStage(roundRecord) {
  const steps = (roundRecord && roundRecord.steps) || roundRecord || {};
  if (steps.apply && steps.apply.ok === false) return STAGES.APPLY;
  if (steps.projection && steps.projection.ok === false) return STAGES.PROJECTION;
  if (steps.dryRun && steps.dryRun.ok === false) return STAGES.DRY_RUN;
  if (steps.verify && typeof steps.verify.status === 'string' && steps.verify.status !== 'PASS') return STAGES.VERIFY;
  if (steps.observable && steps.observable.ok === false) return STAGES.OBSERVABLE;
  return null;
}

/** 逐步对照时只比「判定相关」的核心字段（requestId / snapshotId / 时间戳天然不同）。 */
function coreOfStep(step, name) {
  if (!step) return null;
  if (name === 'apply') {
    return {
      ok: step.ok === true,
      files: Array.isArray(step.files) ? step.files.map((file) => file && file.path).filter(Boolean) : [],
    };
  }
  if (name === 'projection') {
    return { ok: step.ok === true, integrity: step.integrity === undefined ? null : step.integrity };
  }
  if (name === 'dryRun') {
    return {
      ok: step.ok === true,
      code: step.code === undefined ? null : step.code,
      issues: Array.isArray(step.issues) ? step.issues.map((issue) => issue && issue.code).filter(Boolean) : [],
    };
  }
  if (name === 'verify') {
    return { status: step.status === undefined ? null : step.status, code: step.code === undefined ? null : step.code };
  }
  if (name === 'observable') {
    return { ok: step.ok === true };
  }
  return null;
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** 逐步对照：recorded（真实运行）vs replayed（重放）。 */
function compareSteps(recordedSteps, replayedSteps) {
  const rows = [];
  for (const name of ['apply', 'projection', 'dryRun', 'verify', 'observable']) {
    const recorded = coreOfStep(recordedSteps && recordedSteps[name], name);
    const replayed = coreOfStep(replayedSteps && replayedSteps[name], name);
    const bothMissing = recorded === null && replayed === null;
    rows.push({
      step: name,
      recorded,
      replayed,
      match: bothMissing ? true : sameJson(recorded, replayed),
    });
  }
  return rows;
}

/**
 * 重放一轮。
 *
 * @param {object} options
 * @param {string} options.attemptDir 原始 attempt 目录（只读，绝不就地改）
 * @param {number} options.round       要重放的轮次
 * @param {Function} options.runCodeLoop 生产编排入口（注入，保证本模块自身不 require 业务代码）
 * @param {object} [options.deps]      各步依赖（applyEdit/projection 刷新/dryRun/verify/compare）
 * @param {Function} [options.revertToSnapshot] 用本轮写前快照把工作树退回干净起点
 * @param {string} [options.workRoot]  工作树根（默认 `<attemptDir>/.replay-work`）
 * @param {boolean} [options.keepWork] 保留工作树（诊断用）
 * @param {Function} [options.now]     时钟（测试可注入）
 */
async function replayRound(options) {
  const opts = options || {};
  const attemptDir = opts.attemptDir;
  const round = opts.round;
  if (typeof opts.runCodeLoop !== 'function') {
    return fail('REPLAY_INPUT_INVALID', '缺少编排入口 runCodeLoop（本模块不直接 require 业务代码）');
  }
  const loaded = readCapture(attemptDir, round);
  if (!loaded.ok) return loaded;
  const { capture, file: captureFile, sha256: captureBefore } = loaded;

  // 真实运行那一轮的记录（逐字对照的基准）。
  const recordedFile = path.join(attemptDir, EVIDENCE_DIR_NAME, 'round-' + round, 'round.json');
  let recorded = null;
  if (fs.existsSync(recordedFile)) {
    const read = readJsonFile(recordedFile);
    if (!read.ok) return read;
    recorded = read.value;
  }

  const candidateDir = path.join(attemptDir, CANDIDATE_DIR_NAME);
  const candidateBefore = fs.existsSync(candidateDir) ? treeDigest(candidateDir) : null;

  const workRoot = typeof opts.workRoot === 'string' && opts.workRoot !== ''
    ? opts.workRoot
    : path.join(attemptDir, WORK_DIR_NAME);
  const workDir = path.join(workRoot, 'round-' + round);

  const staged = stageWorkTree(attemptDir, workDir);
  if (!staged.ok) return staged;

  const cleanup = () => {
    if (opts.keepWork === true) return;
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不影响判定 */
    }
  };

  try {
    // 回到「本轮应用之前」：用本轮 code-edit 写前快照，在工作树里回退（原目录不动）。
    const snapshotId = capture.steps && capture.steps.apply && typeof capture.steps.apply.snapshotId === 'string'
      ? capture.steps.apply.snapshotId
      : null;
    let reverted = { ok: true, skipped: true, reason: snapshotId ? null : '本轮没有写前快照（应用未产生快照）' };
    if (snapshotId && typeof opts.revertToSnapshot === 'function') {
      const result = await opts.revertToSnapshot({ attemptDir: workDir, snapshotId, round });
      reverted = result && result.ok === true
        ? { ok: true, skipped: false, snapshotId, restored: Array.isArray(result.restored) ? result.restored.length : 0 }
        : {
          ok: false,
          skipped: false,
          snapshotId,
          code: result && result.code ? String(result.code) : 'REPLAY_REVERT_FAILED',
          message: result && result.message ? String(result.message).slice(0, 240) : '无法用写前快照回退工作树',
        };
    }
    if (!reverted.ok) {
      cleanup();
      return fail('REPLAY_REVERT_FAILED', '无法把工作树退回本轮起点：' + String(reverted.message || ''), {
        stage: STAGES.APPLY,
        captureSha256: captureBefore,
      });
    }

    // 固定「模型那一步」：直接回放 capture 里的提案，永不出网。
    const transport = async () => ({ ok: true, proposal: capture.proposal });
    const deps = Object.assign({}, opts.deps || {}, {
      transport,
      // 重放自己的证据/原文层只能写在**工作树**里，源 attempt 的证据一概不碰。
      replayDir: path.join(workDir, REPLAY_DIR_NAME),
    });

    const result = await opts.runCodeLoop(Object.assign({}, deps, {
      attemptDir: workDir,
      attempt: Number.isInteger(capture.attempt) ? capture.attempt : round,
      candidate: capture.candidate || null,
      targetPages: capture.request && Array.isArray(capture.request.targetPages) ? capture.request.targetPages : [],
      instructions: capture.request && typeof capture.request.instructions === 'string' ? capture.request.instructions : '',
      // 只重放这一轮：多轮会让同一份提案被反复应用，对照就失去意义。
      maxRounds: 1,
    }));

    // 重放自己写在工作树里的 round.json（若编排失败到没写盘，则退回它的返回值）。
    let replayed = null;
    const replayedFile = path.join(workDir, EVIDENCE_DIR_NAME, 'round-1', 'round.json');
    if (fs.existsSync(replayedFile)) {
      const read = readJsonFile(replayedFile);
      if (read.ok) replayed = read.value;
    }
    const replayedSteps = replayed ? replayed : { steps: result && result.roundSteps ? result.roundSteps : null };

    const captureAfter = sha256OfFile(captureFile);
    const candidateAfter = fs.existsSync(candidateDir) ? treeDigest(candidateDir) : null;

    const recordedSteps = recorded
      ? {
        apply: recorded.apply,
        projection: recorded.projection,
        dryRun: recorded.dryRun,
        verify: recorded.verify,
        observable: recorded.observable,
      }
      : null;
    const rows = compareSteps(recordedSteps, replayedSteps && replayedSteps.steps ? replayedSteps.steps : replayedSteps);

    const replayShape = {
      status: result && typeof result.status === 'string' ? result.status : null,
      code: result && typeof result.code === 'string' ? result.code : null,
      stage: failingStage(replayedSteps && replayedSteps.steps ? replayedSteps.steps : replayedSteps),
    };
    const recordedShape = recorded
      ? { status: recorded.status || null, code: null, stage: failingStage(recordedSteps) }
      : null;

    const summary = {
      ok: true,
      attemptDir,
      round,
      workDir,
      captureFile,
      captureSha256: captureBefore,
      // ① 只读自证：重放不得改动 capture
      captureUnchanged: captureAfter === captureBefore,
      captureSha256After: captureAfter,
      // ② 不就地重放：原 candidate/ 树摘要必须前后一致
      candidateUntouched: candidateBefore !== null && candidateAfter === candidateBefore,
      candidateSha256: candidateBefore,
      revertedToSnapshot: reverted,
      replay: replayShape,
      recorded: recordedShape,
      comparison: rows,
      stepsMatch: rows.every((row) => row.match),
      statusMatch: recorded ? replayShape.status === recordedShape.status : null,
      stageMatch: recorded ? replayShape.stage === recordedShape.stage : null,
      // 终态证据与原文层留在工作树里（keepWork 时可直接翻）
      replayedEvidence: replayed ? path.join(EVIDENCE_DIR_NAME, 'round-1', 'round.json') : null,
    };
    summary.match = Boolean(summary.stepsMatch && summary.captureUnchanged);
    cleanup();
    return summary;
  } catch (error) {
    cleanup();
    return fail('REPLAY_FAILED', '重放异常：' + String(error && error.message ? error.message : error), {
      captureSha256: captureBefore,
    });
  }
}

module.exports = {
  REPLAY_DIR_NAME,
  WORK_DIR_NAME,
  CANDIDATE_DIR_NAME,
  EVIDENCE_DIR_NAME,
  OVERLAY_DIR_NAME,
  CAPTURE_SCHEMA_VERSION,
  STAGES,
  sha256OfFile,
  treeDigest,
  readCapture,
  copyTree,
  stageWorkTree,
  failingStage,
  compareSteps,
  replayRound,
};
