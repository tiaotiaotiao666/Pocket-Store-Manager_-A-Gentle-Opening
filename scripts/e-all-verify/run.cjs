#!/usr/bin/env node
'use strict';

/**
 * E-ALL 独立验证器入口（E-ALL / t5：静态面 + 攻击面 + 生命周期/预算 + 证据面 + 呈现面 + 脱敏）。
 *
 * 用法：
 *   node scripts/e-all-verify/run.cjs --mode offline           # 全部离线用例（默认出口）
 *   node scripts/e-all-verify/run.cjs --mode real              # 真实能力面（无能力即 BLOCKED）
 *   node scripts/e-all-verify/run.cjs --mode offline --only input,inject
 *   node scripts/e-all-verify/run.cjs --only lifecycle --no-write --verbose
 *
 * 退出码（固定契约）：
 *   0 = PASS     所有选中的用例真实执行且无 FAIL
 *   1 = FAIL     存在 FAIL（实现缺陷，登记 finding 报给 captain，由 core-owner 修）
 *   2 = BLOCKED  无 FAIL 但存在 BLOCKED（能力缺失/环境不可用），或用法/环境错误
 *
 * 硬规则：
 *  - 只走公开入口（coordinator / IPC facade / agent-runtime / versions.initProject）；
 *  - 临时 userData 一律 os.tmpdir() 自建自清；仓库只写 docs/evidence/e-all/**；
 *  - 竞态全部用可控 Promise，无 sleep/定时器；
 *  - `--mode real` 缺能力时**明确 BLOCKED**，绝不静默退化成替身。
 */

const fs = require('node:fs');
const path = require('node:path');

const fixture = require('./lib/fixture.cjs');
const harness = require('./lib/harness.cjs');

const PROBES = [
  require('./probes/input.cjs'),
  require('./probes/inject.cjs'),
  require('./probes/cancel.cjs'),
  require('./probes/lifecycle.cjs'),
  require('./probes/budget.cjs'),
  require('./probes/evidence.cjs'),
  require('./probes/facade.cjs'),
  require('./probes/redaction.cjs'),
  require('./probes/truncation.cjs'),
  require('./probes/advisory.cjs'),
  require('./probes/real.cjs'),
  require('./probes/wiring.cjs'),
];

const MODES = ['offline', 'real'];
const EVIDENCE_BASE = path.join(fixture.REPO, 'docs', 'evidence', 'e-all');

/** 用例 id 前缀 → 六大面（t5 要求逐面可查）。 */
const CATEGORY_BY_PREFIX = {
  N: 'input',
  I: 'inject',
  C: 'lifecycle',
  L: 'lifecycle',
  B: 'lifecycle',
  E: 'evidence',
  F: 'facade',
  R: 'redaction',
  T: 'presentation',
  A: 'advisory',
  V: 'real',
  W: 'wiring',
  G: 'guard',
};

const CATEGORY_LABEL = {
  input: '输入面（参考图/视觉能力/图片限度）',
  inject: '注入面（未授权字段/路径/命令/原型）',
  lifecycle: '生命周期与预算（取消/提交/采用/回合）',
  evidence: '证据面（提交后写入/陈旧证据/partial/导出树）',
  facade: '呈现面（envelope/进度 stage/能力缺失）',
  redaction: '脱敏（路径/Key/data URL/源码全文）',
  presentation: '可见性（截断与状态字段恒存在）',
  advisory: '基线既有问题（不阻塞）',
  real: '真实能力面（模型/微信/多模态）',
  wiring: '接线自检（缺凭据/断网/图片缺失/微信缺失都必须如实失败，零上游调用）',
  guard: '验证器守卫（自检/清理/证据卫生）',
};

/** 已报缺陷台账：FAIL 用例与已上报 finding 的对应关系（不隐藏 FAIL，只做归属）。 */
const FINDINGS = [
  {
    id: 't2-F1',
    caseIds: ['T03'],
    severity: 'medium',
    file: 'desktop/agent-workspace/run-coordinator.cjs',
    line: 2122,
    problem: 'toolGetDiff 的 maxFiles=64 作用在含 unchanged 的全量 diff 上，真实 Base 137 文件时 64 项预算被未变更条目占满，变更页面在模型可见结果里消失。',
    requiredFix: '先按 added/modified/deleted 过滤（或变更项优先占预算）再截断，truncated/counts 保持如实，并补 >64 文件树回归用例。',
    status: 'fixed（0bea060 / t9）：用例 T03 现已 PASS，保留台账仅作历史记录',
  },
  {
    id: 't5-F1',
    caseIds: ['F02', 'F05'],
    severity: 'medium',
    file: 'desktop/agent-tools-ipc.cjs',
    line: 186,
    problem: 'assertProjectId 用的是 CODES.PROJECT_INVALID，而该模块的 CODES 表里只有 PROJECT_ID_INVALID（值 AGENT_PROJECT_INVALID）→ 常量取值为 undefined，所有走项目句柄校验的 IPC 失败信封都缺 code（只剩 message），UI 无法按码分支；仓库测试用同一个模块的 CODES 比较，undefined === undefined 恒真，因此这条缺陷不会被现有测试发现。',
    requiredFix: '把 desktop/agent-tools-ipc.cjs:186 改为 CODES.PROJECT_ID_INVALID（值 AGENT_PROJECT_INVALID），并在 test/agent-tools-ipc.test.cjs 里用字面量断言（如 AGENT_PROJECT_INVALID）覆盖每个通道的非法句柄分支；同时加一条静态检查（引用 CODES.X 必须已在表中声明）。',
    status: 'fixed（t11 / core-owner）：F02、F05 均已 PASS，保留记录仅作追溯',
  },
  {
    id: 't10-F1',
    caseIds: ['T05'],
    severity: 'medium',
    file: 'desktop/agent-workspace/run-coordinator.cjs',
    line: 1160,
    problem: '两出口只做到「文件数口径一致」：candidateFilesOf 用 sliceChangedDiff(changed, maxFiles, Infinity)（忽略 diffMaxBytes），toolGetDiff 用 sliceChangedDiff(changed, diffMaxFiles, diffMaxBytes)。实测 40 个 ~24KiB 变更文件时字节预算先撞线：getCandidateView().files=43 项、get_diff().files=24 项、filesTruncatedCount 也不同（0 / 19），UI 与模型看到的变更集不同——这是 t2-F1 想消除的「模型对变更失明」的残余形态。',
    requiredFix: '二选一并写进口径注释：1) 两出口共用同一次 sliceChangedDiff(changed, diffMaxFiles, diffMaxBytes)，视图也按字节截断并如实回报 filesTruncatedCount；或 2) 刻意让视图更全时，get_diff 必须显式区分截断原因（如 truncatedByBytes:true / omittedByBytes:N），UI 明示「模型仅看到前 N 项」。并补一条 >diffMaxBytes 的回归用例（本套件 T05 已就绪，修好即转 PASS）。',
    status: 'fixed（3694455 / t13）：T05 现已 PASS，两出口在字节预算下变更集一致',
  },
  {
    id: 't7-F1',
    caseIds: ['W01'],
    severity: 'medium',
    file: 'desktop/agent-runtime/workspace-runtime.cjs',
    line: 530,
    problem: '模型通道未接线（没有 credentials.chat）时，agent-runtime 把 modelChat 抛出的错误统一包成 AGENT_TXN_ABORTED + issues[model_call_failed]，而旧的 desktop/agent-workspace/direct-runtime.cjs 对同一种情况（DEEPSEEK_NOT_CONFIGURED / 未接线）是映射成 AGENT_RUNTIME_TOOL_MISSING。切到多轮 Runtime 后这个语义退化了：UI 拿到的码从「能力缺失，去配密钥」变成「事务失败」，无法据此引导用户配置密钥（现网 message 是「模型通道未接线（缺少 credentials.chat）」）',
    requiredFix: '在 workspace-runtime 的 modelChat 失败分支里区分能力缺失与真实事务失败：未接线 / DEEPSEEK_NOT_CONFIGURED / MODEL_REQUEST_INVALID(缺 key) → AGENT_RUNTIME_TOOL_MISSING（附 nextAction 指向配置密钥）；只有网络/超时/上游 5xx 才给 AGENT_TXN_ABORTED。并补一条「未配置密钥 → RUNTIME_TOOL_MISSING」的回归用例（本套件 W01 已就绪）',
  },
];

process.stdout.on('error', (error) => {
  if (error && error.code === 'EPIPE') process.exit(process.exitCode || 0);
});

function usage() {
  return [
    'E-ALL 独立验证器（scripts/e-all-verify）',
    '',
    '  node scripts/e-all-verify/run.cjs --mode offline|real [--only <组|面|用例id,逗号分隔>]',
    '                                    [--out <file>] [--log <file>] [--no-write] [--verbose]',
    '',
    '  组：' + PROBES.map((probe) => probe.GROUP).join(' / '),
    '  面：' + Object.keys(CATEGORY_LABEL).join(' / '),
    '',
    '  退出码：0=PASS（无 FAIL）/ 1=FAIL（有缺陷）/ 2=BLOCKED（能力缺失或用法错误）',
    '  --mode real 在无真实模型/微信能力时只会给 BLOCKED，不会用替身冒充真实链。',
  ].join('\n');
}

function parseArgs(argv) {
  const options = { mode: 'offline', only: [], write: true, verbose: false, out: null, log: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value) throw new Error(arg + ' 需要参数');
      index += 1;
      return value;
    };
    if (arg === '--mode') {
      const value = next();
      if (!MODES.includes(value)) throw new Error('--mode 只接受 ' + MODES.join('|'));
      options.mode = value;
      continue;
    }
    if (arg === '--only') {
      options.only.push(...next().split(',').map((item) => item.trim()).filter(Boolean));
      continue;
    }
    if (arg === '--out') { options.out = next(); continue; }
    if (arg === '--log') { options.log = next(); continue; }
    if (arg === '--no-write') { options.write = false; continue; }
    if (arg === '--verbose') { options.verbose = true; continue; }
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    throw new Error('未知参数：' + arg);
  }
  return options;
}

function categoryOf(id) {
  return CATEGORY_BY_PREFIX[String(id).charAt(0)] || 'other';
}

function allCases() {
  return PROBES.flatMap((probe) => probe.CASES.map((item) => ({
    ...item,
    group: item.group || probe.GROUP,
    category: categoryOf(item.id),
  })));
}

function selectCases(only, mode) {
  const all = allCases();
  const inMode = all.filter((item) => (mode === 'real' ? item.category === 'real' : item.category !== 'real'));
  if (only.length === 0) return { selected: inMode, unknown: [] };
  const knownTokens = new Set([
    ...PROBES.map((probe) => probe.GROUP),
    ...Object.keys(CATEGORY_LABEL),
    ...all.map((item) => item.id),
  ]);
  const unknown = only.filter((token) => !knownTokens.has(token));
  const selected = inMode.filter((item) => only.includes(item.group) || only.includes(item.category)
    || only.includes(item.id));
  return { selected, unknown };
}

function headCommit() {
  try {
    // eslint-disable-next-line global-require
    return require('node:child_process')
      .execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: fixture.REPO, encoding: 'utf8' }).trim();
  } catch (error) {
    return null;
  }
}

function pad(value, width) {
  const text = String(value === undefined || value === null ? '' : value);
  return text.length >= width ? text.slice(0, width) : text + ' '.repeat(width - text.length);
}

function actualOf(item) {
  if (item.status === harness.STATUS.PASS) return item.detail || '符合期望';
  return item.detail || '';
}

function printTable(cases) {
  console.log(pad('ID', 6) + pad('结论', 10) + pad('面', 14) + '用例 / 实际');
  console.log('-'.repeat(132));
  for (const item of cases) {
    const mark = item.knownFinding ? 'FAIL(known)' : item.status;
    console.log(pad(item.id, 6) + pad(mark, 10) + pad(item.category, 14) + item.title);
    const actual = actualOf(item);
    if (actual) console.log('      期望：' + item.expected);
    if (actual) console.log('      实际：' + actual);
  }
  console.log('-'.repeat(132));
}

/** 守卫：证据文件自身也必须脱敏（Key / data URL / 绝对路径 / 完整 prompt）。 */
function evidenceHygiene(text, label) {
  const problems = [];
  if (/sk-[A-Za-z0-9_-]{16,}/.test(text)) problems.push(label + ' 出现密钥形状（sk-…）');
  if (/data:image\/[a-z+]+;base64,/i.test(text)) problems.push(label + ' 出现图片 data URL');
  // 盘符路径要求分隔符后紧跟路径字符，避免把 JSON 转义（state:\"x\"）误判成 C:\
  if (/[A-Za-z]:[\\/](?![\\/"'])[\w$\u4e00-\u9fa5]/.test(text)) problems.push(label + ' 出现盘符绝对路径');
  if (/\\\\[\w$.-]+[\\/][\w$.-]+/.test(text)) problems.push(label + ' 出现 UNC 路径');
  if (text.includes('智能开店')) problems.push(label + ' 出现本机仓库绝对路径片段');
  if (/Bearer\s+[A-Za-z0-9._-]{12,}/.test(text)) problems.push(label + ' 出现 Bearer 令牌');
  return problems;
}

function guardCases() {
  const assertions = { wrongCodeThrows: false, acceptedThrows: false, equalThrows: false, leakThrows: false };
  const attempts = [
    () => harness.assertCode({ ok: false, code: 'AGENT_WRONG' }, 'AGENT_RIGHT', 'selfcheck'),
    () => harness.assertRejected({ ok: true, code: null }, ['AGENT_X'], 'selfcheck'),
    () => harness.assertEqual('a', 'b', 'selfcheck'),
    () => fixture.assertNoLeak({ message: 'C:\\tmp\\x' }, [], 'selfcheck'),
  ];
  const keys = Object.keys(assertions);
  attempts.forEach((attempt, index) => {
    try {
      attempt();
    } catch (error) {
      assertions[keys[index]] = true;
    }
  });
  const passed = Object.values(assertions).every(Boolean);
  return [
    {
      id: 'G01',
      group: 'guard',
      category: 'guard',
      title: '验证器自检：断言工具遇「码不对/未拒绝/值不等/泄漏」四种情况必须抛错（防静默通过）',
      expected: '四种失败路径都抛错',
      status: passed ? harness.STATUS.PASS : harness.STATUS.FAIL,
      detail: passed ? '断言工具在四种失败路径上都抛错（报告具备判据价值）' : '断言工具未能抛错：' + JSON.stringify(assertions),
      observed: assertions,
      durationMs: 0,
    },
    {
      id: 'G02',
      group: 'guard',
      category: 'guard',
      title: '临时工作区自清：运行结束后 os.tmpdir() 内不残留探针目录（仓库零数据写入）',
      expected: '没有未清理的 e-all-* 临时根',
      status: null,
      detail: null,
      observed: null,
      durationMs: 0,
    },
    {
      id: 'G03',
      group: 'guard',
      category: 'guard',
      title: '证据卫生：报告与原始日志本身不含 Key / data URL / 绝对路径 / 完整 prompt',
      expected: '报告与日志都不命中密钥、base64 图片、盘符或 UNC 路径',
      status: null,
      detail: null,
      observed: null,
      durationMs: 0,
    },
  ];
}

/** 证据里不出现本机绝对路径：仓库根 → <repo>，盘符路径 → <path>，其余反斜杠统一成正斜杠。 */
function sanitizeText(text) {
  return String(text)
    .split(fixture.REPO).join('<repo>')
    .split(fixture.REPO.split(path.sep).join('/')).join('<repo>')
    .replace(/[A-Za-z]:[\\/][^\s"',)]*/g, '<path>')
    .replace(/\\/g, '/');
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error('[e-all-verify] ' + error.message + '\n\n' + usage());
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  const { selected, unknown } = selectCases(options.only, options.mode);
  if (unknown.length > 0) {
    console.error('[e-all-verify] 未知的组/面/用例：' + unknown.join(', ') + '\n\n' + usage());
    return 2;
  }
  if (selected.length === 0) {
    console.error('[e-all-verify] 过滤后没有可执行用例：'
      + (options.only.join(',') || options.mode) + '\n\n' + usage());
    return 2;
  }

  const startedAt = new Date();
  const runner = harness.createRunner({ sanitize: sanitizeText });
  for (const item of allCases()) runner.define(item);

  const outFile = options.out
    ? (path.isAbsolute(options.out) ? options.out : path.join(fixture.REPO, options.out))
    : path.join(EVIDENCE_BASE, options.mode, 'run-report.json');
  const logFile = options.log
    ? (path.isAbsolute(options.log) ? options.log : path.join(fixture.REPO, options.log))
    : path.join(EVIDENCE_BASE, options.mode, 'raw.log');
  const summaryFile = path.join(path.dirname(outFile), 'SUMMARY.md');

  if (options.verbose) {
    console.log('[e-all-verify] mode=' + options.mode + ' 用例=' + selected.length + ' 面='
      + Array.from(new Set(selected.map((item) => item.category))).join(','));
  }

  let results;
  try {
    results = await runner.runSelected(selected, { mode: options.mode });
  } catch (error) {
    console.error('[e-all-verify] 运行失败：' + (error && error.stack ? error.stack : error));
    return 2;
  }

  const guards = guardCases();
  const leftovers = fixture.activeTempRoots();
  const cleanupGuard = guards.find((item) => item.id === 'G02');
  cleanupGuard.status = leftovers.length === 0 ? harness.STATUS.PASS : harness.STATUS.FAIL;
  cleanupGuard.detail = leftovers.length === 0 ? '无残留临时根（每个用例自清）' : '残留临时根：' + leftovers.length + ' 个';
  cleanupGuard.observed = { leftovers: leftovers.length };

  const logBase = path.relative(fixture.REPO, logFile).split(path.sep).join('/');
  const cases = results.concat(guards).map((item) => ({ ...item, logPath: logBase + '#' + item.id }));
  for (const item of cases) {
    const finding = FINDINGS.find((entry) => entry.caseIds.includes(item.id));
    item.knownFinding = item.status === harness.STATUS.FAIL && finding ? finding.id : null;
  }

  const counts = runner.countsOf(cases);
  const failUnregistered = cases.filter((item) => item.status === harness.STATUS.FAIL && !item.knownFinding).length;
  const failKnown = cases.filter((item) => item.status === harness.STATUS.FAIL && item.knownFinding).length;
  const exitCode = counts.FAIL > 0 ? 1 : (counts.BLOCKED > 0 ? 2 : 0);
  const verdict = exitCode === 0 ? 'PASS' : (exitCode === 1 ? 'FAIL' : 'BLOCKED');

  const report = {
    schemaVersion: 'e-all-verify-report.v2',
    kind: 'E-ALL 独立验证结果（scripts/e-all-verify，只读探针，非产品实现）',
    mode: options.mode,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    head: headCommit(),
    node: process.version,
    filters: options.only,
    categories: Array.from(new Set(cases.map((item) => item.category))).map((key) => ({
      key, label: CATEGORY_LABEL[key] || key, cases: cases.filter((item) => item.category === key).length,
    })),
    counts: { ...counts, failUnregistered, failKnown },
    verdict,
    exitCode,
    verdictNote: exitCode === 0
      ? '所有选中用例真实执行且无 FAIL。注意：离线模式只覆盖离线探测面，真实模型与微信运行时需 --mode real（t7）。'
      : (exitCode === 1
        ? '存在 FAIL：每条 FAIL 都是可复现的实现缺陷，已按 finding 报给 captain，由 core-owner 修；verifier 不代写实现。'
        : '存在 BLOCKED：能力缺失（无真实模型密钥 / 无微信 CLI / 环境不可用）；绝不以替身冒充真实结果。'),
    tempRoots: { policy: 'os.tmpdir() 内自建自清，仓库零数据写入', leftovers: leftovers.length },
    findings: FINDINGS,
    cases,
  };

  printTable(cases);
  console.log('统计：PASS=' + counts.PASS + ' FAIL=' + counts.FAIL + '（未登记 ' + failUnregistered
    + ' / 已报台账 ' + failKnown + '）BLOCKED=' + counts.BLOCKED + ' NOT_RUN=' + counts.NOT_RUN
    + ' 合计=' + counts.total);
  console.log('verdict=' + verdict + ' exitCode=' + exitCode);
  if (failKnown > 0) {
    console.log('\n已报缺陷（FAIL 如实保留，等修复后自动转 PASS）：');
    for (const item of cases.filter((entry) => entry.knownFinding)) {
      console.log('  ' + item.id + ' → ' + item.knownFinding + '：' + item.detail);
    }
  }
  if (failUnregistered > 0) {
    console.log('\n未登记 FAIL（需新开 finding）：');
    for (const item of cases.filter((entry) => entry.status === harness.STATUS.FAIL && !entry.knownFinding)) {
      console.log('  ' + item.id + '：' + item.detail);
    }
  }
  if (counts.BLOCKED > 0) {
    console.log('\nBLOCKED（能力缺失，非缺陷）：');
    for (const item of cases.filter((entry) => entry.status === harness.STATUS.BLOCKED)) {
      console.log('  ' + item.id + '：' + item.detail);
    }
  }

  if (options.write) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const body = JSON.stringify(report, null, 2) + '\n';
    const logLines = [
      '# E-ALL 原始日志（mode=' + options.mode + '）',
      '# 生成时间 ' + report.generatedAt + '｜head ' + report.head + '｜node ' + report.node,
      '# 每条用例的逐步骤断言；临时根已脱敏为 <tmp>，仓库根为 <repo>',
      '',
    ].concat(runner.logs.map((line) => sanitizeText(line)));
    const logBody = logLines.join('\n') + '\n';

    const hygiene = evidenceHygiene(body + logBody, '证据文件');
    const hygieneGuard = cases.find((item) => item.id === 'G03');
    hygieneGuard.status = hygiene.length === 0 ? harness.STATUS.PASS : harness.STATUS.FAIL;
    hygieneGuard.detail = hygiene.length === 0
      ? '报告与原始日志未命中 Key / data URL / 盘符或 UNC 路径 / 本机路径片段'
      : hygiene.join('；');
    hygieneGuard.observed = { problems: hygiene };

    const finalCounts = runner.countsOf(cases);
    report.counts = { ...finalCounts, failUnregistered, failKnown };
    const finalExit = finalCounts.FAIL > 0 ? 1 : (finalCounts.BLOCKED > 0 ? 2 : 0);
    report.exitCode = finalExit;
    report.verdict = finalExit === 0 ? 'PASS' : (finalExit === 1 ? 'FAIL' : 'BLOCKED');
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
    fs.writeFileSync(logFile, logBody, 'utf8');

    const summary = [
      '# E-ALL 独立验证摘要（mode=' + options.mode + '）',
      '',
      '* 生成时间：' + report.generatedAt,
      '* 被测提交：`' + report.head + '`｜node ' + report.node + '｜耗时 ' + report.durationMs + 'ms',
      '* 结论：**' + report.verdict + '**（PASS=' + finalCounts.PASS + ' / FAIL=' + finalCounts.FAIL
        + ' / BLOCKED=' + finalCounts.BLOCKED + ' / NOT_RUN=' + finalCounts.NOT_RUN + '，退出码 ' + finalExit + '）',
      '* 原始日志：`' + logBase + '`｜机器可读报告：`' + path.basename(outFile) + '`',
      '',
      '| 用例 | 面 | 期望 | 实际 | 结论 | 日志 |',
      '| --- | --- | --- | --- | --- | --- |',
    ].concat(cases.map((item) => '| ' + item.id + ' | ' + item.category + ' | '
      + String(item.expected || '').replace(/\|/g, '\\|') + ' | '
      + String(actualOf(item) || '').replace(/\|/g, '\\|').replace(/\n/g, ' ') + ' | '
      + (item.knownFinding ? 'FAIL（已报 ' + item.knownFinding + '）' : item.status) + ' | `'
      + item.logPath + '` |'));
    fs.writeFileSync(summaryFile, summary.join('\n') + '\n', 'utf8');

    console.log('\n报告：' + path.relative(fixture.REPO, outFile));
    console.log('摘要：' + path.relative(fixture.REPO, summaryFile));
    console.log('原始日志：' + path.relative(fixture.REPO, logFile));
    console.log('最终统计（含证据卫生守卫 G03）：PASS=' + finalCounts.PASS + ' FAIL=' + finalCounts.FAIL
      + ' BLOCKED=' + finalCounts.BLOCKED + ' NOT_RUN=' + finalCounts.NOT_RUN
      + ' 合计=' + finalCounts.total + ' verdict=' + report.verdict + ' exitCode=' + finalExit);
    if (hygiene.length > 0) {
      console.log('\n证据卫生 FAIL：');
      for (const problem of hygiene) console.log('  ' + problem);
    }
    return finalExit;
  }

  return exitCode;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error('[e-all-verify] 未捕获错误：' + (error && error.stack ? error.stack : error));
    process.exitCode = 2;
  });
}

module.exports = { main, selectCases, allCases, CATEGORY_LABEL, FINDINGS };
