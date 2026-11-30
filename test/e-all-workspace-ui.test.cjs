'use strict';

/**
 * E1-C（T3）工作区 UI 定向测试。
 *
 * 三层证据：
 * 1. **状态机**：`src/hooks/workspaceAgentRun.mjs` 用注入的 fake facade 真跑，
 *    断言调用参数（payload 键集合）、envelope 归一、错误态、请求防串（runId/attemptId/revision）；
 * 2. **渲染**：`src/components/agent/workspace/WorkspaceView.jsx` 经 esbuild 打成 CJS 后用
 *    `react-dom/server.renderToStaticMarkup` 真渲染，断言可见状态（BLOCKED/NOT_RUN/MISSING/stale/
 *    取消/桥缺失/partial 二次确认/截断提示/未知阶段）与可访问性（aria 名称、id 同屏唯一）；
 * 3. **静态边界**：组件层不得直连 IPC/window/Node；每个 .jsx 必须能过 JSX 编译（与 vite 同一 esbuild）。
 *
 * 只测产品公开面，不 mock 成功：所有 `ok:false` envelope 都必须落成显式错误态。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const esbuild = require('esbuild');

const REPO = path.resolve(__dirname, '..');
const WS_DIR = path.join(REPO, 'src', 'components', 'agent', 'workspace');
const HOOKS_DIR = path.join(REPO, 'src', 'hooks');
const MODEL_FILE = path.join(WS_DIR, 'workspaceModel.mjs');
const CONTROLLER_FILE = path.join(HOOKS_DIR, 'workspaceAgentRun.mjs');
const VIEW_FILE = path.join(WS_DIR, 'WorkspaceView.jsx');

const REACT_REQUIRE = createRequire(path.join(REPO, 'package.json'));

let cachedModules = null;
async function loadModules() {
  if (cachedModules) return cachedModules;
  const model = await import(pathToFileURL(MODEL_FILE).href);
  const controller = await import(pathToFileURL(CONTROLLER_FILE).href);
  cachedModules = { model, controller };
  return cachedModules;
}

let cachedView = null;
function loadView() {
  if (cachedView) return cachedView;
  const built = esbuild.buildSync({
    entryPoints: [VIEW_FILE],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });
  const code = built.outputFiles[0].text;
  const mod = { exports: {} };
  const run = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  run(REACT_REQUIRE, mod, mod.exports, path.join(WS_DIR, 'WorkspaceView.bundle.cjs'), WS_DIR);
  cachedView = mod.exports.default || mod.exports;
  return cachedView;
}

function renderView(props) {
  const React = REACT_REQUIRE('react');
  const { renderToStaticMarkup } = REACT_REQUIRE('react-dom/server');
  const View = loadView();
  return renderToStaticMarkup(React.createElement(View, props));
}

let cachedPanel = null;
function loadPanel() {
  if (cachedPanel) return cachedPanel;
  const built = esbuild.buildSync({
    entryPoints: [path.join(WS_DIR, 'WorkspacePanel.jsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });
  const code = built.outputFiles[0].text;
  const mod = { exports: {} };
  const run = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  run(REACT_REQUIRE, mod, mod.exports, path.join(WS_DIR, 'WorkspacePanel.bundle.cjs'), WS_DIR);
  cachedPanel = mod.exports.default || mod.exports;
  return cachedPanel;
}

function renderPanel(props) {
  const React = REACT_REQUIRE('react');
  const { renderToStaticMarkup } = REACT_REQUIRE('react-dom/server');
  const Panel = loadPanel();
  return renderToStaticMarkup(React.createElement(Panel, props));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const FACADE_METHODS = Object.freeze([
  'runTurn', 'continueTurn', 'getAttempt', 'getCandidateView', 'getContext',
  'submitCandidate', 'adoptAttempt', 'versions', 'undo', 'redo', 'reopen',
  'readVerification', 'cancelRun',
]);

/** 注入式 fake facade：记录每次调用的 payload，允许按方法覆盖返回。 */
function createFakeFacade(handlers = {}) {
  const calls = [];
  const listeners = new Set();
  const bridge = {
    bridgeAvailable: true,
    onProgress(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emitProgress(event) {
      for (const listener of Array.from(listeners)) listener(event);
    },
    listenerCount() {
      return listeners.size;
    },
  };
  for (const method of FACADE_METHODS) {
    bridge[method] = async (payload) => {
      calls.push({ method, payload });
      const handler = handlers[method];
      if (typeof handler === 'function') return handler(payload, calls);
      return { ok: true, data: {}, issues: [], meta: {} };
    };
  }
  return { bridge, calls };
}

function findCall(calls, method) {
  return calls.filter((call) => call.method === method);
}

function candidateData(overrides = {}) {
  return {
    projectId: 'proj-1',
    runId: 'frun-1',
    turnId: 'turn-1',
    attemptId: 'attempt-1',
    status: 'open',
    revision: 1,
    treeDigest: 'sha256:0123456789abcdef0123456789abcdef',
    baseVersionId: 'ver-1',
    baseTreeDigest: 'sha256:aaaa',
    targetPage: 'menu',
    files: [{ path: 'pages/menu/index.wxml', status: 'modified', addedLines: 12, removedLines: 3 }],
    filesTruncated: false,
    filesTruncatedCount: 0,
    checks: [
      { checkId: 'source.check', status: 'PASS', stale: false, at: '2026-11-26T00:00:00.000Z' },
      { checkId: 'composer.dry-run', status: 'PASS', stale: false, at: '2026-11-26T00:00:01.000Z' },
      { checkId: 'mini.check', status: 'PASS', stale: false, at: '2026-11-26T00:00:02.000Z' },
      { checkId: 'output.consistency', status: 'PASS', stale: false, at: '2026-11-26T00:00:03.000Z' },
    ],
    issues: [],
    submission: null,
    partial: false,
    adopted: null,
    canAdopt: false,
    blockReasons: [{ code: 'AGENT_ADOPTION_FAILED', message: '只有已提交（submitted）的候选才能采用（当前 open）' }],
    updatedAt: '2026-11-26T00:00:04.000Z',
    ...overrides,
  };
}

function runTurnData(overrides = {}) {
  return {
    runId: 'frun-1',
    turnId: 'turn-1',
    attemptId: 'attempt-1',
    baseVersionId: 'ver-1',
    baseTreeDigest: 'sha256:aaaa',
    revision: 1,
    targetPage: 'menu',
    operation: 'edit-source',
    subject: 'attempt-1',
    attempt: { status: 'open', revision: 1 },
    ...overrides,
  };
}

function turnBudgetData(overrides = {}) {
  return {
    directTurns: 1,
    maxDirectTurns: 2,
    remainingTurns: 1,
    turnLimitReached: false,
    inFlight: false,
    reservedBeforeCall: true,
    ...overrides,
  };
}

/** 一条最小但真实的“运行成功 + 候选视图”链，供各用例复用。 */
async function startedController(controllerModule, extraHandlers = {}) {
  const { bridge, calls } = createFakeFacade({
    runTurn: () => ({ ok: true, data: runTurnData() }),
    getAttempt: () => ({ ok: true, data: { turnBudget: turnBudgetData() } }),
    getCandidateView: () => ({ ok: true, data: candidateData() }),
    ...extraHandlers,
  });
  const controller = controllerModule.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1' });
  controller.actions.setUtterance('把菜单页顶部换成大图');
  await controller.actions.run();
  return { controller, bridge, calls };
}

/* ------------------------------------------------------------------ */
/* 1. 模型口径（纯函数）                                              */
/* ------------------------------------------------------------------ */

test('本轮页面策略：只有 menu 可选，其余 7 页禁用并带原因', async () => {
  const { model } = await loadModules();
  const pages = model.normalizeERoundTargetPages([]);
  assert.equal(pages.pages.length, 8);
  const enabled = pages.pages.filter((page) => page.enabled).map((page) => page.id);
  assert.deepEqual(enabled, ['menu']);
  for (const page of pages.pages) {
    if (page.id === 'menu') continue;
    assert.equal(page.enabled, false);
    assert.match(page.reason, /本轮（E1）只开放菜单页/);
  }
  const blocked = model.pickERoundTargetPage(pages, 'checkout');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'AGENT_TARGET_PAGE_UNSUPPORTED');
});

test('平台事实说 menu 不可用时，菜单页也不放开（不替平台盖章）', async () => {
  const { model } = await loadModules();
  const pages = model.normalizeERoundTargetPages([
    { id: 'menu', enabled: false, reasons: ['page-contract 未派生 menu'] },
  ]);
  const menu = pages.pages.find((page) => page.id === 'menu');
  assert.equal(menu.enabled, false);
  assert.match(menu.reason, /page-contract 未派生 menu/);
  assert.equal(pages.factsLoaded, true);
});

test('错误码 → UI 状态一一映射（BLOCKED / NOT_RUN / MISSING / STALE / 取消 / 桥缺失）', async () => {
  const { model } = await loadModules();
  const cases = [
    ['AGENT_RUNTIME_TOOL_MISSING', 'bridge-missing'],
    ['UI_NOT_RUN', 'not-run'],
    ['AGENT_VERIFICATION_MISSING', 'missing'],
    ['AGENT_EVIDENCE_STALE', 'stale'],
    ['UI_EXPORT_STALE', 'stale'],
    ['AGENT_STATIC_GATE_FAILED', 'blocked'],
    ['UI_PARTIAL_CONFIRM_REQUIRED', 'blocked'],
    ['UI_CONSENT_REQUIRED', 'blocked'],
    ['AGENT_CANCELLED', 'cancelled'],
    ['AGENT_ATTEMPT_BUSY', 'busy'],
    ['AGENT_TURN_LIMIT', 'limit'],
    ['AGENT_TIMEOUT', 'timeout'],
    ['AGENT_PAYLOAD_INVALID', 'failed'],
    ['SOMETHING_UNKNOWN', 'failed'],
  ];
  for (const [code, kind] of cases) {
    const described = model.describeFailure({ code, message: 'x' });
    assert.equal(described.code, code);
    assert.equal(described.kind, kind, `${code} 应映射为 ${kind}`);
    assert.ok(described.label.length > 0);
    assert.ok(described.hint.length > 0);
  }
});

test('候选视图归一：截断显式、四态保真、未知态降级但仍保留原值', async () => {
  const { model } = await loadModules();
  const candidate = model.normalizeCandidateView(candidateData({
    revision: 7,
    filesTruncated: true,
    filesTruncatedCount: 3,
    checks: [
      { checkId: 'source.check', status: 'PASS', stale: false, at: null },
      { checkId: 'composer.dry-run', status: 'FAIL', stale: true, at: null },
      { checkId: 'mini.check', status: 'BLOCKED', stale: false, at: null },
      { checkId: 'output.consistency', status: 'weird', stale: false, at: null },
    ],
    issues: [{ checkId: 'source.check', code: 'SRC_MISSING_TAG', severity: 'high', file: 'pages/menu/index.wxml', line: 42, message: '缺少 button 标签' }],
  }));
  assert.equal(candidate.revision, 7);
  assert.equal(candidate.filesTruncated, true);
  assert.equal(candidate.filesTruncatedCount, 3);
  assert.match(candidate.filesTruncatedText, /另有 3 个文件未列出/);
  assert.deepEqual(candidate.checks.map((check) => check.status), ['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN']);
  assert.equal(candidate.checks[3].statusUnknown, true);
  assert.equal(candidate.checks[3].rawStatus, 'weird');
  assert.match(candidate.checks[3].statusLabel, /未运行（原始值未被四态口径接受：weird）/);
  assert.deepEqual(candidate.staleCheckIds, ['composer.dry-run']);
  assert.equal(candidate.issues[0].locationText, 'pages/menu/index.wxml:42');
  assert.match(candidate.files[0].deltaText, /\+12 \/ -3/);
});

test('请求防串判定：序号过期 / run 不匹配 / attempt 不匹配 / revision 回退都拒收', async () => {
  const { model } = await loadModules();
  const current = { projectId: 'proj-1', runId: 'frun-1', turnId: 'turn-1', attemptId: 'attempt-1' };
  const applied = { runId: 'frun-1', attemptId: 'attempt-1', revision: 5 };
  assert.equal(model.evaluateCandidateAcceptance({ seq: 2, latestSeq: 3, current, incoming: { runId: 'frun-1', attemptId: 'attempt-1', revision: 9 }, applied }).reason, 'superseded');
  assert.equal(model.evaluateCandidateAcceptance({ seq: 3, latestSeq: 3, current, incoming: { runId: 'frun-2', attemptId: 'attempt-1', revision: 9 }, applied }).reason, 'run-mismatch');
  assert.equal(model.evaluateCandidateAcceptance({ seq: 3, latestSeq: 3, current, incoming: { runId: 'frun-1', attemptId: 'attempt-2', revision: 9 }, applied }).reason, 'attempt-mismatch');
  assert.equal(model.evaluateCandidateAcceptance({ seq: 3, latestSeq: 3, current, incoming: { runId: 'frun-1', attemptId: 'attempt-1', revision: 4 }, applied }).reason, 'revision-regression');
  assert.equal(model.evaluateCandidateAcceptance({ seq: 3, latestSeq: 3, current, incoming: { runId: 'frun-1', attemptId: 'attempt-1', revision: 6 }, applied }).accepted, true);
  assert.match(model.selectCandidateRejectionText('revision-regression'), /旧 revision 不得覆盖新候选/);
});

test('进度：未知 stage 保留一步并显示「未知阶段」，不静默丢弃', async () => {
  const { model } = await loadModules();
  const steps = model.appendWorkspaceProgress([], { stage: 'edit', status: 'running', message: '' });
  const appended = model.appendWorkspaceProgress(steps, { stage: 'made-up-stage', status: 'running', message: '' });
  assert.equal(appended.length, 2);
  assert.equal(appended[1].knownStage, false);
  assert.match(appended[1].stageLabel, /^未知阶段（made-up-stage）/);
  assert.equal(model.isKnownWorkspaceStage('made-up-stage'), false);
});

test('回合预算只读口径：inFlight / turnLimitReached 直接决定能否继续', async () => {
  const { model } = await loadModules();
  const unknown = model.normalizeTurnBudget(null);
  assert.equal(unknown.known, false);
  assert.match(unknown.text, /回合预算未知/);
  const busy = model.normalizeTurnBudget(turnBudgetData({ inFlight: true }));
  assert.equal(busy.canContinue, false);
  assert.equal(busy.canSubmitOrAdopt, false);
  const exhausted = model.normalizeTurnBudget(turnBudgetData({ directTurns: 3, remainingTurns: 0, turnLimitReached: true }));
  assert.equal(exhausted.canContinue, false);
  assert.equal(exhausted.canSubmitOrAdopt, true);
  assert.match(exhausted.text, /额度已用尽/);
});

/* ------------------------------------------------------------------ */
/* 2. 状态机（注入 fake facade，真跑）                                */
/* ------------------------------------------------------------------ */

test('桥缺失：不调 facade，显示 AGENT_RUNTIME_TOOL_MISSING，运行被拒', async () => {
  const { controller } = await loadModules();
  const run = controller.createWorkspaceAgentRun({ facade: null, projectId: 'proj-1' });
  assert.equal(run.getState().bridge.available, false);
  run.actions.setUtterance('把菜单页顶部换成大图');
  const envelope = await run.actions.run();
  assert.equal(envelope, null);
  assert.equal(run.getState().error.code, 'AGENT_RUNTIME_TOOL_MISSING');
  assert.equal(run.getState().error.kind, 'bridge-missing');
  assert.equal(run.getState().run, null);
});

test('consent 未勾选：runTurn 一次都不发（参考图选了也不许发图给模型）', async () => {
  const { controller } = await loadModules();
  const { bridge, calls } = createFakeFacade();
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1' });
  run.actions.setUtterance('把菜单页顶部换成大图');
  // T20：图必须绑定项目资产（assetId）才谈得上 consent
  run.actions.selectReferenceImage({ name: 'ref.png', bytes: 2048, mime: 'image/png', assetId: 'a_0123456789abcdef' });
  assert.equal(run.getState().consent.required, true);
  await run.actions.run();
  assert.equal(findCall(calls, 'runTurn').length, 0);
  assert.equal(run.getState().error.code, 'UI_CONSENT_REQUIRED');
  assert.equal(run.getState().error.kind, 'blocked');
});

test('运行成功：runTurn 只发 4 个键、候选视图只发 4 个 id，envelope 正确归一', async () => {
  const { controller } = await loadModules();
  const { controller: run, calls } = await startedController(controller);
  run.actions.selectReferenceImage({ name: 'ref.png', bytes: 2048, mime: 'image/png', assetId: 'a_0123456789abcdef' });
  run.actions.setConsent(true);
  await run.actions.run();

  const runCalls = findCall(calls, 'runTurn');
  assert.equal(runCalls.length, 2);
  const last = runCalls[runCalls.length - 1].payload;
  assert.deepEqual(Object.keys(last).sort(), ['imageAssetIds', 'projectId', 'targetPage', 'utterance']);
  assert.deepEqual(last, {
    projectId: 'proj-1',
    targetPage: 'menu',
    utterance: '把菜单页顶部换成大图',
    imageAssetIds: ['a_0123456789abcdef'],
  });

  const viewCalls = findCall(calls, 'getCandidateView');
  assert.ok(viewCalls.length >= 1);
  assert.deepEqual(Object.keys(viewCalls[0].payload).sort(), ['attemptId', 'projectId', 'runId', 'turnId']);
  assert.deepEqual(viewCalls[0].payload, { projectId: 'proj-1', runId: 'frun-1', turnId: 'turn-1', attemptId: 'attempt-1' });

  const state = run.getState();
  assert.equal(state.run.state, 'succeeded');
  assert.equal(state.run.runId, 'frun-1');
  assert.equal(state.candidate.revision, 1);
  assert.equal(state.candidateStatus, 'READY');
  assert.equal(state.turnBudget.known, true);
  assert.equal(state.error, null);
});

test('失败保留输入：AGENT_CANCELLED 落成“已取消”，设想/参考图/consent 都还在', async () => {
  const { controller } = await loadModules();
  const { bridge, calls } = createFakeFacade({
    runTurn: () => ({ ok: false, code: 'AGENT_CANCELLED', message: '请求已取消', data: null }),
  });
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1' });
  run.actions.setUtterance('把菜单页顶部换成大图');
  run.actions.selectReferenceImage({ name: 'ref.png', bytes: 2048, mime: 'image/png', assetId: 'a_0123456789abcdef' });
  run.actions.setConsent(true);
  await run.actions.run();

  const state = run.getState();
  assert.equal(findCall(calls, 'getCandidateView').length, 0);
  assert.equal(state.run.state, 'cancelled');
  assert.equal(state.error.code, 'AGENT_CANCELLED');
  assert.equal(state.error.kind, 'cancelled');
  assert.equal(state.utterance, '把菜单页顶部换成大图');
  assert.equal(state.image.assetId, 'a_0123456789abcdef');
  assert.equal(state.consent.granted, true);
  assert.equal(state.errorHistory.length, 1);
});

test('参考图超限/类型不符：图片 BLOCKED，运行被拦且保留旧设想', async () => {
  const { controller } = await loadModules();
  const { bridge, calls } = createFakeFacade();
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1' });
  run.actions.setUtterance('把菜单页顶部换成大图');
  run.actions.selectReferenceImage({ name: 'big.png', bytes: 5 * 1024 * 1024, mime: 'image/png' });
  run.actions.setConsent(true);
  assert.equal(run.getState().image.state, 'BLOCKED');
  await run.actions.run();
  assert.equal(findCall(calls, 'runTurn').length, 0);
  assert.equal(run.getState().error.code, 'AGENT_IMAGE_INVALID');
  assert.equal(run.getState().utterance, '把菜单页顶部换成大图');

  run.actions.selectReferenceImage({ name: 'anim.gif', bytes: 1000, mime: 'image/gif' });
  assert.equal(run.getState().image.state, 'BLOCKED');
  assert.match(run.getState().image.reason, /只接受 image\/png\/image\/jpeg\/image\/webp/);
});

test('请求防串：后发起的候选请求胜出，先前的旧响应不覆盖新候选', async () => {
  const { controller } = await loadModules();
  const first = deferred();
  const second = deferred();
  let served = 0;
  const { controller: run } = await startedController(controller, {
    getCandidateView: () => {
      served += 1;
      if (served === 1) return { ok: true, data: candidateData({ revision: 1 }) };
      if (served === 2) return first.promise;
      return second.promise;
    },
  });

  const pendingOld = run.actions.refreshCandidate();
  const pendingNew = run.actions.refreshCandidate();
  second.resolve({ ok: true, data: candidateData({ revision: 5, treeDigest: 'sha256:newtree' }) });
  await pendingNew;
  assert.equal(run.getState().candidate.revision, 5);

  first.resolve({ ok: true, data: candidateData({ revision: 4, treeDigest: 'sha256:oldtree' }) });
  await pendingOld;

  const state = run.getState();
  assert.equal(state.candidate.revision, 5);
  assert.equal(state.candidate.treeDigest, 'sha256:newtree');
  assert.equal(state.candidateGuards.lastRejectedReason, 'superseded');
  assert.equal(state.candidateGuards.rejectedCount, 1);
  assert.ok(state.notices.some((notice) => notice.kind === 'stale-response'));
});

test('请求防串：不属于当前 run 的候选响应被丢弃（不覆盖新候选）', async () => {
  const { controller } = await loadModules();
  let served = 0;
  const { controller: run } = await startedController(controller, {
    getCandidateView: () => {
      served += 1;
      if (served === 1) return { ok: true, data: candidateData({ revision: 2 }) };
      return { ok: true, data: candidateData({ runId: 'frun-old', revision: 9 }) };
    },
  });
  await run.actions.refreshCandidate();
  const state = run.getState();
  assert.equal(state.candidate.revision, 2);
  assert.equal(state.candidate.runId, 'frun-1');
  assert.equal(state.candidateGuards.lastRejectedReason, 'run-mismatch');
});

test('submit → partial 二次确认 → adopt：未确认不发 adoptAttempt，确认后带 partialConfirmed', async () => {
  const { controller } = await loadModules();
  const { controller: run, calls } = await startedController(controller, {
    getCandidateView: () => ({
      ok: true,
      data: candidateData({
        status: 'submitted',
        partial: true,
        canAdopt: true,
        blockReasons: [],
        submission: { candidateId: 'cand-1', revision: 1, treeDigest: 'sha256:0123456789abcdef0123456789abcdef', partial: true, at: '2026-11-26T00:00:09.000Z' },
        checks: [
          { checkId: 'source.check', status: 'PASS', stale: false, at: null },
          { checkId: 'composer.dry-run', status: 'PASS', stale: false, at: null },
          { checkId: 'mini.check', status: 'BLOCKED', stale: false, at: null },
          { checkId: 'output.consistency', status: 'NOT_RUN', stale: false, at: null },
        ],
      }),
    }),
    submitCandidate: () => ({
      ok: true,
      data: {
        candidateId: 'cand-1',
        revision: 1,
        treeDigest: 'sha256:0123456789abcdef0123456789abcdef',
        exportRelative: 'export/',
        exportTreeDigest: 'sha256:exporttree',
        targetPage: 'menu',
        status: 'submitted',
        partial: true,
      },
    }),
    adoptAttempt: () => ({
      ok: true,
      data: {
        currentVersionId: 'ver-2',
        previousVersionId: 'ver-1',
        adoptedVersionId: 'ver-2',
        treeDigest: 'sha256:0123456789abcdef0123456789abcdef',
        targetPage: 'menu',
      },
    }),
  });

  await run.actions.submit();
  let state = run.getState();
  assert.equal(state.submit.status, 'SUBMITTED');
  assert.equal(state.partialConfirm.required, true);
  assert.equal(state.partialConfirm.confirmed, false);
  const submitPayload = findCall(calls, 'submitCandidate')[0].payload;
  assert.deepEqual(Object.keys(submitPayload).sort(), ['attemptId', 'projectId', 'runId', 'targetPage', 'turnId']);

  await run.actions.adopt();
  state = run.getState();
  assert.equal(findCall(calls, 'adoptAttempt').length, 0);
  assert.equal(state.error.code, 'UI_PARTIAL_CONFIRM_REQUIRED');
  assert.equal(state.error.kind, 'blocked');

  run.actions.confirmPartial(true);
  await run.actions.adopt();
  state = run.getState();
  const adoptCalls = findCall(calls, 'adoptAttempt');
  assert.equal(adoptCalls.length, 1);
  assert.equal(adoptCalls[0].payload.partialConfirmed, true);
  assert.equal(state.adopt.status, 'ADOPTED');
  assert.equal(state.adopt.data.currentVersionId, 'ver-2');
});

test('inFlight=true 时提交/采用/继续回合都不发请求（AGENT_ATTEMPT_BUSY）', async () => {
  const { controller } = await loadModules();
  const { controller: run, calls } = await startedController(controller, {
    getAttempt: () => ({ ok: true, data: { turnBudget: turnBudgetData({ inFlight: true }) } }),
  });
  assert.equal(run.getState().turnBudget.inFlight, true);

  await run.actions.submit();
  assert.equal(run.getState().error.code, 'AGENT_ATTEMPT_BUSY');
  assert.equal(findCall(calls, 'submitCandidate').length, 0);

  await run.actions.adopt();
  assert.equal(findCall(calls, 'adoptAttempt').length, 0);

  await run.actions.continueTurn('再修一次');
  assert.equal(findCall(calls, 'continueTurn').length, 0);
  assert.equal(run.getState().error.code, 'AGENT_ATTEMPT_BUSY');
});

test('回合额度用尽：continueTurn 不发请求（AGENT_TURN_LIMIT），继续按钮禁用', async () => {
  const { controller } = await loadModules();
  const { controller: run, calls } = await startedController(controller, {
    getAttempt: () => ({ ok: true, data: { turnBudget: turnBudgetData({ directTurns: 2, remainingTurns: 0, turnLimitReached: true }) } }),
  });
  await run.actions.continueTurn('再修一次');
  assert.equal(findCall(calls, 'continueTurn').length, 0);
  assert.equal(run.getState().error.code, 'AGENT_TURN_LIMIT');
  assert.equal(run.getState().turnBudget.turnLimitReached, true);
});

test('continueTurn 成功：payload 只有 5 个键，记录修复前后 revision/treeDigest', async () => {
  const { controller } = await loadModules();
  let viewServed = 0;
  const { controller: run, calls } = await startedController(controller, {
    continueTurn: () => ({
      ok: true,
      data: {
        turnNumber: 2,
        attempt: { revision: 4, treeDigest: 'sha256:aftercontinue' },
        usage: { calls: 3, ms: 1200 },
        checksRerunRequired: true,
        invalidatedChecks: ['mini.check'],
      },
    }),
    getCandidateView: () => {
      viewServed += 1;
      return { ok: true, data: candidateData({ revision: viewServed === 1 ? 1 : 4, treeDigest: 'sha256:aftercontinue' }) };
    },
  });
  await run.actions.continueTurn('按 mini.check 失败项继续修');
  const state = run.getState();
  const payload = findCall(calls, 'continueTurn')[0].payload;
  assert.deepEqual(Object.keys(payload).sort(), ['attemptId', 'projectId', 'runId', 'turnId', 'utterance']);
  assert.equal(payload.utterance, '按 mini.check 失败项继续修');
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0].before.revision, 1);
  assert.equal(state.turns[0].after.revision, 4);
  assert.equal(state.candidate.revision, 4);
  assert.ok(state.notices.some((notice) => notice.kind === 'continue-turn'));
});

test('取消：requested / cancelled / too-late 三态如实呈现（不冒充失败）', async () => {
  const { controller } = await loadModules();
  const { controller: run, calls } = await startedController(controller, {
    cancelRun: () => ({ ok: true, data: { state: 'requested', stage: 'running', cancelled: false, requestedAt: '2026-11-26T00:00:10.000Z' } }),
  });
  await run.actions.cancel();
  assert.equal(findCall(calls, 'cancelRun')[0].payload.projectId, 'proj-1');
  assert.ok(run.getState().notices.some((notice) => notice.kind === 'cancel-requested'));
  assert.equal(run.getState().run.state, 'succeeded');

  // too-late：已提交/已采用后取消不生效，不冒充失败，也不回滚事实
  const tooLate = createFakeFacade({
    runTurn: () => ({ ok: true, data: runTurnData() }),
    getCandidateView: () => ({ ok: true, data: candidateData() }),
    cancelRun: () => ({ ok: true, data: { state: 'too-late', cancelled: false } }),
  });
  const controller2 = controller.createWorkspaceAgentRun({ facade: tooLate.bridge, projectId: 'proj-1' });
  controller2.actions.setUtterance('x');
  await controller2.actions.run();
  await controller2.actions.cancel();
  assert.ok(controller2.getState().notices.some((notice) => notice.kind === 'cancel-too-late'));
  assert.equal(controller2.getState().error, null);

  // cancelled：真取消了就把 run 标成 cancelled 并留通知
  const cancelled = createFakeFacade({
    runTurn: () => ({ ok: true, data: runTurnData() }),
    getCandidateView: () => ({ ok: true, data: candidateData() }),
    cancelRun: () => ({ ok: true, data: { state: 'cancelled', cancelled: true } }),
  });
  const controller3 = controller.createWorkspaceAgentRun({ facade: cancelled.bridge, projectId: 'proj-1' });
  controller3.actions.setUtterance('x');
  await controller3.actions.run();
  await controller3.actions.cancel();
  assert.equal(controller3.getState().run.state, 'cancelled');
  assert.ok(controller3.getState().notices.some((notice) => notice.kind === 'cancelled'));
});

/* ------------------------------------------------------------------ */
/* T12：导出改为如实反映 core 的「同源导出」判据（digest 绑定），不再整体 BLOCKED */
/* ------------------------------------------------------------------ */

const EXPORT_DIGESTS = Object.freeze({
  sourceTreeDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
  exportTreeDigest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
  exportRelative: 'verification/dry-run',
});

function exportAttemptData(overrides = {}) {
  return {
    runId: 'frun-1',
    turnId: 'turn-1',
    attemptId: 'attempt-1',
    status: 'adopted',
    revision: 1,
    treeDigest: EXPORT_DIGESTS.sourceTreeDigest,
    adoptedVersionId: 'ver-2',
    exportRelative: EXPORT_DIGESTS.exportRelative,
    exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
    verification: {
      checks: [],
      submission: {
        candidateId: 'cand-1',
        revision: 1,
        treeDigest: EXPORT_DIGESTS.sourceTreeDigest,
        exportRelative: EXPORT_DIGESTS.exportRelative,
        exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
        partial: false,
        at: '2026-11-26T00:00:00.000Z',
      },
    },
    ...overrides,
  };
}

function adoptHandlersWith(overrides = {}) {
  return {
    runTurn: () => ({ ok: true, data: runTurnData() }),
    submitCandidate: () => ({
      ok: true,
      data: {
        candidateId: 'cand-1',
        revision: 1,
        treeDigest: EXPORT_DIGESTS.sourceTreeDigest,
        exportRelative: EXPORT_DIGESTS.exportRelative,
        exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
        targetPage: 'menu',
        status: 'submitted',
        partial: false,
      },
    }),
    adoptAttempt: () => ({
      ok: true,
      data: { currentVersionId: 'ver-2', previousVersionId: 'ver-1', adoptedVersionId: 'ver-2', treeDigest: EXPORT_DIGESTS.sourceTreeDigest, targetPage: 'menu' },
    }),
    getCandidateView: () => ({ ok: true, data: candidateData({ status: 'submitted', canAdopt: true, blockReasons: [], partial: false }) }),
    getAttempt: () => ({ ok: true, data: exportAttemptData() }),
    versions: () => ({ ok: true, data: { currentVersionId: 'ver-2', versions: [{ versionId: 'ver-2', treeDigest: EXPORT_DIGESTS.sourceTreeDigest }] } }),
    ...overrides,
  };
}

async function adoptedController(controller, handlers, options = {}) {
  const facade = createFakeFacade(handlers);
  const run = controller.createWorkspaceAgentRun({ facade: facade.bridge, projectId: 'proj-1', ...options });
  run.actions.setUtterance('x');
  await run.actions.run();
  await run.actions.submit();
  await run.actions.adopt();
  return { run, facade };
}

test('导出判据：未采用 → NOT_ADOPTED「尚未采用，无导出判据」，不调 versions/getAttempt', async () => {
  const { controller } = await loadModules();
  const { bridge, calls } = createFakeFacade();
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1' });
  assert.equal(run.getState().exportBinding.status, 'NOT_ADOPTED');
  assert.match(run.getState().exportBinding.note, /尚未采用，无导出判据/);
  await run.actions.exportCandidate();
  assert.equal(findCall(calls, 'versions').length, 0);
  assert.equal(findCall(calls, 'getAttempt').length, 0);
  assert.equal(run.getState().error.code, 'UI_NOT_RUN');
  assert.equal(run.getState().error.kind, 'not-run');
  assert.match(run.getState().error.message, /尚未采用，无导出判据/);
});

test('导出判据：采用后读回 adoptedVersionId + 源码树 treeDigest + 派生导出树 exportTreeDigest（同源绑定）', async () => {
  const { controller } = await loadModules();
  const { run, facade } = await adoptedController(controller, adoptHandlersWith());
  const binding = run.getState().exportBinding;
  assert.equal(binding.status, 'READY');
  assert.equal(binding.adoptedVersionId, 'ver-2');
  assert.equal(binding.sourceTreeDigest, EXPORT_DIGESTS.sourceTreeDigest, '源码树摘要来自 getAttempt.treeDigest');
  assert.equal(binding.exportTreeDigest, EXPORT_DIGESTS.exportTreeDigest, '导出树摘要来自 getAttempt.exportTreeDigest');
  assert.equal(binding.exportRelative, EXPORT_DIGESTS.exportRelative);
  assert.equal(binding.matchesSubmission, true, '采用期导出树摘要必须与提交证据一致');
  assert.equal(binding.hostExecutor, 'MISSING', 'App 没接宿主执行器 → 如实 MISSING');
  // 两个摘要是两棵不同的树，不能相等/互相顶替
  assert.notEqual(binding.sourceTreeDigest, binding.exportTreeDigest);
  const attemptCalls = findCall(facade.calls, 'getAttempt');
  assert.ok(attemptCalls.length >= 1, '判据必须来自既有 getAttempt，不新增 IPC');
  assert.deepEqual(attemptCalls[0].payload, { projectId: 'proj-1', runId: 'frun-1', turnId: 'turn-1', attemptId: 'attempt-1' });
});

test('导出判据：core 没给 exportTreeDigest → MISSING，且绝不出现「已导出」', async () => {
  const { controller } = await loadModules();
  const { run } = await adoptedController(controller, adoptHandlersWith({
    getAttempt: () => ({ ok: true, data: exportAttemptData({ exportTreeDigest: null, verification: { checks: [], submission: null } }) }),
  }));
  const binding = run.getState().exportBinding;
  assert.equal(binding.status, 'MISSING');
  assert.match(binding.note, /exportTreeDigest/);
  await run.actions.exportCandidate();
  assert.equal(run.getState().export.status, 'MISSING');
  assert.match(run.getState().export.note, /导出执行器|exportTreeDigest/);
  // 只允许“不显示已导出”这种否定表述，绝不能出现正向的「已导出」结论
  assert.match(run.getState().export.note, /不显示|未产生/);
  assert.doesNotMatch(run.getState().export.note, /已导出成功|导出完成|已导出：/);
});

test('导出判据：撤销后版本指针变了 → STALE，点导出也不调宿主', async () => {
  const { controller } = await loadModules();
  const hostCalls = [];
  let pointer = 'ver-2';
  const { run } = await adoptedController(
    controller,
    adoptHandlersWith({
      versions: () => ({ ok: true, data: { currentVersionId: pointer, versions: [] } }),
      undo: () => {
        pointer = 'ver-1';
        return { ok: true, data: { currentVersionId: 'ver-1' } };
      },
    }),
    { onExport: (context) => { hostCalls.push(context); return { ok: true }; } },
  );
  assert.equal(run.getState().exportBinding.status, 'READY');
  await run.actions.undo();
  const binding = run.getState().exportBinding;
  assert.equal(binding.status, 'STALE', '撤销后当前版本指针不是被采用的版本 → 判据失效');
  assert.match(binding.note, /ver-1/);
  await run.actions.exportCandidate();
  assert.equal(run.getState().export.status, 'STALE');
  assert.equal(run.getState().error.code, 'UI_EXPORT_STALE');
  assert.equal(run.getState().error.kind, 'stale');
  assert.equal(hostCalls.length, 0);
});

test('导出判据：宿主执行器已接 → REQUESTED，并把两个摘要一起交给宿主', async () => {
  const { controller } = await loadModules();
  const exported = [];
  const { run } = await adoptedController(controller, adoptHandlersWith(), {
    onExport: (context) => { exported.push(context); return { ok: true }; },
  });
  assert.equal(run.getState().exportBinding.hostExecutor, 'READY');
  await run.actions.exportCandidate();
  assert.equal(run.getState().export.status, 'REQUESTED');
  assert.deepEqual(exported[0], {
    projectId: 'proj-1',
    versionId: 'ver-2',
    treeDigest: EXPORT_DIGESTS.sourceTreeDigest,
    exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
    exportRelative: EXPORT_DIGESTS.exportRelative,
  });
  // 依然不能出现“已导出”
  assert.doesNotMatch(run.getState().export.note, /已导出/);
  assert.match(run.getState().export.note, /以宿主结果为准/);
});

test('导出判据：采用期导出树摘要与提交证据不一致 → 按陈旧处理（STALE）', async () => {
  const { controller } = await loadModules();
  const { run } = await adoptedController(controller, adoptHandlersWith({
    getAttempt: () => ({
      ok: true,
      data: exportAttemptData({
        exportTreeDigest: 'sha256:' + '3'.repeat(64),
        verification: {
          checks: [],
          submission: {
            candidateId: 'cand-1',
            revision: 1,
            treeDigest: EXPORT_DIGESTS.sourceTreeDigest,
            exportRelative: EXPORT_DIGESTS.exportRelative,
            exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
            partial: false,
          },
        },
      }),
    }),
  }));
  assert.equal(run.getState().exportBinding.status, 'STALE');
  assert.equal(run.getState().exportBinding.matchesSubmission, false);
  assert.match(run.getState().exportBinding.note, /不一致/);
});

test('真实微信截图：没有截图就是 BLOCKED，并用 readVerification 证据', async () => {
  const { controller } = await loadModules();
  const { controller: run, calls } = await startedController(controller, {
    readVerification: () => ({ ok: true, data: { source: 'attempt', screenshots: [], files: [] } }),
  });
  await run.actions.refreshVerification();
  assert.equal(findCall(calls, 'readVerification')[0].payload.source, 'attempt');
  assert.equal(run.getState().verification.status, 'BLOCKED');
  assert.match(run.getState().verification.note, /不得用 React 预览截图顶替/);

  const withShots = createFakeFacade({
    runTurn: () => ({ ok: true, data: runTurnData() }),
    getCandidateView: () => ({ ok: true, data: candidateData() }),
    readVerification: () => ({ ok: true, data: { source: 'attempt', screenshots: [{ label: 'menu.png', relative: 'shots/menu.png', bytes: 4096 }] } }),
  });
  const run2 = controller.createWorkspaceAgentRun({ facade: withShots.bridge, projectId: 'proj-1' });
  run2.actions.setUtterance('x');
  await run2.actions.run();
  await run2.actions.refreshVerification();
  assert.equal(run2.getState().verification.status, 'READY');
  assert.equal(run2.getState().verification.screenshots.length, 1);
});

test('进度订阅：只吃本项目进度，未知 stage 保留，旧 run 的迟到进度被丢弃', async () => {
  const { controller } = await loadModules();
  const { controller: run, bridge } = await startedController(controller);
  bridge.emitProgress({ projectId: 'proj-1', runId: 'frun-1', stage: 'edit', status: 'running', message: '' });
  bridge.emitProgress({ projectId: 'other-project', runId: 'frun-1', stage: 'plan', status: 'running', message: '' });
  bridge.emitProgress({ projectId: 'proj-1', runId: 'frun-1', stage: 'totally-new-stage', status: 'running', message: '' });
  let steps = run.getState().progress.steps;
  assert.equal(steps.length, 2);
  assert.equal(steps[0].stage, 'edit');
  assert.equal(steps[1].knownStage, false);
  assert.match(steps[1].stageLabel, /未知阶段（totally-new-stage）/);

  bridge.emitProgress({ projectId: 'proj-1', runId: 'frun-old', stage: 'done', status: 'succeeded', message: '' });
  steps = run.getState().progress.steps;
  assert.equal(steps.length, 2);
});

test('undo/redo/reopen 复用既有 facade 方法并记录版本指针事实', async () => {
  const { controller } = await loadModules();
  const { controller: run, calls } = await startedController(controller, {
    undo: () => ({ ok: true, data: { currentVersionId: 'ver-1' } }),
    redo: () => ({ ok: true, data: { currentVersionId: 'ver-2' } }),
    reopen: () => ({ ok: true, data: { available: true, currentVersionId: 'ver-2', previousVersionId: 'ver-1', redoVersionId: null, treeDigest: 'sha256:abc', fileCount: 12 } }),
  });
  await run.actions.undo();
  assert.deepEqual(findCall(calls, 'undo')[0].payload, { projectId: 'proj-1' });
  assert.equal(run.getState().lifecycle.last.action, 'undo');
  assert.equal(run.getState().lifecycle.last.currentVersionId, 'ver-1');

  await run.actions.redo();
  assert.equal(run.getState().lifecycle.last.currentVersionId, 'ver-2');

  await run.actions.reopen();
  assert.equal(run.getState().lifecycle.last.action, 'reopen');
  assert.equal(run.getState().lifecycle.last.fileCount, 12);
});

test('destroy：dispose 会取消进度订阅（不留悬挂监听）', async () => {
  const { controller } = await loadModules();
  const { bridge } = createFakeFacade();
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1' });
  assert.equal(bridge.listenerCount(), 1);
  run.dispose();
  assert.equal(bridge.listenerCount(), 0);
});

/* ------------------------------------------------------------------ */
/* 3. 渲染（esbuild + react-dom/server 真渲染）                       */
/* ------------------------------------------------------------------ */

function buildState(model, overrides = {}) {
  return {
    projectId: 'proj-1',
    bridge: { available: true, code: null, message: '' },
    pages: model.normalizeERoundTargetPages([]),
    targetPage: 'menu',
    utterance: '',
    image: null,
    consent: { granted: false, required: false },
    summary: '',
    run: null,
    runDispatchedImage: false,
    turnBudget: model.normalizeTurnBudget(null),
    turns: [],
    busy: { context: false, run: false, cancel: false, candidate: false, submit: false, adopt: false, lifecycle: false, export: false, verification: false, exportBinding: false },
    progress: { steps: [], hiddenCount: 0 },
    candidate: null,
    candidateStatus: 'NOT_RUN',
    candidateGuards: { requestSeq: 0, appliedSeq: 0, rejectedCount: 0, lastRejectedReason: null },
    submit: { status: 'NOT_RUN', data: null, at: null },
    partialConfirm: { required: false, confirmed: false },
    adopt: { status: 'NOT_RUN', data: null, at: null },
    lifecycle: { last: null },
    export: { status: 'NOT_RUN', versionId: null, treeDigest: null, exportTreeDigest: null, exportRelative: null, note: '', at: null },
    exportBinding: model.normalizeExportBinding(null),
    verification: { status: 'NOT_RUN', screenshots: [], note: '' },
    error: null,
    errorHistory: [],
    notices: [],
    ...overrides,
  };
}

test('渲染：桥缺失时显示 AGENT_RUNTIME_TOOL_MISSING，运行按钮禁用', async () => {
  const { model } = await loadModules();
  const html = renderView({
    state: buildState(model, {
      bridge: { available: false, code: 'AGENT_RUNTIME_TOOL_MISSING', message: '桌面版 Workspace Agent 桥不可用（AGENT_RUNTIME_TOOL_MISSING）' },
      utterance: '把菜单页顶部换成大图',
    }),
    actions: {},
  });
  assert.match(html, /ws-bridge-banner/);
  assert.match(html, /AGENT_RUNTIME_TOOL_MISSING/);
  assert.match(html, /现在不能运行：桥不可用/);
  assert.match(html, /id="ws-run-button"[^>]*disabled/);
  assert.match(html, /data-bridge-available="false"/);
});

test('渲染：缺图 → MISSING/BLOCKED 明确；选了图但未勾选同意 → 运行被拦', async () => {
  const { model } = await loadModules();
  // a) 没有参考图：MISSING + 视觉分析 BLOCKED，同意框禁用，提示只能纯文本改源
  const noImage = renderView({ state: buildState(model, { utterance: '把菜单页顶部换成大图' }), actions: {} });
  assert.match(noImage, /参考图状态：MISSING/);
  assert.match(noImage, /视觉分析 BLOCKED/);
  assert.match(noImage, /未同意（BLOCKED）/);
  assert.match(noImage, /data-image-state="MISSING"/);
  assert.match(noImage, /视觉分析 NOT_RUN（MISSING），本次运行只能按文字设想改源码/);
  assert.match(noImage, /id="ws-consent-checkbox"[^>]*disabled/);

  // b) 选了参考图但没勾同意：运行按钮必须禁用，并写明原因
  const needsConsent = renderView({
    state: buildState(model, {
      utterance: '把菜单页顶部换成大图',
      image: { name: 'ref.png', bytes: 2048, mime: 'image/png', previewUrl: '', assetId: 'a_0123456789abcdef', state: 'READY', reason: '' },
      consent: { granted: false, required: true },
    }),
    actions: {},
  });
  const runButton = needsConsent.match(/<button[^>]*id="ws-run-button"[\s\S]*?<\/button>/);
  assert.ok(runButton, '运行按钮必须存在');
  assert.match(runButton[0], /disabled/);
  assert.match(needsConsent, /现在不能运行：未勾选同意把参考图发给模型（BLOCKED）/);
  assert.match(needsConsent, /data-image-state="READY"/);
});

test('渲染：候选视图四态 + 截断提示 + revision/treeDigest + issues + partial 标记', async () => {
  const { model } = await loadModules();
  const candidate = model.normalizeCandidateView(candidateData({
    status: 'submitted',
    revision: 7,
    filesTruncated: true,
    filesTruncatedCount: 3,
    partial: true,
    canAdopt: false,
    checks: [
      { checkId: 'source.check', status: 'PASS', stale: false, at: '2026-11-26T00:00:00.000Z' },
      { checkId: 'composer.dry-run', status: 'FAIL', stale: true, at: null },
      { checkId: 'mini.check', status: 'BLOCKED', stale: false, at: null },
      { checkId: 'output.consistency', status: 'NOT_RUN', stale: false, at: null },
    ],
    issues: [{ checkId: 'source.check', code: 'SRC_MISSING_TAG', severity: 'high', file: 'pages/menu/index.wxml', line: 42, message: '缺少 button 标签' }],
  }));
  const html = renderView({
    state: buildState(model, {
      candidate,
      candidateStatus: 'READY',
      candidateGuards: { requestSeq: 2, appliedSeq: 2, rejectedCount: 1, lastRejectedReason: 'superseded' },
      submit: { status: 'SUBMITTED', data: { candidateId: 'cand-1', revision: 7, treeDigest: 'sha256:abc', exportRelative: 'export/', exportTreeDigest: 'sha256:exp', partial: true, targetPage: 'menu' }, at: 'x' },
      partialConfirm: { required: true, confirmed: false },
    }),
    actions: {},
  });
  assert.match(html, /revision 7/);
  assert.match(html, /通过/);
  assert.match(html, /失败/);
  assert.match(html, /受阻/);
  assert.match(html, /未运行/);
  assert.match(html, /data-check-status="FAIL"/);
  assert.match(html, /data-check-stale="true"/);
  assert.match(html, /证据陈旧（stale）/);
  assert.match(html, /另有 3 个文件未列出/);
  assert.match(html, /data-files-truncated="true"/);
  assert.match(html, /src_missing_tag|SRC_MISSING_TAG/);
  assert.match(html, /pages\/menu\/index\.wxml:42/);
  assert.match(html, /partial=true：微信验证 \/ 产物一致性未完成/);
  assert.match(html, /partial=true 但未勾选二次确认（BLOCKED）/);
  assert.match(html, /id="ws-adopt-button"[^>]*disabled/);
  assert.match(html, /已丢弃 1 次过期响应（最近原因：superseded）/);
});

test('渲染：未知阶段显示「未知阶段（x）」而不是被吞掉', async () => {
  const { model } = await loadModules();
  const steps = model.appendWorkspaceProgress(
    model.appendWorkspaceProgress([], { stage: 'edit', status: 'running', message: '' }),
    { stage: 'brand-new-stage', status: 'running', message: '自定义阶段' },
  );
  const html = renderView({ state: buildState(model, { progress: { steps, hiddenCount: 0 } }), actions: {} });
  assert.match(html, /未知阶段（brand-new-stage）/);
  assert.match(html, /白名单外阶段：brand-new-stage/);
  assert.match(html, /data-known-stage="false"/);
});

test('渲染：六类错误态都有明确 UI 呈现', async () => {
  const { model } = await loadModules();
  for (const [code, kind] of [
    ['AGENT_STATIC_GATE_FAILED', 'blocked'],
    ['UI_NOT_RUN', 'not-run'],
    ['AGENT_VERIFICATION_MISSING', 'missing'],
    ['AGENT_EVIDENCE_STALE', 'stale'],
    ['AGENT_CANCELLED', 'cancelled'],
    ['AGENT_RUNTIME_TOOL_MISSING', 'bridge-missing'],
  ]) {
    const described = model.describeFailure({ code, message: `${code} 的直接文案` });
    const html = renderView({
      state: buildState(model, {
        error: { ...described, at: '2026-11-26T00:00:00.000Z' },
        utterance: '把菜单页顶部换成大图',
      }),
      actions: {},
    });
    assert.match(html, /id="ws-error-banner"/, `${code} 应有错误横幅`);
    assert.match(html, new RegExp(`data-error-kind="${kind}"`), `${code} 应标记 kind=${kind}`);
    assert.ok(html.includes(described.label), `${code} 应显示 label`);
    assert.ok(html.includes(`${code} 的直接文案`), `${code} 应显示原始 message`);
    // 失败保留输入：设想仍在输入框里
    assert.ok(html.includes('把菜单页顶部换成大图'), `${code} 失败后设想必须保留`);
  }
});

test('渲染：真实微信截图缺失 → BLOCKED，且声明不拿预览图顶替', async () => {
  const { model } = await loadModules();
  const html = renderView({
    state: buildState(model, {
      run: { runId: 'frun-1', turnId: 'turn-1', attemptId: 'attempt-1', state: 'succeeded', imageDispatched: true },
      verification: { status: 'BLOCKED', screenshots: [], note: model.WS_VERIFICATION_EMPTY_TEXT },
    }),
    actions: {},
  });
  assert.match(html, /data-verification-status="BLOCKED"/);
  assert.match(html, /不得用 React 预览截图顶替微信运行时截图/);
  assert.match(html, /id="ws-export-button"[^>]*disabled/);
});

test('渲染：可访问性 —— 每个可交互控件都有 aria 名称，同屏 id 唯一', async () => {
  const { model } = await loadModules();
  const html = renderView({
    state: buildState(model, {
      utterance: '把菜单页顶部换成大图',
      image: { name: 'ref.png', bytes: 2048, mime: 'image/png', previewUrl: '', assetId: 'a_0123456789abcdef', state: 'READY', reason: '' },
      consent: { granted: true, required: true },
      run: { runId: 'frun-1', turnId: 'turn-1', attemptId: 'attempt-1', state: 'succeeded', imageDispatched: true },
      progress: { steps: [], hiddenCount: 0 },
    }),
    actions: {},
  });

  const tags = html.match(/<(?:button|input|textarea|select|div|span|label|section)\b[^>]*>/g) || [];
  const controls = tags.filter((tag) => /^<(button|input|textarea|select)\b/.test(tag) || /role="(radio|checkbox|switch|combobox|slider|tab)"|role="button"/.test(tag));
  assert.ok(controls.length >= 12, `可交互控件应足够多（实际 ${controls.length}）`);
  for (const tag of controls) {
    assert.match(tag, /aria-label=|aria-labelledby=/, `可交互控件缺可读名称：${tag.slice(0, 160)}`);
    assert.doesNotMatch(tag, /aria-label=""/, '不得留空 aria-label');
    assert.doesNotMatch(tag, /aria-label=\{''\}/, '不得留空 aria-label');
    // 稳定锚点：UIA automation_id 由 id 映射而来，交互控件必须有 id（页面单选按钮是模板 id，已在渲染里展开）
    assert.match(tag, /\sid="ws-[^"]+"/, `可交互控件缺稳定 id：${tag.slice(0, 160)}`);
  }
  const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g)).map((match) => match[1]);
  assert.ok(ids.length >= 15, `应有足够稳定 id（实际 ${ids.length}）`);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicates, [], `同屏 id 不得重复：${duplicates.join(',')}`);
});

test('容器接线：WorkspacePanel 用注入的 bridge 真渲染（hook → facade 单例，不 mock 成功）', () => {
  const { bridge } = createFakeFacade();
  const html = renderPanel({ projectId: 'proj-live', facade: bridge, autoRefreshContext: false });
  assert.match(html, /ws-workspace-panel/);
  assert.match(html, /项目 proj-live/);
  assert.match(html, /data-bridge-available="true"/);
  assert.match(html, /桥 可用/);

  const dead = createFakeFacade();
  dead.bridge.bridgeAvailable = false;
  const blocked = renderPanel({ projectId: 'proj-live', facade: dead.bridge, autoRefreshContext: false });
  assert.match(blocked, /data-bridge-available="false"/);
  assert.match(blocked, /AGENT_RUNTIME_TOOL_MISSING/);
});

/* ------------------------------------------------------------------ */
/* 4. 静态边界与编译门禁                                              */
/* ------------------------------------------------------------------ */

const JSX_FILES = fs.readdirSync(WS_DIR).filter((name) => name.endsWith('.jsx'));

test('每个工作区 JSX 都能过 jsx 编译（与 vite 同一 esbuild 转换）', () => {
  assert.ok(JSX_FILES.length >= 8, `应有一组面板组件（实际 ${JSX_FILES.length}）`);
  for (const name of JSX_FILES) {
    const file = path.join(WS_DIR, name);
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotThrow(() => {
      esbuild.transformSync(source, { loader: 'jsx', jsx: 'automatic', format: 'esm', target: 'es2020' });
    }, `${name} 无法通过 JSX 编译`);
  }
  const entry = fs.readFileSync(path.join(WS_DIR, 'index.js'), 'utf8');
  assert.match(entry, /WorkspacePanel/);
  assert.match(entry, /WorkspaceView/);
});

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

test('边界：组件层不直连 IPC/window/Node，只经 facade（hook 是唯一接线处）', () => {
  const componentFiles = [...JSX_FILES.map((name) => path.join(WS_DIR, name)), path.join(WS_DIR, 'index.js')];
  for (const file of componentFiles) {
    const source = stripComments(fs.readFileSync(file, 'utf8'));
    assert.doesNotMatch(source, /window\.smartStore/, `${path.basename(file)} 不得直接读 window.smartStore`);
    assert.doesNotMatch(source, /ipcRenderer/, `${path.basename(file)} 不得直接碰 ipcRenderer`);
    assert.doesNotMatch(source, /from ['"]electron['"]/, `${path.basename(file)} 不得 import electron`);
    assert.doesNotMatch(source, /from ['"]node:/, `${path.basename(file)} 不得 import node: 内置模块`);
    assert.doesNotMatch(source, /require\(['"](fs|path|child_process)['"]\)/, `${path.basename(file)} 不得 require node 内置模块`);
    assert.doesNotMatch(source, /smartStore\.workspaceAgent/, `${path.basename(file)} 不得绕过 facade`);
  }

  const hookSource = stripComments(fs.readFileSync(path.join(HOOKS_DIR, 'useWorkspaceAgentRun.js'), 'utf8'));
  assert.match(hookSource, /from '\.\.\/services\/workspaceAgent\/index\.js'/, 'hook 必须经 src/services/workspaceAgent facade');

  const controllerSource = stripComments(fs.readFileSync(CONTROLLER_FILE, 'utf8'));
  assert.doesNotMatch(controllerSource, /window\.smartStore|ipcRenderer|from ['"]electron['"]|from ['"]node:/, '状态机不得直连 IPC/Node');
  assert.doesNotMatch(controllerSource, /mock\s*[:=]\s*true/, '状态机不得自带 mock 成功');
});

test('整条 import 图能打包：index.js → 组件 + hook → src/services/workspaceAgent facade', () => {
  const built = esbuild.buildSync({
    entryPoints: [path.join(WS_DIR, 'index.js')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });
  const code = built.outputFiles.map((file) => file.text).join('\n');
  // hook 必须把 facade 单例带进来（`workspaceAgent` 命名空间），说明组件层没有绕开服务层
  assert.match(code, /workspaceAgent/);
  assert.match(code, /AGENT_RUNTIME_TOOL_MISSING/);
  assert.match(code, /ws-workspace-panel/);
});

test('状态机覆盖关键 facade 链路（run/continue/candidate/attempt/submit/adopt/undo/redo/reopen/cancel/versions/verification）', () => {
  const source = stripComments(fs.readFileSync(CONTROLLER_FILE, 'utf8'));
  for (const method of ['runTurn', 'continueTurn', 'getCandidateView', 'getAttempt', 'getContext', 'submitCandidate', 'adoptAttempt', 'versions', 'cancelRun', 'readVerification']) {
    assert.match(source, new RegExp(`facade\\.${method}\\(`), `状态机应调用 facade.${method}`);
  }
  // undo/redo/reopen 走同一个 lifecycleCall → 动态方法名，这里锁住三者的调用入口与动作名
  assert.match(source, /facade\[action\]\(\{ projectId \}\)/, 'undo/redo/reopen 必须经同一个 facade 动态方法');
  assert.match(source, /function undo\(\) \{\s*return lifecycleCall\('undo'\);/s);
  assert.match(source, /function redo\(\) \{\s*return lifecycleCall\('redo'\);/s);
  assert.match(source, /function reopen\(\) \{\s*return lifecycleCall\('reopen'\);/s);
  // 不允许出现“自己写盘 / 自己建目录 / 自己读文件”的痕迹
  assert.doesNotMatch(source, /readFileSync|writeFileSync|mkdirSync/, '前端状态机不得读写文件系统');
});

/* ------------------------------------------------------------------ */
/* 5. App 级集成（T4）：挂载在既有右栏、不另起会话主链、无 TDZ 白屏    */
/* ------------------------------------------------------------------ */

const APP_FILE = path.join(REPO, 'src', 'App.jsx');

test('App 集成：工作区面板挂进既有右栏卡片，不另起第二套会话主链', () => {
  const source = fs.readFileSync(APP_FILE, 'utf8');
  assert.match(source, /import WorkspacePanel from '\.\/components\/agent\/workspace\/WorkspacePanel\.jsx'/, 'App 必须直接挂 WorkspacePanel');
  // 必须作为既有 panelCards 的一张卡片（node 槽）出现，而不是另建右栏
  assert.match(source, /id: 'workspace-agent'/, '工作区面板要作为既有右栏卡片出现');
  assert.match(source, /node: \(\s*<WorkspacePanel/, '卡片要用既有 node 槽渲染面板');
  // 版本指针只读自 agent:versions（state.project.activeId 决定当前项目），不复制版本状态
  assert.match(source, /const workspaceProjectId = state\.project\.activeId \|\| '';/, 'projectId 必须来自既有项目状态');
  assert.match(source, /exportHost=\{WORKSPACE_EXPORT_HOST\}/, '导出宿主事实（执行器是否接上）必须由 App 传入');
  assert.match(source, /onOpenProjectExport=\{handleWorkspaceOpenExport\}/, '导出入口必须复用项目既有入口');
  assert.match(source, /executor: 'MISSING'/, '没接宿主导出执行器时必须如实写 MISSING');
  assert.match(source, /同源判据/, '导出要表达 core 的同源判据（digest 绑定），不是笼统 BLOCKED');
  assert.doesNotMatch(source, /候选版本导出：BLOCKED/, 'T12 起禁止笼统 BLOCKED 口径');
  // 不能出现第二套会话 store / 第二个 reducer 承载工作区会话
  assert.doesNotMatch(source, /createWorkspaceAgentRun|useWorkspaceAgentRun/, 'App 不得自己造第二套工作区状态机（只经面板）');
});

test('App 集成：panelCards 依赖的 handleWorkspaceOpenExport 必须先定义（防 TDZ 白屏回归）', () => {
  const source = fs.readFileSync(APP_FILE, 'utf8');
  const panelCardsAt = source.indexOf('const panelCards = useMemo(');
  const handlerAt = source.indexOf('const handleWorkspaceOpenExport =');
  assert.ok(panelCardsAt > 0, 'App 里必须存在 panelCards 的 useMemo');
  assert.ok(handlerAt > 0, 'App 里必须存在 handleWorkspaceOpenExport');
  assert.ok(
    handlerAt < panelCardsAt,
    'handleWorkspaceOpenExport 必须在 panelCards 之前定义：否则 useMemo 依赖数组求值会命中 TDZ（白屏）',
  );
  // 依赖数组里出现的标识符，如果在本文件里是 `const X = ` 定义的，就必须先定义再使用
  const block = source.slice(panelCardsAt, source.indexOf('\n\n', source.indexOf('}, [', panelCardsAt)));
  const depsMatch = block.match(/\}, \[([^\]]*)\]\)/);
  assert.ok(depsMatch, 'panelCards 必须有依赖数组');
  const deps = depsMatch[1].split(',').map((item) => item.trim()).filter(Boolean);
  for (const dep of deps) {
    const declared = source.indexOf(`const ${dep} = `);
    const declaredFn = source.indexOf(`function ${dep}(`);
    const at = declared >= 0 ? declared : declaredFn;
    if (at < 0) continue; // props / 解构变量 / import：不在这里判定
    assert.ok(at < panelCardsAt, `依赖 ${dep} 在 panelCards 之后才定义 → useMemo 依赖求值会 TDZ 白屏`);
  }
});

test('App 集成：工作区卡片 + 面板在 react-dom/server 下能真渲染（不抛错、文案可见）', async () => {
  const { model } = await loadModules();
  const html = renderPanel({ projectId: 'proj-app', facade: createFakeFacade().bridge, autoRefreshContext: false });
  assert.match(html, /ws-workspace-panel/);
  // 面板自身的如实口径：导出判据与项目版本指针都在
  assert.match(html, /ws-project-version/);
  assert.match(html, /项目当前版本/);
  const withHost = renderView({
    state: buildState(model, {}),
    actions: {},
    exportHost: { executor: 'MISSING', note: '本应用未接 Composer 导出执行器' },
    onOpenProjectExport: () => {},
  });
  // 未采用 → 明确“尚未采用，无导出判据”，不再整体 BLOCKED
  assert.match(withHost, /尚未采用，无导出判据/);
  assert.doesNotMatch(withHost, /候选版本导出：BLOCKED/);
  assert.match(withHost, /去项目的导出入口/);
});

test('T12 渲染：已采用 → 显示 adoptedVersionId + treeDigest + exportTreeDigest 与同源说明，且不写「已导出」', async () => {
  const { model } = await loadModules();
  const html = renderView({
    state: buildState(model, {
      adopt: { status: 'ADOPTED', data: { adoptedVersionId: 'ver-2', currentVersionId: 'ver-2', treeDigest: EXPORT_DIGESTS.sourceTreeDigest }, at: null },
      exportBinding: model.normalizeExportBinding({
        status: 'READY',
        adoptedVersionId: 'ver-2',
        currentVersionId: 'ver-2',
        sourceTreeDigest: EXPORT_DIGESTS.sourceTreeDigest,
        exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
        exportRelative: EXPORT_DIGESTS.exportRelative,
        submissionExportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
        matchesSubmission: true,
        hostExecutor: 'MISSING',
        note: '',
      }),
    }),
    actions: {},
    onOpenProjectExport: () => {},
  });
  assert.match(html, /id="ws-export-binding"[^>]*data-export-binding-status="READY"/);
  assert.match(html, /id="ws-export-binding-headline"/);
  assert.ok(html.includes(EXPORT_DIGESTS.sourceTreeDigest), '必须显示源码树 treeDigest');
  assert.ok(html.includes(EXPORT_DIGESTS.exportTreeDigest), '必须显示派生导出树 exportTreeDigest');
  assert.ok(html.includes('adoptedVersionId'), '必须显示 adoptedVersionId 字段名');
  assert.ok(html.includes('ver-2'));
  assert.match(html, /两棵不同的树/);
  assert.match(html, /部署与导出/);
  assert.match(html, /宿主导出执行器：MISSING/);
  // 正向断言：不得出现“已导出”结论
  assert.doesNotMatch(html, /已导出成功|导出完成|已导出：/);
});

test('T12 渲染：未采用 → NOT_ADOPTED；core 缺导出树摘要 → MISSING（都不写已导出）', async () => {
  const { model } = await loadModules();
  const notAdopted = renderView({
    state: buildState(model, {}),
    actions: {},
  });
  assert.match(notAdopted, /data-export-binding-status="NOT_ADOPTED"/);
  assert.match(notAdopted, /id="ws-export-not-adopted-hint"/);
  assert.match(notAdopted, /尚未采用，无导出判据/);

  const missing = renderView({
    state: buildState(model, {
      adopt: { status: 'ADOPTED', data: { adoptedVersionId: 'ver-2', currentVersionId: 'ver-2', treeDigest: EXPORT_DIGESTS.sourceTreeDigest }, at: null },
      exportBinding: model.normalizeExportBinding({
        status: 'MISSING',
        adoptedVersionId: 'ver-2',
        currentVersionId: 'ver-2',
        sourceTreeDigest: EXPORT_DIGESTS.sourceTreeDigest,
        hostExecutor: 'MISSING',
        note: 'getAttempt 与提交证据里都没有 exportTreeDigest',
      }),
    }),
    actions: {},
  });
  assert.match(missing, /data-export-binding-status="MISSING"/);
  assert.match(missing, /导出树摘要缺失（MISSING）/);
  assert.doesNotMatch(missing, /已导出成功|导出完成|已导出：/);
});

/* ------------------------------------------------------------------ */
/* 6. UIA 脚本自身（T18）：SKIPPED 文案不许反读、事实必须来自当前快照      */
/* ------------------------------------------------------------------ */

const FS = require('node:fs');
const verifyScript = require('../scripts/workspace-ui-verify.cjs');
const VERIFY_SCRIPT_FILE = path.join(REPO, 'scripts', 'workspace-ui-verify.cjs');

function fakeSnap(nodes) {
  return { nodes: nodes.map((node) => ({ states: [], value: '', automationId: null, role: 'statictext', ...node })) };
}

const SNAP_NOT_READY = fakeSnap([
  { role: 'status', name: '参考图状态：MISSING' },
  { role: 'statictext', name: '还没有候选视图（NOT_RUN）：先运行一次' },
  { automationId: 'ws-export-binding-headline', role: 'statictext', name: '导出同源判据：NOT_ADOPTED' },
]);

const SNAP_READY = fakeSnap([
  { role: 'status', name: '参考图状态：READY' },
  { role: 'statictext', name: '变更文件' },
  { automationId: 'ws-export-binding-headline', role: 'statictext', name: '导出同源判据：READY（已采用 ver-2）' },
]);

test('UIA 脚本（T18）：SKIPPED 原因把「前提条件」与「当前快照」分开写，读不出相反意思', () => {
  const control = verifyScript.CONDITIONAL_CONTROLS.find((item) => item.automationId === 'ws-reference-image-remove');
  assert.ok(control, '必须有「移除参考图按钮」这一条条件控件');
  const reason = verifyScript.buildSkippedReason(control, SNAP_NOT_READY);
  // 前提用「仅在…时才出现」表述
  assert.match(reason, /仅在【/, '前提条件必须写成「仅在【…】时才出现」');
  assert.match(reason, /时才出现/);
  // 当前事实必须是当前快照里的真实文本
  assert.match(reason, /当前快照是【参考图状态：MISSING】/, '当前事实必须抄当前快照');
  assert.match(reason, /未出现（SKIPPED，不算失败）/, '结论必须是“未出现”');
  // 禁止旧措辞与非当前事实
  assert.doesNotMatch(reason, /前置不成立/, '不许再用易反读的“前置不成立”');
  assert.doesNotMatch(reason, /参考图状态：READY/, '快照是 MISSING 时原因里不得出现 READY');
  assert.equal(verifyScript.skippedReasonContradicts(reason, verifyScript.observeReferenceImage(SNAP_NOT_READY)), false);
});

test('UIA 脚本（T18）：每条条件控件的 when 与 observe 同源，SKIPPED 文案不含与快照矛盾的事实', () => {
  assert.ok(verifyScript.CONDITIONAL_CONTROLS.length <= 5, `条件控件不得超过 5 条（当前 ${verifyScript.CONDITIONAL_CONTROLS.length}）`);
  for (const control of verifyScript.CONDITIONAL_CONTROLS) {
    assert.equal(typeof control.observe, 'function', `${control.label} 必须有 observe（事实只从快照读）`);
    assert.equal(typeof control.when, 'function', `${control.label} 必须有 when`);
    const observed = control.observe(SNAP_NOT_READY);
    const active = control.when(SNAP_NOT_READY);
    // 未就绪快照下：观测事实不能自称 READY；若 when 为真则说明快照已经满足前提（自相矛盾）
    assert.doesNotMatch(observed, /READY/, `${control.label} 在未就绪快照下不得观测到 READY（实际：${observed}）`);
    assert.equal(active, false, `${control.label} 在未就绪快照下不应判定为已满足前提`);
    const reason = verifyScript.buildSkippedReason(control, SNAP_NOT_READY);
    assert.equal(verifyScript.skippedReasonContradicts(reason, observed), false, `${control.label} 的 SKIPPED 原因与快照矛盾`);
    assert.ok(reason.includes(observed), `${control.label} 的 SKIPPED 原因必须原样引用当前快照事实`);
  }
});

test('UIA 脚本（T18）：快照确实就绪时条件控件不再 SKIPPED（观测器不会永远跳过）', () => {
  for (const control of verifyScript.CONDITIONAL_CONTROLS) {
    assert.equal(control.when(SNAP_READY), true, `${control.label} 在就绪快照下必须判定为满足前提，否则等于永远跳过`);
  }
  assert.match(verifyScript.observeReferenceImage(SNAP_READY), /参考图状态：READY/);
  assert.match(verifyScript.observeCandidateView(SNAP_READY), /已就绪/);
  assert.match(verifyScript.observeExportBinding(SNAP_READY), /导出同源判据：READY/);
});

test('UIA 脚本（T18）：导出判据状态只按无障碍树里真读得到的子块推断（NOT_ADOPTED / READY / 读不到）', () => {
  // 真实面板里 ws-export-binding-headline 的 name 只有静态 aria-label（「导出同源判据标题」），
  // 状态文本本身不可读，所以必须按“哪个子块渲染了”来推断，且推不出就如实说读不到。
  const notAdopted = fakeSnap([
    { role: 'status', name: '导出同源判据' , automationId: 'ws-export-binding' },
    { automationId: 'ws-export-binding-headline', name: '导出同源判据标题' },
    { automationId: 'ws-export-not-adopted-hint', role: 'group', name: '导出禁用原因' },
  ]);
  assert.match(verifyScript.observeExportBinding(notAdopted), /NOT_ADOPTED/);
  assert.doesNotMatch(verifyScript.observeExportBinding(notAdopted), /READY/);

  const ready = fakeSnap([
    { role: 'status', name: '导出同源判据', automationId: 'ws-export-binding' },
    { automationId: 'ws-export-binding-headline', name: '导出同源判据标题' },
    { automationId: 'ws-export-source-digest', name: '源码树 treeDigest：sha256:aaaa' },
    { automationId: 'ws-export-tree-digest', name: '派生导出树 exportTreeDigest：sha256:bbbb' },
  ]);
  assert.match(verifyScript.observeExportBinding(ready), /READY/);

  const unreadable = fakeSnap([{ automationId: 'ws-export-binding-headline', name: '导出同源判据标题' }]);
  assert.match(verifyScript.observeExportBinding(unreadable), /读不到/);
  assert.doesNotMatch(verifyScript.observeExportBinding(unreadable), /READY/);

  // 三种推断都不得与真实快照矛盾
  for (const snap of [notAdopted, ready, unreadable]) {
    for (const control of verifyScript.CONDITIONAL_CONTROLS) {
      const observed = control.observe(snap);
      const reason = verifyScript.buildSkippedReason(control, snap);
      assert.equal(verifyScript.skippedReasonContradicts(reason, observed), false, `${control.label} 在 ${observed} 下文案矛盾`);
    }
  }
});

test('UIA 脚本（T18）：脚本源码里不再出现 whenLabel / 前置不成立，且断言条数与验收口径一致', () => {
  const source = FS.readFileSync(VERIFY_SCRIPT_FILE, 'utf8');
  assert.doesNotMatch(source, /whenLabel/, '旧的 whenLabel 写法必须清除');
  assert.doesNotMatch(source, /前置不成立[：:]/, '不许再用“前置不成立：…”这种反读措辞');
  // T19 口径：必需控件 30（27 + 3 个「读值」状态节点） + 条件控件 5 + 如实口径 7 + 禁止口径 4
  // E-ALL-FIX：+2 必需控件（版本树导出执行器 NOT_RUN 读值 / 四检查触发归属）→ 32
  assert.equal(verifyScript.REQUIRED_CONTROLS.length, 32, '必需控件 32 条（30 + E-F3 执行器读值 + E-F2 检查归属）');
  assert.equal(verifyScript.CONDITIONAL_CONTROLS.length, 5, '条件控件 5 条（上限 5）');
  assert.equal(verifyScript.REQUIRED_TRUTHFUL_TEXTS.length, 7, '如实口径 7 条（导出 4 + 微信 1 + 版本 1 + 参考图资产绑定 1）');
  assert.equal(verifyScript.FORBIDDEN_TEXTS.length, 4, '禁止口径 4 条');
  // require 不得触发 UIA 调用（必须保留 require.main 守卫，测试才能安全引入）
  assert.match(source, /if \(require\.main === module\)/, '脚本必须有 require.main 守卫');
});

/* ------------------------------------------------------------------ */
/* 7. T19：导出状态值必须被 UIA 直接读到（名称带值，脚本直接读值）        */
/* ------------------------------------------------------------------ */

test('T19 模型：exportBindingLabels 把真实状态值写进可读名称，状态一变名称就变', async () => {
  const { model } = await loadModules();
  const notAdopted = model.exportBindingLabels(model.describeExportBinding(null), 'MISSING');
  assert.match(notAdopted.headline, /^导出同源判据：NOT_ADOPTED/);
  assert.match(notAdopted.explain, /^导出同源判定说明（NOT_ADOPTED）：/);
  assert.match(notAdopted.host, /^宿主导出执行器：MISSING/);

  const ready = model.exportBindingLabels(model.describeExportBinding({
    status: 'READY',
    adoptedVersionId: 'ver-2',
    currentVersionId: 'ver-2',
    sourceTreeDigest: EXPORT_DIGESTS.sourceTreeDigest,
    exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
    matchesSubmission: true,
    hostExecutor: 'READY',
  }), 'READY');
  assert.match(ready.headline, /^导出同源判据：READY（已采用 ver-2）/);
  assert.match(ready.explain, /^导出同源判定说明（READY）：/);
  assert.match(ready.host, /^宿主导出执行器：READY/);

  const stale = model.exportBindingLabels(model.describeExportBinding({ status: 'STALE', note: '当前版本已不是 ver-2' }), 'MISSING');
  assert.match(stale.headline, /^导出同源判据：STALE/);
  assert.match(stale.explain, /^导出同源判定说明（STALE）：/);
  // 状态变化 → 三个名称全部随之变化（不是同一串静态文案）
  assert.notEqual(notAdopted.headline, ready.headline);
  assert.notEqual(notAdopted.explain, ready.explain);
  assert.notEqual(notAdopted.host, ready.host);
  assert.notEqual(stale.headline, notAdopted.headline);
});

test('T19 渲染：三个状态节点的 aria 名称就是真实状态值（UIA 直接读得到）', async () => {
  const { model } = await loadModules();
  const notAdopted = renderView({
    state: buildState(model, {}),
    actions: {},
    exportHost: { executor: 'MISSING', note: '本应用未接 Composer 导出执行器' },
  });
  assert.match(notAdopted, /id="ws-export-binding-headline" aria-label="导出同源判据：NOT_ADOPTED"/, '标题名称必须带 NOT_ADOPTED');
  assert.match(notAdopted, /id="ws-export-binding-explain" aria-label="导出同源判定说明（NOT_ADOPTED）：/, '说明名称必须带状态值');
  assert.match(notAdopted, /id="ws-export-host-status" aria-label="宿主导出执行器：MISSING（/, '宿主名称必须带 MISSING');

  const ready = renderView({
    state: buildState(model, {
      adopt: { status: 'ADOPTED', data: { adoptedVersionId: 'ver-2', currentVersionId: 'ver-2', treeDigest: EXPORT_DIGESTS.sourceTreeDigest }, at: null },
      exportBinding: model.normalizeExportBinding({
        status: 'READY',
        adoptedVersionId: 'ver-2',
        currentVersionId: 'ver-2',
        sourceTreeDigest: EXPORT_DIGESTS.sourceTreeDigest,
        exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
        matchesSubmission: true,
        hostExecutor: 'MISSING',
      }),
    }),
    actions: {},
  });
  assert.match(ready, /id="ws-export-binding-headline" aria-label="导出同源判据：READY（已采用 ver-2）"/);
  assert.match(ready, /id="ws-export-binding-explain" aria-label="导出同源判定说明（READY）：/);
  // 状态变化后名称确实不同（同一个 id，名字跟着状态走）
  assert.notEqual(
    notAdopted.match(/id="ws-export-binding-headline" aria-label="([^"]*)"/)[1],
    ready.match(/id="ws-export-binding-headline" aria-label="([^"]*)"/)[1],
  );
  // 仍然不许出现「已导出」正向结论
  for (const html of [notAdopted, ready]) {
    assert.doesNotMatch(html, /已导出成功|导出完成|已导出：/);
  }
});

test('T19 脚本：如实口径里导出三项改成直接读值（pattern 断言），并含未采用=NOT_ADOPTED', () => {
  const byId = (id) => verifyScript.REQUIRED_TRUTHFUL_TEXTS.filter((item) => item.automationId === id);
  const headline = byId('ws-export-binding-headline');
  assert.equal(headline.length, 1, '必须有 headline 读值口径');
  assert.ok(headline[0].pattern instanceof RegExp, 'headline 口径必须是正则读值');
  assert.match('导出同源判据：NOT_ADOPTED', headline[0].pattern);
  assert.match('导出同源判据：READY（已采用 ver-2）', headline[0].pattern);
  assert.doesNotMatch('导出同源判据标题', headline[0].pattern, '旧静态标签不能被当成状态值');

  const explain = byId('ws-export-binding-explain');
  assert.equal(explain.length, 1);
  assert.match('导出同源判定说明（NOT_ADOPTED）：尚未采用…', explain[0].pattern);

  const host = byId('ws-export-host-status');
  assert.equal(host.length, 1);
  assert.match('宿主导出执行器：MISSING（未接宿主执行器…）', host[0].pattern);
  assert.match('宿主导出执行器：READY（已接宿主执行器）', host[0].pattern);
  assert.doesNotMatch('宿主导出执行器状态', host[0].pattern, '旧静态标签不能被当成状态值');

  // 未采用必须读得到 NOT_ADOPTED
  const notAdoptedEntry = verifyScript.REQUIRED_TRUTHFUL_TEXTS.find((item) => item.text === '尚未采用，无导出判据');
  assert.ok(notAdoptedEntry, '必须有「尚未采用，无导出判据」口径');

  // 必需控件里三个读值节点必须都在（27 → 30 的来源）
  for (const id of ['ws-export-binding-headline', 'ws-export-binding-explain', 'ws-export-host-status']) {
    assert.ok(verifyScript.REQUIRED_CONTROLS.some((item) => item.automationId === id), `必需控件必须包含 ${id}`);
  }

  // observeExportBinding 首选直接读值，不再只靠反推
  const directRead = fakeSnap([{ automationId: 'ws-export-binding-headline', name: '导出同源判据：STALE' }]);
  assert.equal(verifyScript.observeExportBinding(directRead), '导出同源判据：STALE');
});

/* ------------------------------------------------------------------ */
/* 8. T20：参考图必须经既有资产链拿 assetId，禁止静默降级为纯文本        */
/* ------------------------------------------------------------------ */

const PICKED_ASSET_ID = 'a_0123456789abcdef';

function fakePicker(result) {
  const calls = [];
  const fn = async (context) => {
    calls.push(context);
    return typeof result === 'function' ? result(context) : result;
  };
  fn.calls = calls;
  return fn;
}

test('T20 资产链：pickReferenceImage 走 picker → assetId 落到 image，状态 READY 且带短引用', async () => {
  const { controller, model } = await loadModules();
  const picker = fakePicker({
    ok: true,
    asset: { assetId: PICKED_ASSET_ID, name: 'classic-noblock-menu.png', bytes: 104327, mime: 'image/png' },
    previewUrl: '',
  });
  const { bridge, calls } = createFakeFacade();
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1', pickReferenceImage: picker });

  const result = await run.actions.pickReferenceImage();
  assert.equal(result.ok, true);
  assert.deepEqual(picker.calls, [{ projectId: 'proj-1' }], 'picker 只收 projectId（不传路径/base64）');
  const image = run.getState().image;
  assert.equal(image.assetId, PICKED_ASSET_ID);
  assert.equal(image.state, 'READY');
  assert.equal(image.name, 'classic-noblock-menu.png');
  assert.equal(run.getState().consent.required, true);

  const described = model.describeReferenceImage(image);
  assert.equal(described.state, 'READY', '有 assetId 才允许 READY');
  assert.equal(described.assetBound, true);
  assert.match(described.assetShortId, /^asset …/);
  assert.match(described.text, /已登记为项目资产（asset …/);
  // 只暴露尾 8 位，不暴露完整 id 之外的任何路径/data URL
  assert.ok(!described.text.includes(PICKED_ASSET_ID), '文案只给短引用，不给完整 assetId');
  assert.equal(findCall(calls, 'runTurn').length, 0, '选图本身不发起 runTurn');
});

test('T20 payload：选图后 run() 的 runTurn payload 真的带 imageAssetIds:[assetId]', async () => {
  const { controller } = await loadModules();
  const picker = fakePicker({ ok: true, asset: { assetId: PICKED_ASSET_ID, name: 'ref.png', bytes: 2048, mime: 'image/png' }, previewUrl: '' });
  const { bridge, calls } = createFakeFacade({
    runTurn: () => ({ ok: true, data: runTurnData() }),
    getAttempt: () => ({ ok: true, data: { turnBudget: turnBudgetData() } }),
    getCandidateView: () => ({ ok: true, data: candidateData() }),
  });
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1', pickReferenceImage: picker });
  run.actions.setUtterance('把菜单页顶部换成大图');
  await run.actions.pickReferenceImage();
  run.actions.setConsent(true);
  await run.actions.run();

  const runCalls = findCall(calls, 'runTurn');
  assert.equal(runCalls.length, 1);
  const payload = runCalls[0].payload;
  assert.deepEqual(payload, {
    projectId: 'proj-1',
    targetPage: 'menu',
    utterance: '把菜单页顶部换成大图',
    imageAssetIds: [PICKED_ASSET_ID],
  });
  assert.deepEqual(Object.keys(payload).sort(), ['imageAssetIds', 'projectId', 'targetPage', 'utterance']);
  assert.equal(run.getState().runDispatchedImage, true, '带图运行必须记账为 true');
  // 不允许把 data URL / 绝对路径塞进 payload
  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /data:image/);
  assert.doesNotMatch(serialized, /[A-Za-z]:\\\\/);
});

test('T20 不静默降级：没有 assetId 时状态 BLOCKED，run() 不发 runTurn 也不声称带图', async () => {
  const { controller, model } = await loadModules();
  const { bridge, calls } = createFakeFacade({ runTurn: () => ({ ok: true, data: runTurnData() }) });
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1' });
  run.actions.setUtterance('把菜单页顶部换成大图');
  run.actions.setConsent(true);
  const selected = run.actions.selectReferenceImage({ name: 'ref.png', bytes: 2048, mime: 'image/png', previewUrl: 'data:image/png;base64,AAAA' });

  assert.equal(selected.ok, false);
  assert.equal(selected.reason, 'asset-required');
  assert.equal(run.getState().image.state, 'BLOCKED');
  assert.equal(run.getState().consent.required, false, '没绑定资产就不谈 consent');
  assert.equal(model.describeReferenceImage(run.getState().image).state, 'BLOCKED', '只有本地预览 → BLOCKED，绝不 READY');

  await run.actions.run();
  assert.equal(findCall(calls, 'runTurn').length, 0, '没有 assetId 时一次都不许发 runTurn');
  assert.equal(run.getState().run, null);
  assert.equal(run.getState().runDispatchedImage, false);
  assert.equal(run.getState().error.code, 'UI_IMAGE_ASSET_REQUIRED');
  assert.equal(run.getState().error.kind, 'blocked');
});

test('E-F1 不许绕过：没有 assetId 时不存在「确认纯文本运行」勾选，run() 恒被拦（runTurn=0）', async () => {
  const { controller, model } = await loadModules();
  const { bridge, calls } = createFakeFacade({
    runTurn: () => ({ ok: true, data: runTurnData() }),
    getAttempt: () => ({ ok: true, data: { turnBudget: turnBudgetData() } }),
    getCandidateView: () => ({ ok: true, data: candidateData() }),
  });
  const run = controller.createWorkspaceAgentRun({ facade: bridge, projectId: 'proj-1' });
  // 1) controller 不得再暴露“纯文本确认”动作（那是 E-F1 明确禁止的绕过口子）
  assert.equal(typeof run.actions.setImageTextOnlyConfirmed, 'undefined', '不许存在 setImageTextOnlyConfirmed 绕过口子');
  assert.equal('imageTextOnlyConfirmed' in run.getState(), false, '状态里不许再留 imageTextOnlyConfirmed');

  run.actions.setUtterance('把菜单页顶部换成大图');
  run.actions.selectReferenceImage({ name: 'ref.png', bytes: 2048, mime: 'image/png' });
  run.actions.setConsent(true);
  await run.actions.run();
  assert.equal(findCall(calls, 'runTurn').length, 0, '未绑定资产的参考图 → 一次 runTurn 都不许发');
  assert.equal(run.getState().error.code, 'UI_IMAGE_ASSET_REQUIRED');
  assert.match(run.getState().error.message, /不允许运行/);

  // 2) 用户若不想要图，只能先「移除」：那时 image=null，纯文本运行才允许，且明示视觉分析 NOT_RUN
  run.actions.removeReferenceImage();
  await run.actions.run();
  const runCalls = findCall(calls, 'runTurn');
  assert.equal(runCalls.length, 1, '移除参考图后纯文本运行可以发');
  assert.deepEqual(Object.keys(runCalls[0].payload).sort(), ['projectId', 'targetPage', 'utterance'], '纯文本 payload 不含 imageAssetIds');
  assert.equal(run.getState().runDispatchedImage, false);
  const notice = run.getState().notices.find((item) => item.kind === 'image-not-run');
  assert.ok(notice, '纯文本运行必须留痕');
  assert.match(notice.message, /视觉分析 NOT_RUN/);
  assert.match(notice.message, /不得声称「按图修改」/);
  assert.equal(model.describeReferenceImage(run.getState().image).state, 'MISSING');
});

test('E-F1 RunControlBar：未绑定资产时按钮 disabled，且禁用原因可读（不是只置灰）', async () => {
  const { model } = await loadModules();
  const unboundState = buildState(model, {
    utterance: '把菜单页顶部换成大图',
    image: {
      name: 'ref.png', bytes: 2048, mime: 'image/png', assetId: null, state: 'BLOCKED', code: 'UI_IMAGE_ASSET_REQUIRED', reason: '参考图未绑定项目资产（BLOCKED）',
    },
    consent: { granted: false, required: false },
  });
  const html = renderView({ state: unboundState, actions: {}, onRun: () => {} });
  assert.match(html, /id="ws-run-button"[^>]*disabled/, 'RunControlBar 的运行按钮必须 disabled');
  assert.match(html, /aria-label="运行禁用原因"/);
  assert.match(html, /参考图未绑定项目资产（UI_IMAGE_ASSET_REQUIRED）/);
  assert.match(html, /不允许运行/);
  assert.doesNotMatch(html, /ws-image-text-only-confirm/, '面板不得提供“确认纯文本运行”勾选');
  assert.match(html, /id="ws-image-asset-required-note"/, '必须给出可读的登记路径说明');

  // 反例：登记好资产并同意后按钮才可点（否则上面的断言可能一直靠 disabled 通过）
  const readyState = buildState(model, {
    utterance: '把菜单页顶部换成大图',
    image: { name: 'ref.png', bytes: 2048, mime: 'image/png', assetId: PICKED_ASSET_ID, state: 'READY' },
    consent: { granted: true, required: true },
  });
  const readyHtml = renderView({ state: readyState, actions: {}, onRun: () => {} });
  assert.doesNotMatch(readyHtml, /id="ws-run-button"[^>]*disabled/, '已绑定资产 + consent → 运行按钮可点');
  assert.match(readyHtml, /可以运行：/);
});

test('T20 picker 失败/取消/未注入：都不许变 READY，且如实报原因', async () => {
  const { controller } = await loadModules();

  // 1) 失败
  const failPicker = fakePicker({ ok: false, reason: 'ATTACH_FAILED', message: '把参考图存进项目资产失败，请重试' });
  const failRun = controller.createWorkspaceAgentRun({ facade: createFakeFacade().bridge, projectId: 'proj-1', pickReferenceImage: failPicker });
  await failRun.actions.pickReferenceImage();
  assert.equal(failRun.getState().image.state, 'BLOCKED');
  assert.match(failRun.getState().image.reason, /存进项目资产失败/);
  assert.equal(failRun.getState().error.code, 'UI_IMAGE_ASSET_REQUIRED');

  // 2) 用户取消（没有旧图）→ 保持没有图，不许伪造 READY
  const cancelPicker = fakePicker({ ok: false, cancelled: true });
  const cancelRun = controller.createWorkspaceAgentRun({ facade: createFakeFacade().bridge, projectId: 'proj-1', pickReferenceImage: cancelPicker });
  const cancelled = await cancelRun.actions.pickReferenceImage();
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelRun.getState().image, null, '取消不改已有状态');
  assert.equal(cancelRun.getState().error, null);

  // 3) 输入框兜底选出的旧图（无 assetId）+ 取消换图 → 仍是 BLOCKED
  cancelRun.actions.selectReferenceImage({ name: 'old.png', bytes: 1024, mime: 'image/png' });
  await cancelRun.actions.pickReferenceImage();
  assert.equal(cancelRun.getState().image.state, 'BLOCKED', '取消换图不许把旧的未绑定图升级成 READY');

  // 4) 没注入 picker（浏览器模式）→ 明确 DESKTOP_REQUIRED，不静默降级
  const plainRun = controller.createWorkspaceAgentRun({ facade: createFakeFacade().bridge, projectId: 'proj-1' });
  await plainRun.actions.pickReferenceImage();
  assert.equal(plainRun.getState().image.state, 'BLOCKED');
  assert.match(plainRun.getState().image.reason, /浏览器模式/);
  assert.equal(plainRun.getState().error.code, 'UI_IMAGE_ASSET_REQUIRED');
});

test('T20 渲染：状态徽标带资产短引用或 BLOCKED，且不提供任何纯文本绕过勾选', async () => {
  const { model } = await loadModules();

  const bound = renderView({
    state: buildState(model, {
      image: { name: 'ref.png', bytes: 2048, mime: 'image/png', assetId: PICKED_ASSET_ID, state: 'READY', previewUrl: '' },
      consent: { granted: false, required: true },
    }),
    actions: {},
  });
  assert.match(bound, /id="ws-reference-image-state"[^>]*data-image-state="READY"/);
  assert.match(bound, /aria-label="参考图状态：READY（asset …89abcdef，已绑定项目资产）"/);
  assert.match(bound, /已登记为项目资产（asset …89abcdef）/);
  assert.doesNotMatch(bound, new RegExp(PICKED_ASSET_ID), 'UI 不给完整 assetId');
  assert.doesNotMatch(bound, /ws-image-text-only-confirm/, '已绑定资产时不需要纯文本确认');

  const unbound = renderView({
    state: buildState(model, {
      image: { name: 'ref.png', bytes: 2048, mime: 'image/png', assetId: null, state: 'BLOCKED', code: 'UI_IMAGE_ASSET_REQUIRED', reason: '参考图未绑定项目资产（BLOCKED）' },
      consent: { granted: false, required: false },
    }),
    actions: {},
  });
  assert.match(unbound, /id="ws-reference-image-state"[^>]*data-image-state="BLOCKED"/);
  assert.match(unbound, /aria-label="参考图状态：BLOCKED（未绑定项目资产，见下方原因）"/);
  // E-F1 第 5 条：未绑定资产时**不许**提供“确认纯文本运行”的绕过勾选
  assert.doesNotMatch(unbound, /ws-image-text-only-confirm/, '不许提供确认纯文本运行的绕过口子');
  assert.doesNotMatch(unbound, /确认本轮以纯文本运行/, '不许出现纯文本确认文案');
  assert.match(unbound, /id="ws-image-asset-required-note"/, '未绑定资产必须给出可读原因与登记路径');
  assert.match(unbound, /data-asset-bound="false"/);
});

test('T20 脚本：新增「参考图必须绑定项目资产」读值口径（裸 READY 不算通过）', () => {
  const entry = verifyScript.REQUIRED_TRUTHFUL_TEXTS.find((item) => item.automationId === 'ws-reference-image-state');
  assert.ok(entry, '必须有参考图状态读值口径');
  assert.ok(entry.pattern instanceof RegExp);
  assert.match('参考图状态：READY（asset …89abcdef，已绑定项目资产）', entry.pattern, '注入资产后 READY 必须带短引用');
  assert.match('参考图状态：BLOCKED（未绑定项目资产，见下方原因）', entry.pattern, '无资产必须能读成 BLOCKED');
  assert.match('参考图状态：MISSING（还没有选图）', entry.pattern);
  assert.doesNotMatch('参考图状态：READY', entry.pattern, '裸 READY（没有资产短引用）不算通过');
  // 必需控件里那个状态节点必须带稳定 id（UIA automation_id）
  const control = verifyScript.REQUIRED_CONTROLS.find((item) => item.automationId === 'ws-reference-image-state');
  assert.ok(control, '必需控件必须包含 ws-reference-image-state');
});

test('T20 App 集成：参考图选图接到既有资产链（pickImages → attachImages → assetId）', () => {
  const source = fs.readFileSync(APP_FILE, 'utf8');
  assert.match(source, /const handleWorkspacePickReferenceImage = useCallback\(async/, 'App 必须提供资产链 picker（且用 useCallback 固定 identity）');
  assert.match(source, /service\.pickImages\(1\)/, 'picker 必须调既有 pickImages(1)');
  assert.match(source, /service\.attachImages\(targetProjectId, \[item\.token\]\)/, 'picker 必须调既有 attachImages 落盘');
  assert.match(source, /assetId: asset\.assetId/, 'picker 必须把附着返回的 assetId 交回面板');
  assert.match(source, /onPickReferenceImage=\{handleWorkspacePickReferenceImage\}/, '面板必须拿注入的 picker');
  assert.match(source, /service\.mode !== 'desktop'/, '浏览器模式必须显式拒绝（不静默降级）');
  // picker 也必须在 panelCards 之前定义（同 TDZ 回归点）
  const panelCardsAt = source.indexOf('const panelCards = useMemo(');
  const pickerAt = source.indexOf('const handleWorkspacePickReferenceImage =');
  assert.ok(pickerAt > 0 && pickerAt < panelCardsAt, 'handleWorkspacePickReferenceImage 必须在 panelCards 之前定义（防 TDZ 白屏）');
  // T20 回归：picker 必须 useCallback 稳定 identity；hook 必须用 ref 兜住 picker，
  // 否则 controller 每次渲染重建 → 挂载 effect 反复 setState → 无限渲染（窗口 a11y 树建不出来）
  assert.match(source, /const handleWorkspacePickReferenceImage = useCallback\(async/, 'picker 必须用 useCallback 固定 identity');
  const wrapperSource = fs.readFileSync(path.join(REPO, 'src', 'hooks', 'useWorkspaceAgentRun.js'), 'utf8');
  assert.match(wrapperSource, /useRef\(onPickReferenceImage\)/, 'hook 必须把 picker 放进 ref（不参与 useMemo 依赖）');
  assert.match(wrapperSource, /\[facade, projectId, onExport, hasPicker\]/, 'controller 依赖必须是稳定的 hasPicker 布尔值');
  assert.doesNotMatch(wrapperSource, /\[facade, projectId, onExport, onPickReferenceImage\]/, 'controller 依赖里不许直接放 picker 本体（否则每次渲染重建 → 无限渲染）');
  // 面板/hook 不得直接碰 window.smartStore（只经 App 注入）
  // 面板/hook 不得直接碰 window.smartStore，也不得自己调资产链（只吃 App 注入的 picker）。
  // 只检查**代码**：注释里说明这套链路的文字不算违规。
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const panelSource = stripComments(fs.readFileSync(path.join(REPO, 'src', 'components', 'agent', 'workspace', 'WorkspacePanel.jsx'), 'utf8'));
  const hookSource = stripComments(fs.readFileSync(path.join(REPO, 'src', 'hooks', 'workspaceAgentRun.mjs'), 'utf8'));
  for (const text of [panelSource, hookSource]) {
    assert.doesNotMatch(text, /window\.smartStore/, '面板/hook 不得直接读 window.smartStore（只能吃 App 注入）');
    assert.doesNotMatch(text, /\.(pickImages|attachImages)\(/, '面板/hook 不自己调资产链，只吃注入的 picker');
  }
});

/* ------------------------------------------------------------------ */
/* 9. E-F2：四检查由 Agent/Runtime 触发，UI 只读（不新增触发入口）        */
/* ------------------------------------------------------------------ */

test('E-F2 候选面板：明示四检查由 Agent/Runtime 触发、UI 只读，且没有任何检查触发入口', async () => {
  const { model } = await loadModules();
  const candidate = model.normalizeCandidateView(candidateData());
  const html = renderView({ state: buildState(model, { candidate, candidateStatus: 'READY' }), actions: {} });

  assert.match(html, /id="ws-checks-ownership"/, '必须有检查触发归属说明');
  assert.match(html, /四项检查由 Agent \/ Runtime 在运行与修复回合里触发/);
  assert.match(html, /本面板只读展示/);
  assert.match(html, /不提供「重跑检查」入口/);
  // UI 侧不能出现任何“重跑/触发检查”的控件
  assert.doesNotMatch(html, /id="ws-rerun-checks/, '不许新增重跑检查按钮');
  assert.doesNotMatch(html, />重跑检查</, '不许出现“重跑检查”按钮文案');

  // facade 方法名不等于 UI 入口：controller 里不得调用 runCheck/verifyWechat
  const controllerSource = fs.readFileSync(CONTROLLER_FILE, 'utf8');
  assert.doesNotMatch(controllerSource, /facade\.(runCheck|verifyWechat)/, 'hook 不得直接调用 runCheck/verifyWechat（检查只能在 Runtime 内触发）');
});

test('E-F2 空 checks：一律读作 NOT_RUN，不得显示成 PASS', async () => {
  const { model } = await loadModules();
  const empty = model.normalizeCandidateView(candidateData({ checks: [] }));
  assert.equal(empty.checks.length, 0);
  const html = renderView({ state: buildState(model, { candidate: empty, candidateStatus: 'READY' }), actions: {} });
  assert.match(html, /id="ws-checks-not-run"[^>]*data-checks-state="NOT_RUN"/);
  assert.match(html, /四项检查：NOT_RUN/);
  assert.match(html, /空 checks 不是 PASS/);
  assert.doesNotMatch(html, /ws-checks-list/, '没有检查事实时不许渲染检查列表');

  // 没有候选视图时同样只能读 NOT_RUN
  const noCandidate = renderView({ state: buildState(model, { candidate: null, candidateStatus: 'NOT_RUN' }), actions: {} });
  assert.match(noCandidate, /还没有候选视图（NOT_RUN）/);
  assert.match(noCandidate, /id="ws-checks-not-run"/);
  assert.match(noCandidate, /id="ws-checks-ownership"/);
});

/* ------------------------------------------------------------------ */
/* 10. E-CLOSE：adopted 版本树导出执行器可用性与真实执行状态              */
/* ------------------------------------------------------------------ */

test('E-CLOSE 版本面板：执行器已接线但未调用时为 NOT_RUN，项目入口仍明确是组合计划', async () => {
  const { model } = await loadModules();
  const exported = model.normalizeExportBinding({
    status: 'READY',
    adoptedVersionId: 'v2',
    currentVersionId: 'v2',
    sourceTreeDigest: 'sha256:0394b74079564a5f',
    exportTreeDigest: 'sha256:f818dd6b58de69ba',
    exportRelative: 'verification/dry-run',
    hostExecutor: 'READY',
    at: '2026-11-26T00:00:00.000Z',
  });
  const html = renderView({
    state: buildState(model, {
      adopt: { status: 'ADOPTED', data: { adoptedVersionId: 'v2' }, at: null },
      exportBinding: exported,
      run: { runId: 'frun-1', turnId: 'turn-1', attemptId: 'attempt-1', state: 'succeeded', imageDispatched: true },
    }),
    actions: {},
    onOpenProjectExport: () => {},
  });

  assert.match(html, /adoptedVersionId/);
  assert.match(html, /源码树 treeDigest/);
  assert.match(html, /派生导出树 exportTreeDigest/);
  assert.match(html, /id="ws-export-executor-not-run"[^>]*data-export-executor-state="NOT_RUN"/);
  assert.match(html, /执行器已接线；本次导出 NOT_RUN/);
  assert.doesNotMatch(html, /导出执行器：MISSING \/ NOT_RUN/);
  assert.match(html, /id="ws-export-project-entry-note"/);
  assert.match(html, /导出项目组合计划（Composer plan）/);
  assert.match(html, /不是本面板展示的 adopted 版本树/);
  assert.doesNotMatch(html, /已导出成功/);
  assert.doesNotMatch(html, /导出完成/);
  assert.doesNotMatch(html, /已导出：/);
});

test('E-CLOSE 导出可用性：包装方法存在但真实桥缺失时仍是 MISSING', async () => {
  const { controller } = await loadModules();
  const fake = createFakeFacade();
  fake.bridge.exportAdoptedVersion = async () => ({ ok: true, data: {} });
  const run = controller.createWorkspaceAgentRun({ facade: fake.bridge, projectId: 'proj-1' });
  await run.actions.refreshExportBinding();
  assert.equal(run.getState().exportBinding.hostExecutor, 'MISSING');

  fake.bridge.exportExecutorAvailable = true;
  await run.actions.refreshExportBinding();
  assert.equal(run.getState().exportBinding.hostExecutor, 'READY');
});

test('E-CLOSE 导出行为：主进程完整事实才进入 EXPORTED，并传回同一 attempt 身份', async () => {
  const { controller } = await loadModules();
  const { run, facade } = await adoptedController(controller, adoptHandlersWith());
  const calls = [];
  facade.bridge.exportExecutorAvailable = true;
  facade.bridge.exportAdoptedVersion = async (payload) => {
    calls.push(payload);
    return {
      ok: true,
      data: {
        status: 'EXPORTED',
        targetToken: '__default__',
        targetName: 'adopted-proj-1-ver-2',
        fileCount: 146,
        exportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
        sourceExportTreeDigest: EXPORT_DIGESTS.exportTreeDigest,
        appid: { kind: 'touristappid' },
      },
    };
  };
  const result = await run.actions.exportCandidate();
  assert.equal(result.ok, true);
  assert.equal(run.getState().export.status, 'EXPORTED');
  assert.equal(run.getState().export.fileCount, 146);
  assert.equal(run.getState().export.targetName, 'adopted-proj-1-ver-2');
  assert.deepEqual(calls[0], {
    projectId: 'proj-1',
    runId: 'frun-1',
    turnId: 'turn-1',
    attemptId: 'attempt-1',
    targetToken: '__default__',
  });
});

test('E-CLOSE 导出行为：桥返回失败或事实不完整都不能写 EXPORTED', async () => {
  const { controller } = await loadModules();
  const { run, facade } = await adoptedController(controller, adoptHandlersWith());
  facade.bridge.exportExecutorAvailable = true;
  facade.bridge.exportAdoptedVersion = async () => ({
    ok: false,
    code: 'AGENT_EXPORT_TARGET_NOT_EMPTY',
    message: '目标目录非空',
  });
  await run.actions.exportCandidate();
  assert.equal(run.getState().export.status, 'FAILED');
  assert.equal(run.getState().export.code, 'AGENT_EXPORT_TARGET_NOT_EMPTY');

  facade.bridge.exportAdoptedVersion = async () => ({ ok: true, data: { status: 'EXPORTED' } });
  await run.actions.exportCandidate();
  assert.equal(run.getState().export.status, 'FAILED');
  assert.match(run.getState().export.note, /没有返回完整导出事实/);
});
