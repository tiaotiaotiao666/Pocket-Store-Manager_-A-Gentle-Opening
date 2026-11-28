#!/usr/bin/env node
'use strict';

/**
 * P2/E-CLOSE：`agent:export-adopted` 的**命令行外壳**（诊断/验收用）。
 *
 * 与 IPC 通道同一实现（`desktop/agent-workspace/export-adopted.cjs`），入口只多两件事：
 * 1. 从主进程写下的唯一事实（`app-data/userdata-path.txt`）读应用私有数据根，
 *    **不接受** `--user-data` / `--out` / 任何绝对输出路径参数；
 * 2. 目标位置只接受既有 token（`__default__` / `__preview__`），父目录由本脚本按 token 推导：
 *    `__default__` → `<userData>/exports`，`__preview__` → `<userData>/preview-projects`。
 *
 * 用法：
 *   node scripts/agent-export-adopted.cjs --project <projectId> \
 *     --run <runId> --turn <turnId> --attempt <attempt-n> \
 *     [--version <versionId>] [--target __default__|__preview__] [--appid wxXXXXXXXXXXXXXXXX] [--json]
 *
 * 退出码：0 = 真实导出并复核通过；1 = 被拒绝/失败（带回真实错误码）；2 = 用法或应用数据根不可解析。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const exportAdopted = require('../desktop/agent-workspace/export-adopted.cjs');

const MARKER_FILE = path.join(__dirname, '..', 'app-data', 'userdata-path.txt');

function usage() {
  return [
    '用法: node scripts/agent-export-adopted.cjs --project <projectId> --run <runId> --turn <turnId> --attempt <attempt-n>',
    '        [--version <versionId>] [--target __default__|__preview__] [--appid wxXXXXXXXXXXXXXXXX] [--json]',
    '目标位置只认既有 token；不接受任意绝对路径/输出目录/命令。',
  ].join('\n');
}

function parseArgs(argv) {
  const values = { json: false };
  const known = new Set(['project', 'run', 'turn', 'attempt', 'version', 'target', 'appid']);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--json') {
      values.json = true;
      continue;
    }
    if (token === '--help' || token === '-h') {
      values.help = true;
      continue;
    }
    if (!token.startsWith('--')) return { ok: false, message: '无法识别的参数：' + token };
    const name = token.slice(2);
    if (!known.has(name)) return { ok: false, message: '不支持的参数：' + token };
    const next = argv[index + 1];
    if (typeof next !== 'string' || next === '' || next.startsWith('--')) {
      return { ok: false, message: '参数缺少取值：' + token };
    }
    values[name] = next;
    index += 1;
  }
  return { ok: true, values };
}

/**
 * 应用私有数据根：只读主进程写下的指针文件（`main.cjs` 落盘），不猜路径、不读任意入参。
 */
function resolveUserDataDir() {
  let text = '';
  try {
    text = fs.readFileSync(MARKER_FILE, 'utf8').trim();
  } catch (error) {
    return null;
  }
  if (!text || !path.isAbsolute(text)) return null;
  try {
    return fs.statSync(text).isDirectory() ? path.resolve(text) : null;
  } catch (error) {
    return null;
  }
}

function resolveExportParent(userDataDir, token) {
  if (token === '__default__') return path.join(userDataDir, 'exports');
  if (token === '__preview__') return path.join(userDataDir, 'preview-projects');
  return null;
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(parsed.message + os.EOL + usage() + os.EOL);
    return 2;
  }
  const options = parsed.values;
  if (options.help) {
    process.stdout.write(usage() + os.EOL);
    return 0;
  }
  const missing = ['project', 'run', 'turn', 'attempt'].filter((key) => !options[key]);
  if (missing.length > 0) {
    process.stderr.write('缺少必填参数：' + missing.map((key) => '--' + key).join(' ') + os.EOL + usage() + os.EOL);
    return 2;
  }
  const token = options.target || exportAdopted.TARGET_TOKENS[0];
  if (!exportAdopted.TARGET_TOKENS.includes(token)) {
    process.stderr.write('目标位置只接受既有 token：' + exportAdopted.TARGET_TOKENS.join(' / ') + os.EOL);
    return 2;
  }

  // `--attempt 3` 与 `--attempt attempt-3` 等价；只接受数字序号，绝不接受路径
  const attemptRaw = String(options.attempt).trim();
  const attempt = /^\d{1,4}$/.test(attemptRaw) ? 'attempt-' + attemptRaw : attemptRaw;

  const userDataDir = resolveUserDataDir();
  if (!userDataDir) {
    process.stderr.write('读不到应用私有数据根（app-data/userdata-path.txt 缺失或无效）：'
      + '请先正常启动一次桌面应用，让主进程写下真实数据目录' + os.EOL);
    return 2;
  }
  const exportParentDir = resolveExportParent(userDataDir, token);
  if (!exportParentDir) {
    process.stderr.write('目标位置 token 无法解析：' + token + os.EOL);
    return 2;
  }

  const result = exportAdopted.exportAdoptedVersion({
    projectId: options.project,
    userDataDir,
    runId: options.run,
    turnId: options.turn,
    attempt,
    ...(options.version ? { versionId: options.version } : {}),
    targetToken: token,
    exportParentDir,
    ...(options.appid ? { appId: options.appid } : {}),
  });

  if (options.json) {
    process.stdout.write(JSON.stringify(result) + os.EOL);
  } else if (result.ok === true) {
    process.stdout.write([
      'status=' + result.status,
      'versionId=' + result.versionId,
      'target=' + result.targetName,
      'files=' + result.fileCount,
      'exportTreeDigest=' + result.exportTreeDigest,
      'sourceExportTreeDigest=' + result.sourceExportTreeDigest,
      'appid=' + (result.appid && result.appid.kind ? result.appid.kind : 'unknown'),
    ].join(os.EOL) + os.EOL);
  } else {
    process.stderr.write('code=' + result.code + os.EOL + 'message=' + result.message + os.EOL);
  }
  return result.ok === true ? 0 : 1;
}

if (require.main === module) {
  // 取消：Ctrl+C 时退出码 130；导出器在步骤之间只会看到 shouldCancel（本外壳不注册信号取消，
  // 因为同步文件操作不可中断；这里只保证不把半成品当成成功）。
  let exitCode = 2;
  try {
    exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write('未捕获异常：' + (error && error.message ? error.message : 'unknown') + os.EOL);
    exitCode = 1;
  }
  process.exitCode = exitCode;
}

module.exports = { main, parseArgs, resolveUserDataDir, resolveExportParent };
