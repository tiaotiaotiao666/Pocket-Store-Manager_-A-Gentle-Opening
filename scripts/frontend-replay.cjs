#!/usr/bin/env node
'use strict';

/**
 * H10：离线重放入口（`npm run` 之外直接 `node scripts/frontend-replay.cjs`）。
 *
 *   node scripts/frontend-replay.cjs --attempt <attemptDir> --round <n> [--runtime] [--keep-work] [--json]
 *
 * 做的事：
 *   1. 读 `<attemptDir>/replay/round-<n>.json`（原文层：完整提案正文 + 本轮输入 + 各步结果）；
 *   2. 把整个 attempt 目录复制到 `<attemptDir>/.replay-work/round-<n>/`（**不就地重放**），
 *      并用本轮 code-edit 写前快照把工作树退回「应用之前」；
 *   3. 把模型那一步固定成「回放 capture 里的提案」，其余全部跑生产代码
 *      （code-edit 落盘 → 投影刷新 → dryRun；`--runtime` 时再跑微信 verify → compare）；
 *   4. 打印与 `code-loop/round-<n>/round.json` 的**逐步对照**，并自证：
 *      capture 文件重放前后 sha256 一致、原 `candidate/` 树摘要前后一致。
 *
 * 全程**不联网、不调用模型**：本文件只 require 本地模块，传输层就是回放函数本身。
 *
 * 退出码：0 = 重放成功且 capture 未被改动；1 = 对照不一致 / 污染；2 = 参数错误；
 *        3 = 无法重放（缺 capture、依赖不可用、回退失败）。
 */

const fs = require('node:fs');
const path = require('node:path');

const replay = require('../desktop/frontend-reconstruct/replay.cjs');
const codeLoop = require('../desktop/frontend-reconstruct/code-loop.cjs');
const codeEdit = require('../desktop/frontend-reconstruct/code-edit.cjs');
const reconstruct = require('../desktop/frontend-reconstruct/index.cjs');

const EXIT_OK = 0;
const EXIT_MISMATCH = 1;
const EXIT_USAGE = 2;
const EXIT_UNAVAILABLE = 3;

const USAGE = [
  '用法：node scripts/frontend-replay.cjs --attempt <attemptDir> --round <n> [选项]',
  '',
  '  --attempt <dir>      attempt 目录（含 candidate/ 与 replay/round-<n>.json）',
  '  --round <n>          要重放的轮次（从 1 开始）',
  '  --runtime            额外跑真实微信验证（需要微信开发者工具；默认不跑，只重放 dry-run）',
  '  --keep-work          保留 .replay-work/round-<n>/ 工作树（诊断用）',
  '  --user-data <dir>    userData 目录（默认从 attempt 路径推断）',
  '  --json               输出机器可读结果',
  '  --help               打印本说明',
].join('\n');

function parseArgs(argv) {
  const out = { runtime: false, keepWork: false, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--attempt') out.attemptDir = argv[++index];
    else if (arg === '--round') out.round = Number(argv[++index]);
    else if (arg === '--user-data') out.userDataDir = argv[++index];
    else if (arg === '--runtime') out.runtime = true;
    else if (arg === '--keep-work') out.keepWork = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (typeof arg === 'string' && arg.startsWith('--')) return { error: '未知参数：' + arg };
  }
  return out;
}

/** 从 `<userData>/projects/<projectId>/frontend-runs/<runId>/attempts/attempt-<n>` 反推 userData。 */
function inferUserDataDir(attemptDir) {
  let current = path.resolve(attemptDir);
  for (let depth = 0; depth < 8; depth += 1) {
    current = path.dirname(current);
    if (current === path.dirname(current)) return null;
    if (path.basename(current) === 'projects' && fs.existsSync(current)) return path.dirname(current);
  }
  return null;
}

function readAttemptMeta(attemptDir) {
  const file = path.join(attemptDir, 'attempt.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return null;
  }
}

function printComparison(summary, verifySkipped) {
  const lines = [];
  lines.push('重放对照（第 ' + summary.round + ' 轮）');
  lines.push('  capture：' + path.basename(summary.captureFile));
  lines.push('  只读自证：capture sha256 ' + (summary.captureUnchanged ? '一致' : '**被改写**'));
  lines.push('  不就地重放：candidate/ 树摘要 ' + (summary.candidateUntouched ? '一致' : '**被改写**'));
  lines.push('  回退到本轮起点：' + (summary.revertedToSnapshot.skipped
    ? '跳过（' + summary.revertedToSnapshot.reason + '）'
    : 'snapshot ' + summary.revertedToSnapshot.snapshotId));
  lines.push('');
  lines.push('  步骤      | 记录                                   | 重放');
  lines.push('  ----------+----------------------------------------+----------------------------------------');
  for (const row of summary.comparison) {
    const name = row.step === 'dryRun' ? 'dry-run' : row.step;
    const skipped = verifySkipped && row.step === 'verify';
    const recorded = row.recorded === null ? '—' : JSON.stringify(row.recorded);
    const replayed = skipped ? '（未重跑：需 --runtime）' : (row.replayed === null ? '—' : JSON.stringify(row.replayed));
    const verdict = skipped ? '跳过' : (row.match ? '一致' : '**不一致**');
    lines.push('  ' + name.padEnd(9) + ' | ' + recorded.slice(0, 38).padEnd(38) + ' | ' + replayed.slice(0, 38).padEnd(38) + '  ' + verdict);
  }
  lines.push('');
  lines.push('  终态：记录 ' + JSON.stringify(summary.recorded) + ' / 重放 ' + JSON.stringify(summary.replay));
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    process.stderr.write(args.error + '\n\n' + USAGE + '\n');
    return EXIT_USAGE;
  }
  if (args.help) {
    process.stdout.write(USAGE + '\n');
    return EXIT_OK;
  }
  if (typeof args.attemptDir !== 'string' || args.attemptDir === '') {
    process.stderr.write('缺少 --attempt\n\n' + USAGE + '\n');
    return EXIT_USAGE;
  }
  if (!Number.isInteger(args.round) || args.round < 1) {
    process.stderr.write('--round 必须是 ≥1 的整数\n\n' + USAGE + '\n');
    return EXIT_USAGE;
  }

  const attemptDir = path.resolve(args.attemptDir);
  const meta = readAttemptMeta(attemptDir);
  const candidate = meta && meta.candidate && typeof meta.candidate.id === 'string'
    ? { id: meta.candidate.id, version: meta.candidate.version }
    : { id: '', version: '' };
  const userDataDir = path.resolve(args.userDataDir || inferUserDataDir(attemptDir) || '.');
  const projectId = meta && typeof meta.projectId === 'string' ? meta.projectId : '';
  const runId = meta && typeof meta.runId === 'string' ? meta.runId : '';

  // 生产依赖：code-edit 落盘 / 真实投影刷新 / 真实 dry-run /（可选）真实微信验证 / 默认可观察项对照。
  const deps = {
    applyEdit: (input) => codeEdit.applyProposal({
      proposal: input.proposal,
      attemptDir: input.attemptDir,
      userDataDir: userDataDir,
    }),
    reproject: (input) => codeLoop.defaultReproject(input),
    rollback: (input) => codeEdit.rollback({ attemptDir: input.attemptDir, snapshot: input.snapshot }),
    dryRun: (input) => {
      const projection = input && input.projection && typeof input.projection.overlayDir === 'string'
        ? input.projection.overlayDir
        : path.join(input.attemptDir, 'overlay');
      return reconstruct.dryRunCandidate({
        materialized: {
          ok: true,
          attemptDir: input.attemptDir,
          attempt: input.attempt,
          candidateDir: path.join(input.attemptDir, 'candidate'),
          overlayDir: projection,
          overlayRegistryRoot: projection,
          assetRoots: Array.isArray(input.projection && input.projection.assetRoots)
            ? input.projection.assetRoots
            : [projection],
          candidate,
          files: Array.isArray(meta && meta.files) ? meta.files : [],
        },
        userDataDir: userDataDir,
        projectId: projectId,
        runId: runId,
        revision: input.attempt,
        round: input.round,
        signal: input.signal,
      });
    },
    verify: args.runtime
      ? (input) => {
        const evidenceDir = typeof input.evidenceDir === 'string'
          ? input.evidenceDir
          : path.join(input.attemptDir, 'verification', 'runtime');
        return reconstruct.verifyRuntimeCandidate({
          projectDir: path.join(input.attemptDir, 'candidate'),
          privateRoot: input.attemptDir,
          evidenceDir: evidenceDir,
          shotsDir: path.join(evidenceDir, 'shots'),
          signal: input.signal,
          candidate,
        });
      }
      // 没给 --runtime 就如实说不跑：绝不拿 dry-run 冒充微信运行时结论。
      : async () => ({
        ok: false,
        status: 'NOT_RUN',
        code: 'RUNTIME_NOT_RUN',
        summary: '重放未跑微信验证（需要 --runtime）；这不等于通过',
        pages: [],
        interactions: [],
        artifacts: { screenshots: [] },
      }),
    compare: (input) => codeLoop.defaultCompare(input),
  };

  const summary = await replay.replayRound({
    attemptDir,
    round: args.round,
    runCodeLoop: codeLoop.runCodeLoop,
    deps,
    revertToSnapshot: (input) => codeEdit.rollback({ attemptDir: input.attemptDir, snapshotId: input.snapshotId }),
    keepWork: args.keepWork,
  });

  if (summary.ok !== true) {
    process.stderr.write('无法重放：' + (summary.code || 'UNKNOWN') + ' — ' + (summary.message || '') + '\n');
    if (args.json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return EXIT_UNAVAILABLE;
  }

  const verifySkipped = args.runtime !== true;
  const mismatchRows = summary.comparison.filter((row) => !row.match && !(verifySkipped && row.step === 'verify'));

  if (args.json) {
    process.stdout.write(JSON.stringify(Object.assign({}, summary, { verifySkipped, mismatchRows: mismatchRows.length }), null, 2) + '\n');
  } else {
    process.stdout.write(printComparison(summary, verifySkipped) + '\n');
    if (verifySkipped) {
      process.stdout.write('\n注意：未跑微信验证（--runtime 才跑），verify 一行标记为「跳过」，其余步骤照常对照。\n');
    }
  }

  if (!summary.captureUnchanged || !summary.candidateUntouched) return EXIT_MISMATCH;
  if (mismatchRows.length > 0) return EXIT_MISMATCH;
  return EXIT_OK;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write('重放器异常：' + (error && error.stack ? error.stack : String(error)) + '\n');
  process.exitCode = EXIT_UNAVAILABLE;
});
