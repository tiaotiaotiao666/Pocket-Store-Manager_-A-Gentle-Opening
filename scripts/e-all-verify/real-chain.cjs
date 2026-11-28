#!/usr/bin/env node
'use strict';

/**
 * 输出兜底：本脚本常在 Electron 主进程里跑，而控制台可能是会被关闭的管道（后台作业取消、
 * 父 shell 退出）。管道断开后 `console.log` 的写入错误是**流上的异步 error 事件**，try/catch
 * 抓不到；Electron 又会把未捕获异常变成模态对话框并挂住进程（看起来像“一直弹窗”）。
 * 所以先接管流错误，让脚本照常跑完并退出；人读结论同时写在 --out 目录里。
 */
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

/** 兜底日志：只写 trace 文件（TRACE_FILE 可能还没设好，那就什么也不写）。 */
function traceRaw(stage, detail) {
  if (!TRACE_FILE) return;
  try {
    fs.appendFileSync(TRACE_FILE, new Date().toISOString() + ' ' + stage
      + (detail === undefined ? '' : ' ' + JSON.stringify(detail)) + '\n');
  } catch (error) { /* 忽略 */ }
}

/**
 * 未捕获异常/未处理的 Promise 拒绝：落 trace 并退出，绝不在 Electron 里弹框挂住。
 * 判定仍然只看 --out 目录里的证据，这里只负责「别卡死」。
 */
process.on('uncaughtException', (error) => {
  traceRaw('uncaught', { message: String((error && error.message) || error).slice(0, 300) });
  process.exitCode = 1;
  try {
    const electron = require('electron');
    if (electron && electron.app && typeof electron.app.exit === 'function') electron.app.exit(1);
  } catch (inner) { /* 普通 node 宿主 */ }
  setTimeout(() => process.exit(1), 50);
});
process.on('unhandledRejection', (reason) => {
  traceRaw('unhandled-rejection', { message: String((reason && reason.message) || reason).slice(0, 300) });
});

/**
 * E4 真实链入口（t7）。两种模式，**证据里严格区分**：
 *
 *   node scripts/e-all-verify/real-chain.cjs --wiring-selftest
 *     零上游调用：用桩模型（stub）把整条产品路径跑通——IPC facade → Coordinator → 真 Runtime
 *     → 工具循环 → 真 check 注册表 → submit/adopt/undo/redo/export。产物标 `stub-wiring`，
 *     **绝不当成真实链证据**。
 *
 *   electron node_modules/electron/dist/electron.exe scripts/e-all-verify/real-chain.cjs --chain
 *     真实上游：createModelCredentials（safeStorage 解密真实 keyStore）+ 真模型 + 真工具循环。
 *     预算上限 24（含重试），每次调用先记账；证据标 `real-chain`。
 *
 * 密钥处理：只在进程内由 safeStorage 解出并交给产品凭据层；不打印、不落盘、不入证据。
 * 证据里只写「keyStore 已配置」这类布尔与 OCR 无关的长度信息。
 */

const fs = require('node:fs');
const path = require('node:path');

const { REPO, createRealWiring, sha256File } = require('./lib/real-wiring.cjs');

const REFERENCE_IMAGE = path.join(REPO, 'docs', 'evidence', 'm7', 'wechat', 'classic-noblock-menu.png');
const DEFAULT_OUT_DIR = path.join(REPO, 'docs', 'evidence', 'e-all', 'real');
/**
 * 证据输出目录：默认写仓库内的 `docs/evidence/e-all/real`；
 * `--out <dir>` 可改写到证据仓外（例如 `.tmp/loop/rounds/<round>/evidence/real`）。
 * 这是「在最终 head 上复跑真实链、又不弄脏最终树」的受控出口 —— 只换落盘位置，
 * 不改任何判定逻辑，也不接受模型/渲染进程提供的路径（只来自命令行）。
 */
let OUT_DIR = DEFAULT_OUT_DIR;

/** 开发态 AppID 的唯一合法来源：环境变量 WX_DEV_APPID，或仓库里**已经存在**的 dev 工程配置。 */
const DEV_APPID_CONFIGS = Object.freeze([
  'templates/mini-program/project.config.json',
  'templates/base/ordering-base/1.0.0/src/project.config.json',
  'templates/base/ordering-base/1.0.0/wechat/project.config.json',
  'miniprogram/project.config.json',
]);
const APPID_RE = /^wx[0-9a-f]{16}$/;

function maskAppidValue(value) {
  const text = String(value || '');
  return text.length > 10 ? text.slice(0, 4) + '****' + text.slice(-6) : '';
}

/**
 * 解析开发态 AppID。**只读既有事实**：环境变量优先，其次仓库里已有的 dev 工程配置；
 * 找不到就如实返回 ok:false（调用方据此保持 fail-closed），绝不硬编码第三处。
 */
function resolveDevAppid() {
  const fromEnv = String(process.env.WX_DEV_APPID || '').trim().toLowerCase();
  if (APPID_RE.test(fromEnv)) {
    return { ok: true, source: 'env:WX_DEV_APPID', appid: fromEnv, masked: maskAppidValue(fromEnv) };
  }
  const tried = [`env:WX_DEV_APPID（${fromEnv ? '格式非法：' + maskAppidValue(fromEnv) : '未设置'}）`];
  for (const relative of DEV_APPID_CONFIGS) {
    const filePath = path.join(REPO, relative);
    if (!fs.existsSync(filePath)) { tried.push(relative + '（不存在）'); continue; }
    try {
      const config = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const appid = String(config.appid || '').trim().toLowerCase();
      if (APPID_RE.test(appid)) {
        return { ok: true, source: relative, appid, masked: maskAppidValue(appid) };
      }
      tried.push(relative + '（appid=' + (appid ? maskAppidValue(appid) : '空') + '，不是 wx 开发号）');
    } catch (error) {
      tried.push(relative + '（解析失败）');
    }
  }
  return { ok: false, tried };
}
const IDEA = '商品图更大、价格更突出、卡片圆角更柔和，保留分类与加购逻辑';
const BUDGET_LIMIT = 24;

/**
 * 被测提交 sha：**直接读 .git 目录**，不 spawn 子进程
 * （Electron 主进程里 spawn + 捕获 stdout 会被环境策略挡住甚至挂住）。
 */
function headCommitFromGitDir() {
  try {
    let gitDir = path.join(REPO, '.git');
    if (fs.existsSync(gitDir) && fs.statSync(gitDir).isFile()) {
      const pointer = fs.readFileSync(gitDir, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/.exec(pointer);
      if (match) gitDir = path.resolve(REPO, match[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref:')) return head.slice(0, 40);
    const ref = head.slice(4).trim();
    for (const candidate of [
      path.join(gitDir, ref),
      path.join(gitDir, '..', ref),
      path.join(gitDir, '..', '..', ref),
    ]) {
      if (fs.existsSync(candidate)) return fs.readFileSync(candidate, 'utf8').trim().slice(0, 40);
    }
    const packed = path.join(gitDir, 'packed-refs');
    if (fs.existsSync(packed)) {
      for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length === 2 && parts[1] === ref) return parts[0].slice(0, 40);
      }
    }
    return null;
  } catch (error) {
    return null;
  }
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 硬trace：把关键步骤**同步**追加到文件，避免 Electron 主进程 stdout 被缓冲导致「跑着但看不见」。
 * 只记步骤名与布尔/数字，不记请求体、不记密钥、不记绝对路径。
 */
let TRACE_FILE = null;
function trace(stage, detail) {
  const line = nowIso() + ' ' + stage + (detail === undefined ? '' : ' ' + JSON.stringify(detail));
  if (TRACE_FILE) {
    try {
      fs.appendFileSync(TRACE_FILE, line + '\n');
    } catch (error) {
      /* trace 失败不影响主流程 */
    }
  }
  try {
    console.log('[trace] ' + line);
  } catch (error) {
    /* 忽略 EPIPE */
  }
}

/** 递归复制目录（只用 fs，不 spawn；失败抛给调用方）。 */
function copyTree(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function fileDigestOf(file) {
  if (!fs.existsSync(file)) return null;
  const buffer = fs.readFileSync(file);
  return { bytes: buffer.length, sha256: sha256File(file) };
}

function parseArgs(argv) {
  const options = { mode: null, budget: BUDGET_LIMIT, keepData: false, verbose: false, outDir: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--wiring-selftest') { options.mode = 'stub-wiring'; continue; }
    if (arg === '--chain') { options.mode = 'real-chain'; continue; }
    if (arg === '--vision-only') { options.mode = 'real-vision'; continue; }
    if (arg === '--budget') { options.budget = Number(argv[index + 1]); index += 1; continue; }
    if (arg === '--out') { options.outDir = argv[index + 1] || null; index += 1; continue; }
    if (arg === '--keep-data') { options.keepData = true; continue; }
    if (arg === '--verbose') { options.verbose = true; continue; }
    if (arg === '--help' || arg === '-h') { options.mode = 'help'; continue; }
  }
  return options;
}

/** 桩模型：只用于接线自检（零上游）。在 Base 真源上做最小合法改动，让四检查有真实可过的机会。 */
function createStubChat() {
  const baseRoot = path.join(REPO, 'templates', 'base', 'ordering-base', '1.0.0', 'src');
  const readBase = (relative) => {
    const file = path.join(baseRoot, relative);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const goodChanges = () => [
    {
      path: 'pages/menu/index.wxss',
      content: readBase('pages/menu/index.wxss') + '\n/* 接线自检：商品图更大、价格更突出 */\n.menu-page { padding-top: 4rpx; }\n',
    },
    {
      path: 'components/product-card/index.wxss',
      content: readBase('components/product-card/index.wxss') + '\n/* 接线自检：卡片圆角更柔和 */\n.card { border-radius: 16rpx; }\n',
    },
    {
      // 修复注入的坏 index.json（真实模型会自己决定怎么修；桩只会照 Base 还原）
      path: 'pages/menu/index.json',
      content: readBase('pages/menu/index.json'),
    },
  ];
  let calls = 0;
  return async () => {
    calls += 1;
    // 奇数调用：写文件；偶数调用：收尾（让一轮工具循环自然结束）
    if (calls % 2 === 1) {
      return {
        model: 'stub-wiring',
        finishReason: 'tool_calls',
        content: '',
        toolCalls: [{
          id: 'call_' + calls,
          name: 'write_files',
          arguments: JSON.stringify({ changes: goodChanges() }),
        }],
      };
    }
    return { model: 'stub-wiring', finishReason: 'stop', content: '已按设想调整页面与商品卡样式。', toolCalls: [] };
  };
}

function describeContext(real) {
  const { coordinator, directRuntime, modelChat } = real;
  return {
    coordinatorWired: Boolean(coordinator && typeof coordinator.invokeTool === 'function'),
    runtime: directRuntime.describe ? directRuntime.describe() : null,
    modelChat: modelChat.describe ? modelChat.describe() : null,
  };
}

/**
 * 变更清单取证（captain 要求）：把候选视图列出的**每一个**变更文件的完整相对路径、
 * 改动类型、以及「是否落在编辑策略范围内」记清楚。
 * 判断依据用产品自己的 readTargetFiles / productCardComponent（describe().editor），
 * 不自己编允许清单；命中范围外 → 说明 runtime 侧没有路径白名单，属策略问题。
 */
function changeInventory(files, describe) {
  const editor = (describe && describe.editor) || {};
  const allowedPrefixes = ['pages/', 'components/'];
  const readTargets = Array.isArray(editor.readTargetFiles) ? editor.readTargetFiles : [];
  return (Array.isArray(files) ? files : []).map((item) => {
    const path = String((item && (item.path || item.file || item.relative)) || '');
    const area = /^pages\//.test(path) ? 'page' : (/^components\//.test(path) ? 'component' : 'other');
    return {
      path,
      status: (item && (item.status || item.changeType)) || null,
      addedLines: item && typeof item.addedLines === 'number' ? item.addedLines : null,
      removedLines: item && typeof item.removedLines === 'number' ? item.removedLines : null,
      area,
      inEditorScope: allowedPrefixes.some((prefix) => path.startsWith(prefix)),
      isDeclaredReadTarget: readTargets.includes(path),
    };
  });
}

async function scenario(real, options) {
  const steps = [];
  const observations = [];
  const notDone = [];
  const record = (step, ok, extra) => {
    steps.push({ step, ok: ok === true, at: nowIso(), ...(extra || {}) });
    if (options.verbose) console.log('[step] ' + step + ' → ' + (ok === true ? 'ok' : 'fail') + (extra && extra.code ? ' (' + extra.code + ')' : ''));
    return ok === true;
  };

  real.initProject();
  const image = real.attachReferenceImage(REFERENCE_IMAGE);
  record('input: 参考图登记为项目资产', image.bytes === fs.statSync(REFERENCE_IMAGE).size, {
    assetId: image.assetId, bytes: image.bytes, sha256: image.sha256,
  });

  // 1) 产品真实入口：agent:run-turn（startRun + invokeDirect，带参考图）
  real.budget.aboutTo('turn1: 参考图 + 首轮编辑（视觉最小确认）');
  const runTurn = await real.ipc.invoke('agent:run-turn', {
    projectId: real.projectId,
    targetPage: 'menu',
    utterance: IDEA,
    imageAssetIds: [image.assetId],
  });
  real.budget.setPurpose('turn1: 参考图 + 首轮编辑（视觉最小确认）');
  record('agent:run-turn（真实入口，带参考图）', runTurn && runTurn.ok === true, {
    ok: Boolean(runTurn && runTurn.ok), code: runTurn && runTurn.code, message: runTurn && runTurn.message,
    data: runTurn && runTurn.data ? {
      status: runTurn.data.status,
      multimodal: runTurn.data.multimodal,
      modelCalls: runTurn.data.modelCalls,
      images: runTurn.data.images,
    } : null,
  });

  const ctx = {
    projectId: real.projectId,
    runId: runTurn && runTurn.data && runTurn.data.runId,
    turnId: runTurn && runTurn.data && runTurn.data.turnId,
    attemptId: runTurn && runTurn.data && runTurn.data.attemptId,
  };
  if (!ctx.runId) {
    const state = real.coordinator.listRuns ? null : null;
    return { steps, ctx, aborted: 'run-turn 未给出 runId', state };
  }

  // 2) 候选视图：改了哪些文件、revision/treeDigest、四检查状态
  const view = await real.ipc.invoke('agent:get-candidate-view', ctx);
  const files = (view && view.data && Array.isArray(view.data.files)) ? view.data.files : [];
  record('get-candidate-view：有真实变更', files.length > 0, {
    files: files.slice(0, 12),
    revision: view && view.data && view.data.revision,
    filesTruncated: view && view.data && view.data.filesTruncated,
  });

  // 3) 四检查（走 Coordinator 的 run_check 工具：attempt 级检查只能由平台派生 root 触发）
  const runChecks = async (label, expect) => {
    const want = expect === 'any-fail' ? 'any-fail' : 'all-pass';
    const results = [];
    for (const checkId of ['source.check', 'composer.dry-run', 'mini.check', 'output.consistency']) {
      // eslint-disable-next-line no-await-in-loop
      const result = await real.coordinator.invokeTool({ ...ctx, tool: 'run_check', args: { checkId } });
      results.push({
        checkId,
        ok: Boolean(result && result.ok),
        code: result && result.code,
        status: result && result.data && result.data.status,
        issues: result && result.data && Array.isArray(result.data.issues) ? result.data.issues.slice(0, 3) : undefined,
      });
    }
    const allPass = results.length === 4 && results.every((item) => item.status === 'PASS');
    record(label, want === 'all-pass' ? allPass : results.some((item) => item.status === 'FAIL'), { checks: results });
    return results;
  };
  const checksRound1 = await runChecks('四检查真实执行（run_check 工具，绑定当前 attempt/treeDigest）');

  // 场景 2 的真实命中判定：页面外壳与**商品卡组件**分开看（如实记录，不代补、不改 prompt 重跑）。
  const runResult = (runTurn && runTurn.data && runTurn.data.run) || {};
  const pathOf = (item) => String((item && (item.path || item.file || item.relative)) || '');
  const pageFiles = files.map(pathOf).filter((item) => /^pages\/menu\//.test(item));
  const componentFiles = files.map(pathOf).filter((item) => /^components\/product-card\//.test(item));
  const describeNow = (typeof real.directRuntime.describe === 'function' ? real.directRuntime.describe() : {}) || {};
  observations.push({
    id: 'scene2-change-hit',
    pageFiles,
    componentFiles,
    componentHit: componentFiles.length > 0,
    componentImpact: runResult.componentImpact || null,
    requiresComponentChangeForCardVisual: Boolean(describeNow.editor && describeNow.editor.requiresComponentChangeForCardVisual),
    inventory: changeInventory(files, describeNow),
    outsideEditorScope: changeInventory(files, describeNow).filter((item) => !item.inEditorScope),
    note: '真实模型是否命中组件按真实变更记录；未命中就如实写「真实模型未命中组件」，不代补、不改 prompt 重跑',
  });
  record('场景2 首轮真实变更：页面 ' + pageFiles.length + ' 个 / 商品卡组件 ' + componentFiles.length + ' 个',
    pageFiles.length > 0, { pageFiles, componentFiles, componentImpact: runResult.componentImpact || null });

  // 4) issue→repair：首轮全 PASS 时做**受控注入**（标 injected），再让模型真实修复；
  //    首轮已有真实失败则直接按真实失败修（不注入）。
  const allPass = checksRound1.every((item) => item.status === 'PASS');
  const attemptDir = real.attemptDirOf(ctx);
  const injected = { injected: false, path: 'pages/menu/index.json' };
  if (allPass) {
    // 受控注入：仍走产品写入通道（write_files 工具），只是内容由验证器准备 → 必须标 injected。
    const write = await real.coordinator.invokeTool({
      ...ctx,
      tool: 'write_files',
      args: { changes: [{ path: injected.path, content: '{\n  "usingComponents": {\n    "probe-broken": "../../components/probe-broken/index"\n  }\n' }] },
    });
    injected.injected = true;
    injected.via = 'write_files 工具（内容由验证器准备：故意写坏的 index.json，引用不存在的组件且 JSON 不完整）';
    injected.writeOk = Boolean(write && write.ok);
    injected.reason = '首轮四检查全 PASS，按验收要求受控注入坏文件触发真实 issue';
    const brokenRound = await runChecks('注入坏文件后检查（应出现真实 FAIL，标 injected）', 'any-fail');
    injected.observedStatuses = brokenRound.map((item) => item.checkId + '=' + item.status);
    if (!brokenRound.some((item) => item.status === 'FAIL')) {
      steps.push({
        step: '注入后未出现真实 FAIL（注入无效，需换更强的注入）',
        ok: false,
        at: nowIso(),
        injected: true,
        observedStatuses: injected.observedStatuses,
      });
    }
  }
  const beforeRepair = (await real.ipc.invoke('agent:get-attempt', ctx)).data || {};
  // 场景 3 的 issue 来源：优先真实失败；首轮全 PASS 才受控注入（标 injected）。
  // 首轮真实模型没命中商品卡组件时，这条**平台校验结论**作为 issue 回灌——这是产品既有的
  // 「至多一次定向修复」机制（issue-driven repair），不是验证器自造的新路径。
  const repairIssues = [];
  if (injected.injected) {
    repairIssues.push('source.check：pages/menu/index.json 引用了不存在的组件且 JSON 不完整，请修复该文件');
  }
  if (componentFiles.length === 0) {
    repairIssues.push('平台校验：商品卡视觉改动（商品图更大/价格更突出/卡片圆角更柔和）应落在 components/product-card/**，首轮未命中');
  }
  const repairUtterance = repairIssues.length > 0
    ? '平台校验发现以下问题，请定向修复：' + repairIssues.join('；') + '。保留分类与加购逻辑。'
    : '请按设想继续完善：商品图更大、价格更突出、卡片圆角更柔和，保留分类与加购逻辑。';
  observations.push({
    id: 'scene3-issue-source',
    issueSource: injected.injected ? 'injected（受控注入，内容由验证器准备）' : 'natural（真实失败）',
    issueDrivenRepair: true,
    issues: repairIssues,
    note: 'issue-driven repair 是产品真实机制；injected 只表示注入动作由验证器发起，二者措辞必须分开',
  });
  real.budget.aboutTo('turn2: issue→repair 真实修复');
  const repairedTurn = await real.ipc.invoke('agent:continue-turn', { ...ctx, utterance: repairUtterance });
  real.budget.setPurpose('turn2: issue→repair 真实修复');
  record('agent:continue-turn（issue→repair）', repairedTurn && repairedTurn.ok === true, {
    ok: Boolean(repairedTurn && repairedTurn.ok), code: repairedTurn && repairedTurn.code,
    revisionBefore: beforeRepair.revision, treeDigestBefore: String(beforeRepair.treeDigest || '').slice(0, 24),
    revisionAfter: repairedTurn && repairedTurn.data && repairedTurn.data.revision,
    treeDigestAfter: repairedTurn && repairedTurn.data && String(repairedTurn.data.treeDigest || '').slice(0, 24),
    invalidatedChecks: repairedTurn && repairedTurn.data && repairedTurn.data.invalidatedChecks,
  });
  await runChecks('修复后四检查重新 PASS（绑定新 treeDigest）');

  // 场景 3 收尾：修复后是否命中组件，如实记录（未命中不代补、不手工改候选树）。
  const afterRepairView = await real.ipc.invoke('agent:get-candidate-view', ctx);
  const afterFiles = (afterRepairView && afterRepairView.data && Array.isArray(afterRepairView.data.files))
    ? afterRepairView.data.files.map(pathOf) : [];
  const componentFilesAfter = afterFiles.filter((item) => /^components\/product-card\//.test(item));
  const inventoryAfter = changeInventory((afterRepairView && afterRepairView.data && afterRepairView.data.files) || [], describeNow);
  observations.push({
    id: 'scene3-component-after-repair',
    componentFiles: componentFilesAfter,
    componentHit: componentFilesAfter.length > 0,
    pageFiles: afterFiles.filter((item) => /^pages\/menu\//.test(item)),
    changeCount: afterFiles.length,
    inventory: inventoryAfter,
    outsideEditorScope: inventoryAfter.filter((item) => !item.inEditorScope),
  });
  if (componentFilesAfter.length === 0) {
    notDone.push('场景3 修复后仍未命中 components/product-card（如实记录，未代补、未手工改候选树）');
  }

  // 4) 提交 → partial 未确认拒绝 → 确认采用
  const submitted = await real.ipc.invoke('agent:submit-candidate', { ...ctx, targetPage: 'menu' });
  record('submit-candidate', submitted && submitted.ok === true, {
    ok: Boolean(submitted && submitted.ok), code: submitted && submitted.code,
    partial: submitted && submitted.data && submitted.data.partial,
    revision: submitted && submitted.data && submitted.data.revision,
    treeDigest: submitted && submitted.data && String(submitted.data.treeDigest || '').slice(0, 24),
    exportTreeDigest: submitted && submitted.data && String(submitted.data.exportTreeDigest || '').slice(0, 24),
  });

  // 4.1) E-CLOSE P1：微信真机验证必须落在 **submit 之后、adopt 之前**。
  //      走产品真实工具面（Coordinator 的 verify_wechat）：平台自己派生导出树、把证据落进
  //      attempt/verification，adopt 读到的 runtime 证据就是这一次真跑的结果。
  let wechat = null;
  if (options.wechat === true) {
    const devAppid = resolveDevAppid();
    const wechatStarted = Date.now();
    let tool = null;
    try {
      tool = await real.coordinator.invokeTool({
        ...ctx,
        tool: 'verify_wechat',
        args: devAppid.ok ? { appId: devAppid.appid } : {},
      });
    } catch (error) {
      tool = { ok: false, code: 'WECHAT_TOOL_THREW', message: String((error && error.message) || error) };
    }
    const data = (tool && tool.data) || {};
    wechat = {
      kind: 'wechat-runtime',
      path: 'Coordinator.invokeTool(verify_wechat) → checks.verifyWechat → dispatcher → scripts/wechat-devtools-run.cjs',
      durationMs: Date.now() - wechatStarted,
      ok: Boolean(tool && tool.ok),
      code: (tool && tool.code) || null,
      message: (tool && tool.message) || null,
      status: data.status || (tool && tool.ok === false ? 'BLOCKED' : 'NOT_RUN'),
      subjectKind: data.subjectKind || null,
      pages: typeof data.pages === 'number' ? data.pages : 0,
      interactions: typeof data.interactions === 'number' ? data.interactions : 0,
      screenshots: typeof data.screenshots === 'number' ? data.screenshots : 0,
      evidenceRelative: data.evidenceRelative || null,
      issues: Array.isArray(data.issues) ? data.issues.slice(0, 5) : [],
      appid: devAppid.ok
        ? {
          source: devAppid.source,
          masked: devAppid.masked,
          sha256: require('node:crypto').createHash('sha256').update(devAppid.appid, 'utf8').digest('hex'),
        }
        : { source: null, masked: '', missingSources: devAppid.tried },
    };
    record('微信真实运行验证（submit 之后、adopt 之前，走 verify_wechat 产品工具）', wechat.status === 'PASS', {
      status: wechat.status, code: wechat.code, pages: wechat.pages,
      interactions: wechat.interactions, screenshots: wechat.screenshots,
      evidenceRelative: wechat.evidenceRelative, appidMasked: wechat.appid.masked,
      issue: wechat.issues[0] ? wechat.issues[0].code + '：' + wechat.issues[0].message : null,
    });
    if (wechat.status !== 'PASS') {
      notDone.push('微信运行时验证未通过（' + wechat.status + '）：'
        + (wechat.message || (wechat.issues[0] && wechat.issues[0].message) || '见 attempt 证据')
        + ' → E 总体只能是开发态 PARTIAL');
    }
    // 证据目录拷到本轮证据盘（attempt 在临时 userData 里，dispose 后就没了）。
    try {
      const runtimeDir = path.join(attemptDir, 'verification', 'runtime');
      const target = path.join(OUT_DIR, 'wechat-evidence');
      if (fs.existsSync(runtimeDir)) {
        copyTree(runtimeDir, target);
        wechat.evidenceCopy = path.relative(REPO, target).split(path.sep).join('/');
      }
    } catch (error) {
      wechat.evidenceCopy = null;
    }
  }
  const wechatPass = Boolean(wechat && wechat.status === 'PASS');

  const refused = await real.ipc.invoke('agent:adopt-attempt', { ...ctx, targetPage: 'menu' });
  if (wechatPass) {
    // TASK：微信 PASS 不得强制 partial —— 运行时证据已 PASS 时 adopt 不应再要确认。
    record('微信 PASS → adopt 不再要求 partialConfirmed', Boolean(refused && refused.ok === true), {
      ok: Boolean(refused && refused.ok), code: refused && refused.code,
    });
  } else {
    record('未确认 partial 必须被拒', Boolean(refused && refused.ok === false && refused.code === 'AGENT_PARTIAL_CONFIRM_REQUIRED'), {
      code: refused && refused.code, nextAction: refused && refused.nextAction,
    });
  }

  const adopted = (wechatPass && refused && refused.ok === true)
    ? refused
    : await real.ipc.invoke('agent:adopt-attempt', { ...ctx, targetPage: 'menu', partialConfirmed: true });
  record('确认后 adopt', adopted && adopted.ok === true, {
    ok: Boolean(adopted && adopted.ok), code: adopted && adopted.code,
    adoptedVersionId: adopted && adopted.data && adopted.data.adoptedVersionId,
    exportTreeDigest: adopted && adopted.data && String(adopted.data.exportTreeDigest || '').slice(0, 24),
  });

  // 5) undo / redo / 重开 / 导出同源
  const versions = await real.ipc.invoke('agent:versions', { projectId: real.projectId });
  record('agent:versions 可读', versions && versions.ok === true, { currentVersionId: versions && versions.data && versions.data.currentVersionId });
  const undone = await real.ipc.invoke('agent:undo', { projectId: real.projectId });
  record('agent:undo', undone && undone.ok === true, { code: undone && undone.code, currentVersionId: undone && undone.data && undone.data.currentVersionId });
  const redone = await real.ipc.invoke('agent:redo', { projectId: real.projectId });
  record('agent:redo', redone && redone.ok === true, { code: redone && redone.code, currentVersionId: redone && redone.data && redone.data.currentVersionId });

  const attemptState = await real.ipc.invoke('agent:get-attempt', ctx);
  const stateData = (attemptState && attemptState.data) || {};
  record('get-attempt 暴露导出摘要', typeof stateData.exportTreeDigest === 'string' && stateData.exportTreeDigest.length > 0, {
    status: stateData.status,
    exportRelative: stateData.exportRelative,
    exportTreeDigest: String(stateData.exportTreeDigest || '').slice(0, 24),
    treeDigest: String(stateData.treeDigest || '').slice(0, 24),
  });

  // 6) 导出同源：**自己**按同一 treeSha256 口径在磁盘上重算导出树摘要，和落盘值逐字比对。
  const exportRoot = path.join(attemptDir, stateData.exportRelative || 'verification/dry-run');
  const composerDigest = require(path.join(REPO, 'scripts', 'composer', 'digest.cjs'));
  const recomputed = fs.existsSync(exportRoot)
    ? composerDigest.treeSha256(exportRoot, { exclude: ['composition.lock.json', 'generation-report.json', '生成报告.md'] })
    : null;
  const naive = fs.existsSync(exportRoot) ? composerDigest.treeSha256(exportRoot, { exclude: [] }) : null;
  record('导出摘要同源（独立重算 === 落盘值，且排除清单真实生效）',
    Boolean(recomputed) && recomputed === stateData.exportTreeDigest && recomputed !== naive, {
      recomputed: String(recomputed || '').slice(0, 24),
      persisted: String(stateData.exportTreeDigest || '').slice(0, 24),
      naiveDiffers: recomputed !== naive,
      adoptedVersionId: adopted && adopted.data && adopted.data.adoptedVersionId,
    });

  return {
    steps, ctx, image,
    injected,
    wechat,
    exportRoot,
    checks: checksRound1,
    view: files.slice(0, 20),
    revisionAfter: view && view.data && view.data.revision,
    submitted: submitted && submitted.data ? {
      partial: submitted.data.partial,
      revision: submitted.data.revision,
      treeDigest: submitted.data.treeDigest,
      exportTreeDigest: submitted.data.exportTreeDigest,
    } : null,
    adopted: adopted && adopted.data ? {
      adoptedVersionId: adopted.data.adoptedVersionId,
      previousVersionId: adopted.data.previousVersionId,
      exportTreeDigest: adopted.data.exportTreeDigest,
    } : null,
    attemptState: {
      status: stateData.status,
      exportRelative: stateData.exportRelative || null,
      exportTreeDigest: stateData.exportTreeDigest || null,
      treeDigest: stateData.treeDigest || null,
    },
    observations,
    notDone,
  };
}

/**
 * 微信运行时判定（零上游，只本地进程）。**只有真的产出截图与交互结果才可能 PASS**；
 * 任何一步失败/缺失 → BLOCKED（附真实错误），绝不拿 React 预览截图冒充。
 */
async function runWechat(exportRoot, options) {
  const cliCandidates = [
    'E:\\微信web开发者工具\\cli.bat',
    path.join(process.env.LOCALAPPDATA || '', '微信web开发者工具', 'cli.bat'),
  ].filter(Boolean);
  const cli = cliCandidates.find((item) => fs.existsSync(item)) || null;
  const runner = path.join(REPO, 'scripts', 'wechat-devtools-run.cjs');
  const result = {
    kind: 'wechat-runtime',
    cli: cli ? path.basename(cli) : null,
    runner: fs.existsSync(runner),
    status: 'BLOCKED',
    reason: null,
    evidence: null,
    shots: [],
  };
  if (!cli) { result.reason = '未找到微信开发者工具 CLI（cli.bat）'; return result; }
  if (!fs.existsSync(runner)) { result.reason = '缺少 scripts/wechat-devtools-run.cjs'; return result; }
  if (!exportRoot || !fs.existsSync(exportRoot)) { result.reason = '导出工程目录不存在（没有可验证的导出树）'; return result; }

  const shotsDir = path.join(OUT_DIR, 'wechat-shots', 'candidate');
  const baselineShotsDir = path.join(OUT_DIR, 'wechat-shots', 'baseline');
  fs.mkdirSync(shotsDir, { recursive: true });
  fs.mkdirSync(baselineShotsDir, { recursive: true });
  const evidenceFile = path.join(OUT_DIR, 'wechat-verify.json');
  const logFile = path.join(OUT_DIR, 'wechat-verify.log');
  const fd = fs.openSync(logFile, 'w');
  const exitCode = await new Promise((resolve) => {
    // Electron 下 process.execPath 是 electron.exe，必须换回真正的 node 跑 runner。
    const nodeExe = process.versions.electron ? (process.env.E_ALL_NODE || 'node') : process.execPath;
    let child;
    try {
      const runnerArgs = [runner, exportRoot, '--auto-port', '9420', '--json', evidenceFile, '--shots', shotsDir];
      if (options.appid) runnerArgs.push('--appid', options.appid);
      if (options.baselineRoot) runnerArgs.push('--baseline-root', options.baselineRoot, '--baseline-shots', baselineShotsDir);
      child = require('node:child_process').spawn(nodeExe, runnerArgs, { stdio: ['ignore', fd, fd], env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } });
    } catch (error) {
      resolve(-1);
      return;
    }

    child.on('error', () => resolve(-2));
    child.on('exit', (code) => resolve(typeof code === 'number' ? code : -3));
  });
  fs.closeSync(fd);
  result.exitCode = exitCode;
  if (fs.existsSync(evidenceFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(evidenceFile, 'utf8'));
      result.evidence = {
        status: parsed.status || parsed.overall || null,
        keys: Object.keys(parsed).slice(0, 16),
        summary: {
          pages: (parsed.pages || []).length,
          requiredInteractions: (parsed.requiredInteractions || []).map((item) => item.id + ':' + item.status),
          screenshots: (parsed.screenshots || []).length,
          baselineStatus: parsed.baseline ? parsed.baseline.status : null,
          baselineShots: parsed.baseline && Array.isArray(parsed.baseline.shots) ? parsed.baseline.shots.length : 0,
        },
      };
      result.status = String(parsed.status || parsed.overall || 'BLOCKED').toUpperCase();
      result.appid = parsed.appid || null;
      result.sourceCandidate = parsed.sourceCandidate || null;
      result.verificationCopy = parsed.verificationCopy || null;
      result.requiredInteractions = Array.isArray(parsed.requiredInteractions) ? parsed.requiredInteractions : [];
      result.baseline = parsed.baseline || null;
      result.blocked = parsed.blocked || null;
      // 摘要绑定：运行器登记的源候选摘要必须等于 adopt 期登记的 exportTreeDigest。
      const sourceDigest = parsed.sourceCandidate && parsed.sourceCandidate.treeDigest ? parsed.sourceCandidate.treeDigest : null;
      result.sourceTreeDigest = sourceDigest;
      result.expectedTreeDigest = options.exportTreeDigest || null;
      if (options.exportTreeDigest && sourceDigest && sourceDigest !== options.exportTreeDigest) {
        result.status = 'BLOCKED';
        result.reason = 'AGENT_EVIDENCE_STALE：验证所用导出树与 adopt 登记的 exportTreeDigest 不一致';
      }
    } catch (error) {
      result.reason = '微信证据 JSON 解析失败';
    }
  } else {
    result.reason = '微信运行器未产出证据 JSON（exit=' + exitCode + '）';
  }
  try {
    result.shots = fs.readdirSync(shotsDir).filter((name) => /\.(png|jpg|jpeg)$/i.test(name)).slice(0, 24);
  } catch (error) {
    result.shots = [];
  }
  // PASS 的硬条件：有截图、有交互记录、运行器报 PASS 且退出码 0。  // 证据脱敏：运行器原样写出的 stdout 可能带本机绝对路径，落盘前统一抹掉（验收要求证据不含绝对路径）。
  for (const target of [evidenceFile, logFile]) {
    try {
      const rawText = fs.readFileSync(target, 'utf8');
      const cleanText = rawText.split(REPO).join('<repo>')
        .replace(/[A-Za-z]:[\\/][^\s"',)]*/g, '<path>');
      if (cleanText !== rawText) fs.writeFileSync(target, cleanText, 'utf8');
    } catch (error) { /* 脱敏失败不影响判定 */ }
  }
  // PASS 的硬条件（缺一条就降级，绝不「口头 PASS」）：
  // ① 退出码 0；② 有候选截图；③ 7 项必查交互全 PASS；④ before（基线）也必须 PASS。
  if (result.status === 'PASS') {
    const reasons = [];
    if (exitCode !== 0) reasons.push('运行器退出码 ' + exitCode);
    if (result.shots.length === 0) reasons.push('没有候选截图');
    const failedInteractions = (result.requiredInteractions || []).filter((item) => item.status !== 'PASS');
    if ((result.requiredInteractions || []).length === 0) reasons.push('没有必查交互记录');
    else if (failedInteractions.length > 0) reasons.push('必查交互未全 PASS：' + failedInteractions.map((item) => item.id + ':' + item.status).join(','));
    if (!result.baseline || result.baseline.status !== 'PASS') reasons.push('before 基线未 PASS');
    if (reasons.length > 0) {
      result.status = 'BLOCKED';
      result.reason = '运行器报 PASS 但不满足硬条件 → 不作数：' + reasons.join('；');
    }
  }
  if (result.status !== 'PASS' && !result.reason) {
    result.reason = '微信运行器判定 ' + result.status + '（见 wechat-verify.json）';
  }
  return result;
}

/**
 * 场景 1：视觉最小确认（**只花 1 次上游调用**）。
 * 用 `agent:run-turn` 带真实参考图走产品真实入口，断言「图片字节真的进了多模态 content」。
 */
async function visionScenario(real, options) {
  const steps = [];
  const record = (step, ok, extra) => {
    steps.push({ step, ok: ok === true, at: nowIso(), ...(extra || {}) });
    if (options.verbose) console.log('[step] ' + step + ' → ' + (ok === true ? 'ok' : 'fail') + (extra && extra.code ? ' (' + extra.code + ')' : ''));
    return ok === true;
  };

  real.initProject();
  const image = real.attachReferenceImage(REFERENCE_IMAGE);
  record('input: 参考图登记为项目资产（真实字节 + sha256）',
    image.bytes === fs.statSync(REFERENCE_IMAGE).size && image.sha256 === fileDigestOf(REFERENCE_IMAGE).sha256,
    { assetId: image.assetId, bytes: image.bytes, sha256: image.sha256 });

  real.budget.aboutTo('场景1: 视觉最小确认（参考图 + 设想，单次上游）');
  trace('ipc:run-turn:begin', { assetId: image.assetId, bytes: image.bytes });
  const runTurn = await real.ipc.invoke('agent:run-turn', {
    projectId: real.projectId,
    targetPage: 'menu',
    utterance: IDEA,
    imageAssetIds: [image.assetId],
  });
  trace('ipc:run-turn:done', {
    ok: Boolean(runTurn && runTurn.ok), code: (runTurn && runTurn.code) || null,
    calls: real.budget.calls.length,
    imageParts: (real.budget.calls[0] || {}).imageParts || 0,
    imageBytes: (real.budget.calls[0] || {}).imageBytes || 0,
    model: (real.budget.calls[0] || {}).model || null,
  });
  const data = (runTurn && runTurn.data) || {};
  // 产品 IPC 成功体：{projectId, runId, turnId, attemptId, run: <Runtime 结果>, attempt: {...}}
  const run = (data.run && typeof data.run === 'object') ? data.run : {};
  record('agent:run-turn（真实上游，带参考图）', Boolean(runTurn && runTurn.ok === true), {
    ok: Boolean(runTurn && runTurn.ok), code: runTurn && runTurn.code, message: runTurn && runTurn.message,
    runKeys: Object.keys(run).sort(),
    status: run.status, stopReason: run.stopReason, modelCalls: run.modelCalls,
  });

  const calls = real.budget.calls;
  const imageCall = calls.find((call) => call.imageParts > 0) || null;
  record('图片字节真实进入多模态 content（1 个 image part，解码字节数与原件一致）',
    Boolean(imageCall) && imageCall.imageParts === 1 && imageCall.imageBytes === image.bytes, {
      call: imageCall ? imageCall.n : null,
      imageParts: imageCall ? imageCall.imageParts : 0,
      imageBytes: imageCall ? imageCall.imageBytes : 0,
      fileBytes: image.bytes,
      match: Boolean(imageCall) && imageCall.imageBytes === image.bytes,
    });
  record('Runtime 自报 imageEvidence=image_parts 且 multimodal=true',
    run.imageEvidence === 'image_parts' && run.multimodal === true, {
      imageEvidence: run.imageEvidence, multimodal: run.multimodal, images: run.images,
    });
  record('上游调用恰好 1 次（预算纪律）', calls.length === 1, { calls: calls.length, limit: options.budget });

  const ctx = {
    projectId: real.projectId,
    runId: data.runId,
    turnId: data.turnId,
    attemptId: data.attemptId,
  };
  let attemptState = null;
  if (ctx.runId) {
    const state = await real.ipc.invoke('agent:get-attempt', ctx);
    attemptState = state && state.data ? {
      status: state.data.status,
      revision: state.data.revision,
      treeDigest: String(state.data.treeDigest || '').slice(0, 24),
      checks: state.data.checks,
    } : null;
  }
  return { steps, ctx, image, calls, data, run, attemptState };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.mode || options.mode === 'help') {
    console.log([
      'E4 真实链（scripts/e-all-verify/real-chain.cjs）',
      '  --wiring-selftest   零上游：桩模型跑通整条产品路径（证据标 stub-wiring）',
      '  --vision-only       真实上游：只做场景 1（视觉最小确认），**只花 1 次调用**',
      '  --chain             真实上游：完整链（场景 1–3 + submit/adopt/undo/导出 + 微信判定）',
      '  --budget <n>        上游调用上限（默认 24）',
      '  --out <dir>         证据输出目录（默认 docs/evidence/e-all/real；可指到证据仓外）',
      '  --keep-data         保留临时 userData 便于排查（默认清理）',
    ].join('\n'));
    return 0;
  }

  if (options.outDir) {
    OUT_DIR = path.resolve(REPO, options.outDir);
  }

  const report = {
    kind: 'E-ALL E4 真实链证据',
    mode: options.mode,
    modeLabel: options.mode === 'real-chain'
      ? 'real-chain（真实上游调用，逐次记账）'
      : 'stub-wiring（桩模型接线自检，零上游，不是真实链证据）',
    head: headCommitFromGitDir(),
    // 证据落盘位置（只写口径，不写本机绝对路径）：默认在仓库内，`--out` 则标注 external
    evidenceDir: OUT_DIR.startsWith(REPO)
      ? path.relative(REPO, OUT_DIR).split(path.sep).join('/')
      : 'external（命令行 --out 指定的仓库外证据目录）',
    generatedAt: nowIso(),
    budgetLimit: options.budget,
    referenceImage: { path: 'docs/evidence/m7/wechat/classic-noblock-menu.png', ...fileDigestOf(REFERENCE_IMAGE) },
    idea: IDEA,
    capabilities: {},
    steps: [],
    calls: [],
    verdict: 'BLOCKED',
    notDone: [],
  };

  const userDataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'e-all-real-'));
  report.tempRoot = 'os.tmpdir()/e-all-real-*';
  fs.mkdirSync(OUT_DIR, { recursive: true });
  TRACE_FILE = path.join(OUT_DIR, (options.mode === 'real-chain'
    ? 'real-chain.trace.log'
    : (options.mode === 'real-vision' ? 'real-vision.trace.log' : 'wiring-selftest.trace.log')));
  try {
    fs.writeFileSync(TRACE_FILE, '');
  } catch (error) {
    /* 忽略 */
  }
  trace('main:start', { mode: options.mode, budget: options.budget, head: report.head });
  // 真实模式加硬看门狗：卡住就写出结论并退出，绝不无限挂着。
  if (options.mode === 'real-chain' || options.mode === 'real-vision') {
    setTimeout(() => {
      trace('watchdog:timeout');
      try {
        require('electron').app.exit(9);
      } catch (error) {
        process.exit(9);
      }
    }, options.mode === 'real-chain' ? 900000 : 300000);
  }
  const isReal = options.mode === 'real-chain' || options.mode === 'real-vision';

  let credentials = null;
  let chat = null;
  if (isReal) {
    let electron;
    try {
      electron = require('electron');
    } catch (error) {
      electron = null;
    }
    if (!electron || typeof electron !== 'object' || !electron.app) {
      report.capabilities = { electron: false, note: '必须用 Electron 主进程运行（safeStorage 只在 Electron 内可用）' };
      report.notDone.push('真实链未运行：必须用 Electron 主进程执行');
      writeReport(report);
      console.error('[real-chain] 必须用 Electron 运行：electron <此脚本> --chain');
      return 2;
    }
    // 用一份**拷贝**的 Local State 作为 Electron 自己的 profile（只读解密用，不写用户真实 userData）。
    const appData = process.env.APPDATA || path.join(require('node:os').homedir(), 'AppData', 'Roaming');
    const productUserData = path.join(appData, 'smart-store-generator');
    const profileDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'e-all-profile-'));
    const productLocalState = path.join(productUserData, 'Local State');
    if (fs.existsSync(productLocalState)) {
      fs.copyFileSync(productLocalState, path.join(profileDir, 'Local State'));
    }
    electron.app.setPath('userData', profileDir);
    report.profile = 'os.tmpdir()/e-all-profile-*（拷贝产品 Local State，仅用于解密，不写真实 userData）';
    report.profileDir = profileDir;

    trace('electron:whenReady:begin');
    await electron.app.whenReady();
    trace('electron:whenReady:done', { encryptionAvailable: Boolean(electron.safeStorage && electron.safeStorage.isEncryptionAvailable()) });
    const safeStorage = electron.safeStorage;
    report.capabilities.encryptionAvailable = Boolean(safeStorage && safeStorage.isEncryptionAvailable());
    const { createModelCredentials } = require(path.join(REPO, 'desktop', 'model-credentials.cjs'));
    credentials = createModelCredentials({
      userDataDir: productUserData,
      safeStorage,
      fetchImpl: (...args) => fetch(...args),
    });
    trace('credentials:status:begin');
    const status = await credentials.status();
    trace('credentials:status:done', { configured: Boolean(status && status.configured) });
    report.capabilities.keyStore = { configured: Boolean(status && status.configured), model: (status && status.model) || null };
    if (!status || !status.configured) {
      report.notDone.push('真实链未运行：未配置模型密钥（keyStore 未配置）');
      writeReport(report);
      console.error('[real-chain] BLOCKED：未配置模型密钥');
      return 2;
    }
  } else {
    chat = createStubChat();
    report.capabilities = { stubModel: true, note: '接线自检：模型是桩，不是真实链证据' };
  }

  let real;
  try {
    real = createRealWiring({
      userDataDir,
      projectId: 'p_eallreal01',
      credentials,
      chat,
      vision: true,
      budget: options.budget,
      onCall: (phase, entry) => trace('upstream:' + phase, {
        n: entry.n, purpose: entry.purpose, model: entry.model,
        imageParts: entry.imageParts, imageBytes: entry.imageBytes,
        ...(phase === 'end' ? { ok: entry.ok, finishReason: entry.finishReason, error: entry.error || null, toolCalls: entry.toolCalls } : {}),
      }),
      // 场景 1 只允许 1 次上游调用；完整链给 4 次/回合的余量。
      limits: options.mode === 'real-vision'
        ? { maxModelCalls: 1, maxToolCalls: 24, maxWallClockMs: 300_000 }
        // 完整链用**产品默认** 6 次/回合（不压低也不抬高：压低会让证据反映验证器配置而非产品）
        : { maxModelCalls: 6, maxToolCalls: 24, maxWallClockMs: 300_000 },
      onProgress: (event) => {
        if (options.verbose) console.log('[progress] ' + JSON.stringify(event).slice(0, 160));
      },
    });
    report.wiring = describeContext(real);
    trace('wiring:built', { ready: Boolean(report.wiring.runtime && report.wiring.runtime.ready) });

    // 只读门禁：ready=false 就别烧额度（captain 要求）。
    const readiness = typeof real.directRuntime.describe === 'function' ? real.directRuntime.describe() : {};
    report.readiness = readiness;
    if (isReal && readiness.ready !== true) {
      report.verdict = 'BLOCKED';
      report.notDone.push('directRuntime.describe().ready=false（原因：' + (readiness.notReadyReason || 'unknown')
        + '），按纪律不发起任何上游调用');
      writeReport(report);
      console.error('[real-chain] BLOCKED：Runtime 未就绪，未发起上游调用');
      return 2;
    }

    // 微信验证只在完整真实链里跑（stub/vision 模式不碰开发者工具）。
    options.wechat = options.mode === 'real-chain';
    const outcome = options.mode === 'real-vision'
      ? await visionScenario(real, options)
      : await scenario(real, options);
    report.steps = outcome.steps;
    report.calls = real.budget.calls;
    if (options.mode === 'real-vision') {
      report.vision = {
        ok: outcome.run ? outcome.run.ok !== false : outcome.data.ok,
        status: (outcome.run && outcome.run.status) || null,
        stopReason: (outcome.run && outcome.run.stopReason) || null,
        modelCalls: (outcome.run && outcome.run.modelCalls) || real.budget.calls.length,
        imageEvidence: (outcome.run && outcome.run.imageEvidence) || null,
        multimodal: Boolean(outcome.run && outcome.run.multimodal === true),
        images: (outcome.run && outcome.run.images) || null,
        model: (real.budget.calls[0] || {}).model || null,
        attemptState: outcome.attemptState,
      };
    } else {
      report.candidate = {
        revision: outcome.revisionAfter || null,
        files: outcome.view || [],
      };
    }
    report.checks = outcome.checks || [];
    report.injected = outcome.injected || { injected: false };
    report.observations = outcome.observations || [];
    report.notDone = report.notDone.concat(outcome.notDone || []);
    report.submitted = outcome.submitted || null;
    report.adopted = outcome.adopted || null;
    report.attemptState = outcome.attemptState || null;

    const failed = report.steps.filter((step) => step.ok !== true);
    const imageStep = report.calls.find((call) => call.imageParts > 0) || null;
    report.imageEvidence = imageStep
      ? { call: imageStep.n, imageParts: imageStep.imageParts, imageBytes: imageStep.imageBytes, matchFileBytes: imageStep.imageBytes === report.referenceImage.bytes }
      : { imageParts: 0 };

    // 微信运行时判定：只在完整真实链里跑（零上游，只本地进程）；不可用 → E 总体只能 PARTIAL。
    if (options.mode === 'real-chain') {
      // 先落一次盘：即使后面的微信判定卡住/超时，场景 1–3 的真实证据也已固定。
      report.verdict = 'PARTIAL';
      writeReport(report);
      // 微信验证已在 scenario 内（submit 之后、adopt 之前）真实跑过：直接采用它的结论；
      // 只有工具面不可用时才退回直接调用固定运行器（并如实标注走的哪条路）。
      report.wechat = outcome.wechat || await runWechat(outcome.exportRoot, {
        ...options,
        exportTreeDigest: (outcome.attemptState && outcome.attemptState.exportTreeDigest) || null,
      });
      report.reactVsWechat = {
        reactShots: '不在本证据内（UI 侧截图见 docs/evidence/e-all 之外的 UI 证据，二者严格分开）',
        wechatShots: report.wechat.shots,
        note: '本报告只收录微信运行时证据；React 预览截图不得替代',
      };
      if (report.wechat.status !== 'PASS') {
        report.notDone.push('微信运行时未通过：' + report.wechat.status + '（' + (report.wechat.reason || '') + '）→ E 总体降为开发态 PARTIAL');
      }
    }

    if (failed.length > 0) {
      report.notDone = report.notDone.concat(failed.map((step) => step.step + (step.code ? '（' + step.code + '）' : '')));
    }
    if (options.mode === 'stub-wiring') {
      report.verdict = failed.length === 0 ? 'PASS' : 'FAIL';
    } else if (options.mode === 'real-vision') {
      // 场景 1 只看「图片有没有真的进多模态 content」，不做整体 PASS 判定。
      report.verdict = failed.length === 0 ? 'PASS' : 'FAIL';
    } else if (failed.length === 0 && report.wechat && report.wechat.status === 'PASS') {
      report.verdict = 'PASS';
    } else {
      report.verdict = 'PARTIAL';
    }
  } catch (error) {
    report.error = { message: String((error && error.message) || error).slice(0, 300), code: (error && error.code) || null };
    report.verdict = 'BLOCKED';
    report.notDone.push('真实链异常终止：' + report.error.message);
    if (real) report.calls = real.budget.calls;
  } finally {
    if (real && !options.keepData) real.dispose();
    else if (!real) fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  writeReport(report);
  console.log('[real-chain] mode=' + report.mode + ' verdict=' + report.verdict
    + ' calls=' + report.calls.length + '/' + options.budget
    + (report.imageEvidence ? ' imageParts=' + report.imageEvidence.imageParts + ' bytes=' + (report.imageEvidence.imageBytes || 0) : ''));
  return report.verdict === 'PASS' ? 0 : (report.verdict === 'PARTIAL' ? 1 : 2);
}

function writeReport(report) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const name = report.mode === 'real-chain'
    ? 'real-chain.json'
    : (report.mode === 'real-vision' ? 'real-vision.json' : 'wiring-selftest.json');
  fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(report, null, 2) + '\n', 'utf8');
  // 原始日志：逐次记录 call n/24 + 目的（captain 要求的预算纪律），并列出步骤结论。
  const logName = report.mode === 'real-chain'
    ? 'real-chain.log'
    : (report.mode === 'real-vision' ? 'real-vision.log' : 'wiring-selftest.log');
  const lines = [
    '# E4 真实链原始日志（mode=' + report.mode + '｜被测提交 ' + (report.head || 'unknown') + '）',
    '# 生成时间 ' + report.generatedAt + '｜预算上限 ' + report.budgetLimit,
    report.mode === 'real-chain' || report.mode === 'real-vision'
      ? '# 本文件是**真实上游**调用记录（不是桩、不是替身）'
      : '# 本文件是**接线自检**（桩模型，零上游），不是真实链证据',
    '',
  ];
  if (report.referenceImage) {
    lines.push('输入参考图：bytes=' + report.referenceImage.bytes + ' sha256=' + report.referenceImage.sha256);
  }
  for (const call of report.calls || []) {
    lines.push('call ' + call.n + '/' + report.budgetLimit
      + ' | 目的：' + (call.purpose || '(未标注)')
      + ' | model=' + (call.model || '-')
      + ' | tools=' + (call.tools || 0)
      + ' | imageParts=' + (call.imageParts || 0)
      + ' | imageBytes=' + (call.imageBytes || 0)
      + ' | ' + (call.ok ? 'ok' : 'fail' + (call.error ? '(' + call.error + ')' : '')));
  }
  lines.push('');
  for (const step of report.steps || []) {
    lines.push((step.ok ? '[ok]   ' : '[FAIL] ') + step.step + (step.code ? '（' + step.code + '）' : ''));
  }
  if (report.wechat) {
    lines.push('');
    lines.push('微信运行时：status=' + report.wechat.status + '｜cli=' + (report.wechat.cli || '-')
      + '｜shots=' + (report.wechat.shots || []).length + '｜' + (report.wechat.reason || ''));
  }
  lines.push('');
  lines.push('结论：' + report.verdict + '｜notDone：' + ((report.notDone || []).join('；') || '（无）'));
  fs.writeFileSync(path.join(OUT_DIR, logName), lines.join('\n') + '\n', 'utf8');
}

/**
 * 入口判定：`electron script.cjs --flags` 启动时 `require.main` 并不等于本模块
 * （Electron 用 args 走自己的加载路径，实测 requireMainIsModule=false），
 * 所以除了 require.main 还要比对 argv[1]，否则真实模式会「静默什么都不做」。
 */
function isEntry() {
  if (require.main === module) return true;
  const entry = process.argv[1] || '';
  if (!entry) return false;
  try {
    return path.resolve(entry) === fs.realpathSync(__filename);
  } catch (error) {
    return path.resolve(entry) === __filename;
  }
}

if (isEntry()) {
  main().then((code) => {
    process.exitCode = code;
    // Electron 里需要显式退出，否则窗口进程挂着
    try {
      const electron = require('electron');
      if (electron && electron.app && typeof electron.app.exit === 'function') electron.app.exit(code);
    } catch (error) {
      /* 非 Electron 运行 */
    }
  }).catch((error) => {
    console.error('[real-chain] 未捕获错误：' + (error && error.stack ? error.stack : error));
    process.exitCode = 2;
  });
}

module.exports = { main, createStubChat, scenario, runWechat };
