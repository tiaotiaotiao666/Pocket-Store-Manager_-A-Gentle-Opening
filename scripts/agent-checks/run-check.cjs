#!/usr/bin/env node
'use strict';

/**
 * B4：受控检查分发器（固定映射，不接受任意 command/shell/env/cwd）。
 *
 * 由 `desktop/agent-workspace/checks.cjs` 以固定 argv 调用：
 *   node scripts/agent-checks/run-check.cjs --check <checkId> [--root <dir>] [--target <file>] [--timeout <ms>]
 *
 * 设计边界：
 * - checkId 必须在下面的固定表里；表外一律拒绝（AGENT_CHECK_UNKNOWN 由 checks.cjs 先拦，这里再 fail-closed）。
 * - 参数只有 --root/--target/--timeout 三个，且都做白名单/范围校验；不允许额外参数、位置参数或命令字符串。
 * - 子进程一律用 execFile + 固定 argv（shell:false），不拼 shell；env 只透传必要系统变量。
 * - wechat.verify 固定包装 scripts/wechat-devtools-run.cjs；工具缺失/超时/输出不可解析 → BLOCKED，不伪造 PASS。
 * - 输出单行 JSON：{checkId,status,durationMs,issues,evidenceRelative?}；退出码恒为 0，由 checks.cjs 读取状态。
 */

const path = require('node:path');
const { execFile } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * 固定映射：checkId → 既有脚本/包装器（新增 checkId 必须同时改 checks.cjs 与这里）。
 *
 * rev15 §14.4 的 subject 绑定后，attempt 级检查（`source.check`/`composer.dry-run`）由
 * `desktop/agent-workspace/checks.cjs` 在进程内对 **attempt 候选树**执行，dispatcher 不再接受这两个 id
 * （它拿不到 attempt 主体，容易被误用成“查仓库”）。导出树级检查保留显式 `--root` 的 dispatcher 入口，
 * 作为缺根即失败的第二道防线；仓库级检查照旧。
 */
const CHECKS = Object.freeze({
  // 旧 `source.check` 的仓库级语义（frontend-capabilities --check）已改名为独立 checkId，语义不变。
  'capabilities.check': { script: 'scripts/frontend-capabilities.cjs', args: ['--check'] },
  'mini.check': { script: 'scripts/validate-miniprogram.cjs', args: [], requiresRoot: true },
  'output.consistency': { script: 'scripts/agent-checks/output-consistency.cjs', args: [], requiresRoot: true },
  'unit.targeted': { nodeTest: true, allowTarget: true },
  'unit.full': { nodeTest: true, args: ['test'] },
  'desktop.contract': { nodeTest: true, args: ['test/desktop-contract.test.cjs'] },
  'catalog.check': { script: 'scripts/component-catalog.cjs', args: ['--check'] },
  'registry.check': { script: 'scripts/registry-check.cjs', args: [] },
  'wechat.verify': { script: 'scripts/wechat-devtools-run.cjs', args: [], requiresRoot: true, positionalRoot: true, wechat: true },
});

/** unit.targeted 只允许仓库内固定的测试文件白名单（不在表内一律拒绝）。 */
const TARGET_ALLOWLIST = Object.freeze([
  'test/desktop-contract.test.cjs',
  'test/frontend-contract.test.cjs',
  'test/agent-tools-ipc.test.cjs',
  'test/workspace-agent-service.test.cjs',
  'test/agent-workspace.checks.test.cjs',
]);

const MAX_TIMEOUT_MS = 600000;
/**
 * 真机验证的时间下限：一次完整跑要「候选编译 + 页面/交互 + before 基线编译 + 基线页面」，
 * 实测 2–8 分钟。默认的 120s 会在中途把子进程 kill 掉，结果是没有任何摘要的空 BLOCKED。
 * 注意：这是**内部下限**，与模型可传的 `--timeout` 上限（MAX_TIMEOUT_MS）是两件事。
 */
const WECHAT_TIMEOUT_FLOOR_MS = 900000;
const MAX_ISSUES = 200;

function parseArgs(argv) {
  const out = { checkId: null, root: null, targets: [], timeoutMs: 120000 };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    const FLAGS = ['--check', '--root', '--target', '--timeout', '--appid', '--json', '--shots', '--baseline-root', '--baseline-shots'];
    if (!FLAGS.includes(flag)) return { ok: false, message: '未知参数' };
    // --target 允许重复（unit.targeted 的固定白名单文件），其它参数不允许重复。
    if (flag !== '--target' && seen.has(flag)) return { ok: false, message: '参数重复' };
    if (typeof value !== 'string' || value === '' || value.includes('\0')) return { ok: false, message: '参数缺少值' };
    seen.add(flag);
    index += 1;
    if (flag === '--check') out.checkId = value;
    if (flag === '--root') out.root = value;
    if (flag === '--target') {
      if (!TARGET_ALLOWLIST.includes(value)) return { ok: false, message: 'target 不在白名单' };
      if (out.targets.includes(value)) return { ok: false, message: 'target 重复' };
      if (out.targets.length >= 5) return { ok: false, message: 'target 过多' };
      out.targets.push(value);
    }
    if (flag === '--json' || flag === '--shots' || flag === '--baseline-root' || flag === '--baseline-shots') {
      // E-CLOSE P1：证据落点/基线工程由平台注入的绝对路径决定；分发器只做白名单与绝对路径校验，
      // 不拼接、不猜默认值（缺省就是没有证据目录/没有 before 基线）。
      if (!CHECKS[out.checkId || ''] || CHECKS[out.checkId].wechat !== true) return { ok: false, message: '该 check 不接受 ' + flag };
      if (!path.isAbsolute(value)) return { ok: false, message: flag + ' 必须是绝对路径' };
      if (value.includes('\0')) return { ok: false, message: flag + ' 非法' };
      if (flag === '--json') out.evidenceFile = value;
      if (flag === '--shots') out.shotsDir = value;
      if (flag === '--baseline-root') out.baselineRoot = value;
      if (flag === '--baseline-shots') out.baselineShotsDir = value;
    }
    if (flag === '--appid') {
      // E-CLOSE P1：只接受 wx + 16 位小写十六进制，且只对固定 wechat.verify 脚本生效。
      if (!/^wx[0-9a-f]{16}$/.test(value)) return { ok: false, message: 'appid 格式非法' };
      if (!CHECKS[out.checkId || ''] || CHECKS[out.checkId].wechat !== true) return { ok: false, message: '该 check 不接受 appid' };
      out.appid = value;
    }
    if (flag === '--timeout') {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1000 || parsed > MAX_TIMEOUT_MS) return { ok: false, message: 'timeout 非法' };
      out.timeoutMs = parsed;
    }
  }
  if (!out.checkId || !Object.prototype.hasOwnProperty.call(CHECKS, out.checkId)) {
    return { ok: false, message: 'checkId 未注册' };
  }
  const definition = CHECKS[out.checkId];
  if (definition.requiresRoot && (!out.root || !path.isAbsolute(out.root))) return { ok: false, message: '缺少派生 root' };
  if (out.targets.length > 0 && !definition.allowTarget) return { ok: false, message: '该 check 不接受 target' };
  return { ok: true, args: out, definition };
}

function sanitizeLine(line) {
  let text = String(line || '');
  for (const variant of [REPO_ROOT, REPO_ROOT.replace(/\\/g, '/')]) {
    text = text.split(variant).join('.');
  }
  text = text.replace(/[A-Za-z]:[\\/][^\s"']*/g, '[path]');
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text.length > 240 ? text.slice(0, 237) + '...' : text;
}

function issuesFromText(stdout, stderr, code, source) {
  const lines = `${stdout || ''}\n${stderr || ''}`
    .split(/\r?\n/)
    .map(sanitizeLine)
    .filter(Boolean);
  return lines.slice(0, MAX_ISSUES).map((message) => ({
    file: null,
    line: null,
    column: null,
    code,
    message,
    source,
  }));
}

/** 包装器单行 JSON 报告（exit 0 时用来接管真正的状态，而不是无条件 PASS）。 */
function parseAnyReport(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  const candidates = [text];
  const lastLine = text.split(/\r?\n/).filter(Boolean).pop();
  if (lastLine && lastLine !== text) candidates.push(lastLine);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && typeof parsed.status === 'string') return parsed;
    } catch (error) {
      /* 继续尝试下一段 */
    }
  }
  return null;
}

/** 状态口径：只接受四态；无法识别的状态 → NOT_RUN（由调用方补 CHECK_STATUS_UNKNOWN）。 */
function normalizeStatus(raw) {
  const value = String(raw || '').trim().toUpperCase();
  return ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(value) ? value : 'NOT_RUN';
}

function parseWechatReport(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  const candidates = [text];
  const lastLine = text.split(/\r?\n/).filter(Boolean).pop();
  if (lastLine && lastLine !== text) candidates.push(lastLine);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (!parsed || typeof parsed !== 'object') continue;
      if (!['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(parsed.status)) continue;
      return parsed;
    } catch (error) {
      /* 继续尝试下一段 */
    }
  }
  return null;
}

function fixedEnv() {
  const env = {};
  // Electron 宿主下 `process.execPath` 是 electron.exe：子 node 脚本必须显式声明 node 语义，
  // 否则会启动一个完整 Electron 应用（实测表现为 libpng 噪声 + 退出码非 0 的假 SPAWN_FAILED）。
  // 微信 CLI 子进程由 scripts/wechat-devtools-run.cjs#cleanEnv 再把这个变量剔掉。
  if (/electron/i.test(path.basename(process.execPath))) env.ELECTRON_RUN_AS_NODE = '1';
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'ComSpec', 'PATHEXT']) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key];
  }
  return env;
}

const TOOL_MISSING = 'CHECK_TOOL_MISSING';

function runProcess(argv, options, spawnImpl) {
  const opts = options || {};
  const spawn = typeof spawnImpl === 'function' ? spawnImpl : execFile;
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    try {
      spawn(argv[0], argv.slice(1), {
        cwd: REPO_ROOT,
        shell: false,
        windowsHide: true,
        timeout: opts.timeoutMs || 120000,
        maxBuffer: 8 * 1024 * 1024,
        env: fixedEnv(),
        encoding: 'utf8',
      }, (error, stdout, stderr) => {
        const durationMs = Date.now() - startedAt;
        if (error) {
          resolvePromise({
            ok: false,
            code: String(error.code || (error.killed ? 'ETIMEDOUT' : 'CHECK_FAILED')),
            killed: Boolean(error.killed),
            stdout: stdout || '',
            stderr: stderr || '',
            durationMs,
          });
          return;
        }
        resolvePromise({ ok: true, code: 'OK', stdout: stdout || '', stderr: stderr || '', durationMs });
      });
    } catch (error) {
      // 受限环境（如沙箱）可能在调用 execFile 时同步抛 EPERM：归一为工具缺失，不许冒泡成 CHECK_FAILED。
      resolvePromise({
        ok: false,
        code: String((error && error.code) || 'EPERM'),
        killed: Boolean(error && error.killed),
        stdout: '',
        stderr: (error && error.message) || '',
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    }
  });
}

/** 把“进程失败”归一为报告：工具/环境类 → BLOCKED + CHECK_TOOL_MISSING；真实非零退出 → FAIL + CHECK_FAILED。 */
function buildFailureReport(checkId, result) {
  const failed = result || {};
  const blocked = Boolean(failed.killed
    || ['ENOENT', 'EPERM', 'EACCES', 'ETIMEDOUT', TOOL_MISSING].includes(String(failed.code)));
  const code = blocked ? TOOL_MISSING : 'CHECK_FAILED';
  return {
    checkId: checkId || null,
    status: blocked ? 'BLOCKED' : 'FAIL',
    durationMs: Number.isInteger(failed.durationMs) ? failed.durationMs : 0,
    issues: issuesFromText(failed.stdout || '', failed.stderr || '', code, 'check').slice(0, MAX_ISSUES),
  };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    process.stdout.write(JSON.stringify({
      checkId: null,
      status: 'BLOCKED',
      durationMs: 0,
      issues: [{ file: null, line: null, column: null, code: 'AGENT_CHECK_UNKNOWN', message: parsed.message, source: 'check' }],
    }) + '\n');
    return;
  }
  const { args, definition } = parsed;
  let argv;
  if (definition.nodeTest) {
    const targets = definition.allowTarget && args.targets.length > 0 ? args.targets : definition.args;
    argv = [process.execPath, '--test', ...targets];
  } else {
    const scriptPath = path.join(REPO_ROOT, definition.script);
    // 导出根：wechat-devtools-run.cjs 只接受位置参数，其余包装器用显式 `--root`。
    const extra = definition.requiresRoot
      ? (definition.positionalRoot ? [args.root] : ['--root', args.root])
      : [];
    // E-CLOSE P1：把平台已校验的 AppID 交给固定运行器（运行器只在一次性副本上写 AppID）。
    if (definition.wechat && args.appid) extra.push('--appid', args.appid);
    // 证据落点与 before 基线：平台给定就透传（运行器自己负责复制/清理/绑定摘要）。
    if (definition.wechat && args.evidenceFile) extra.push('--json', args.evidenceFile);
    if (definition.wechat && args.shotsDir) extra.push('--shots', args.shotsDir);
    if (definition.wechat && args.baselineRoot) {
      extra.push('--baseline-root', args.baselineRoot);
      if (args.baselineShotsDir) extra.push('--baseline-shots', args.baselineShotsDir);
    }
    argv = [process.execPath, scriptPath, ...definition.args, ...extra];
  }

  const timeoutMs = definition.wechat
    ? Math.max(args.timeoutMs, WECHAT_TIMEOUT_FLOOR_MS)
    : args.timeoutMs;
  const result = await runProcess(argv, { timeoutMs });
  if (definition.wechat) {
    const report = parseWechatReport(result.stdout);
    // 运行器的退出码：0=通过，1=FAIL/BLOCKED（它自己的设计值，不是启动失败）。
    // 只要拿到可解析摘要就按「运行器自报状态」透传；拿不到才算工具不可用（BLOCKED + TOOL_MISSING）。
    if (process.env.AGENT_CHECK_DEBUG === '1') {
      process.stderr.write('[dispatcher] wechat '
        + JSON.stringify({
          ok: result.ok,
          code: result.code,
          killed: Boolean(result.killed),
          report: Boolean(report),
          stdoutLen: String(result.stdout || '').length,
        }) + '\n');
    }
    // 摘要行由运行器在**真的跑完一次**之后才写（含 FAIL/BLOCKED 的自报状态）；
    // 有摘要就按它自报的状态透传，没有摘要才算「工具不可用/输出不可解析」。
    const runnerReported = Boolean(report);
    if (runnerReported) {
      // E-CLOSE P1：运行器写出的单行摘要必须**原样透传**（页面/必查交互/截图/基线/摘要绑定），
      // 否则上层只能看到 status，把「跑了但没证据」和「真有证据」混为一谈。
      const bounded = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);
      process.stdout.write(JSON.stringify({
        checkId: args.checkId,
        status: report.status,
        durationMs: result.durationMs,
        issues: report.status === 'PASS'
          ? []
          : [{
            file: null,
            line: null,
            column: null,
            code: report.status === 'FAIL' ? 'CHECK_FAILED' : 'CHECK_BLOCKED',
            message: String(
              (report.verdict && report.verdict.reason)
              || report.blocked
              || (report.status + '：运行器未给出更多原因'),
            ).slice(0, 240),
            source: 'wechat',
          }],
        pages: bounded(report.pages, 50),
        requiredInteractions: bounded(report.requiredInteractions, 20),
        screenshots: bounded(report.screenshots, 24),
        ...(report.baseline ? { baseline: report.baseline } : {}),
        ...(report.appid ? { appid: report.appid } : {}),
        ...(report.sourceCandidate ? { sourceCandidate: report.sourceCandidate } : {}),
        ...(report.verificationCopy ? { verificationCopy: report.verificationCopy } : {}),
        ...(typeof report.blocked === 'string' ? { blocked: report.blocked.slice(0, 240) } : {}),
        ...(typeof report.evidenceRelative === 'string' ? { evidenceRelative: report.evidenceRelative } : {}),
      }) + '\n');
      return;
    }
    // 工具缺失/超时/输出不可解析/证据矛盾：一律 BLOCKED + 工具缺失码，绝不伪造 PASS。
    process.stdout.write(JSON.stringify({
      checkId: args.checkId,
      status: 'BLOCKED',
      durationMs: result.durationMs,
      issues: issuesFromText(result.stdout, result.stderr, TOOL_MISSING, 'wechat').slice(0, MAX_ISSUES),
    }) + '\n');
    return;
  }

  if (!result.ok) {
    process.stdout.write(JSON.stringify(buildFailureReport(args.checkId, result)) + '\n');
    return;
  }

  // 退出码 0 不等于 PASS：包装器自己报告的状态优先；报告了无法识别的状态 → NOT_RUN（绝不归一成 FAIL/PASS）。
  const reported = parseAnyReport(result.stdout);
  if (reported && typeof reported.status === 'string') {
    const normalized = normalizeStatus(reported.status);
    process.stdout.write(JSON.stringify({
      checkId: args.checkId,
      status: normalized,
      durationMs: result.durationMs,
      issues: normalized === reported.status.toUpperCase()
        ? (Array.isArray(reported.issues) ? reported.issues.slice(0, MAX_ISSUES) : [])
        : [{
          file: null,
          line: null,
          column: null,
          code: 'CHECK_STATUS_UNKNOWN',
          message: '包装器报告了无法识别的状态：' + reported.status.slice(0, 40),
          source: 'check',
        }],
      ...(typeof reported.evidenceRelative === 'string' ? { evidenceRelative: reported.evidenceRelative } : {}),
    }) + '\n');
    return;
  }

  process.stdout.write(JSON.stringify({
    checkId: args.checkId,
    status: 'PASS',
    durationMs: result.durationMs,
    issues: [],
  }) + '\n');
}

if (require.main === module) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({
      checkId: null,
      status: 'BLOCKED',
      durationMs: 0,
      issues: [{ file: null, line: null, column: null, code: TOOL_MISSING, message: '检查进程异常', source: 'check' }],
    }) + '\n');
  });
}

module.exports = {
  CHECKS,
  TARGET_ALLOWLIST,
  MAX_ISSUES,
  TOOL_MISSING,
  parseArgs,
  runProcess,
  buildFailureReport,
  parseAnyReport,
  normalizeStatus,
  parseWechatReport,
  issuesFromText,
};
