'use strict';

/**
 * 参考图重构的项目级恢复：
 * - 快照只保留白名单字段，图片正文/预览 dataURL/绝对路径不落盘；
 * - 重开项目恢复识别、草稿和候选，但绝不自动重跑；
 * - 在途状态转成明确的 interrupted/partial，不假装完成；
 * - 未采用候选必须带主进程只读复核结果，复核失败只清候选、保留识别结果。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const REPO = path.resolve(__dirname, '..');

async function loadSession() {
  return import(pathToFileURL(path.join(REPO, 'src', 'domain', 'frontendReconstructSession.mjs')).href);
}
async function loadDomain() {
  return import(pathToFileURL(path.join(REPO, 'src', 'domain', 'frontendReconstruct.mjs')).href);
}
async function loadStages() {
  return import(pathToFileURL(path.join(REPO, 'src', 'domain', 'flowStages.mjs')).href);
}
async function loadConstants() {
  return import(pathToFileURL(path.join(REPO, 'src', 'state', 'constants.mjs')).href);
}

function draftFixture(extra = {}) {
  return {
    schemaVersion: 'frontend-pack-draft.v1',
    displayName: '参考图首页候选',
    pages: [{ pageId: 'home', nodes: [{ type: 'slot', slotId: 'home-hero' }], styles: [], pageJson: {} }],
    ...extra,
  };
}

function analysisFixture(overrides = {}) {
  return {
    status: 'planned',
    runId: 'frun-session-1',
    summary: '顶部搜索 + 双列菜品卡片',
    pages: [{
      pageId: 'home',
      layout: 'grid',
      targetSize: { width: 750, height: 1400 },
      regions: [{ id: 'r1', type: 'header', order: 0, confidence: 0.9, children: [] }],
    }],
    visual: { theme: { primaryColor: '#ff6600' }, sizes: {}, density: 'comfortable' },
    mustKeep: [],
    approximate: [],
    unsupported: [],
    unknownRegions: [],
    lowConfidence: [],
    inferredInteractions: [],
    coverage: {
      status: 'covered',
      requiredCapabilities: [],
      missingCapabilities: [],
      coveredBy: {},
      risks: [],
      degradations: [],
    },
    draft: draftFixture(),
    questions: [],
    trace: [],
    meta: { model: 'test-model' },
    ...overrides,
  };
}

function candidateFixture() {
  return {
    candidateId: 'fr-cand-1',
    candidateVersion: '1.0.0',
    attempt: 1,
    status: 'committed',
    pages: ['home'],
    files: 4,
    digest: 'sha256:' + 'a'.repeat(64),
    degradations: [],
  };
}

function staticFixture(overrides = {}) {
  return {
    ok: true,
    code: null,
    summary: 'Composer P0–P6 与小程序静态检查通过',
    checks: [{ id: 'composer', status: 'pass', message: '' }],
    issues: [],
    repairs: 0,
    repairStatus: 'not_needed',
    ...overrides,
  };
}

async function stateFixture(overrides = {}) {
  const domain = await loadDomain();
  const base = domain.createInitialFrontendReconstructState();
  return {
    ...base,
    ...overrides,
    request: {
      ...base.request,
      utterance: '保留顶部搜索和双列卡片',
      targetPages: ['home'],
      image: {
        assetId: 'a_0123456789abcdef',
        name: 'reference.png',
        mediaType: 'image/png',
        bytes: 1024,
        dataBase64: 'A'.repeat(120),
        previewUrl: 'data:image/png;base64,' + 'A'.repeat(120),
      },
      ...(overrides.request || {}),
    },
  };
}

test('S-R1 快照白名单：图片只落 assetId，base64/dataURL/绝对路径/禁用键都不进项目文件', async () => {
  const session = await loadSession();
  const state = await stateFixture({
    status: 'planning',
    runId: 'frun-session-1',
    revision: 2,
    analysis: analysisFixture({
      summary: '参考图 C:\\Users\\me\\secret.png 的布局',
      draft: draftFixture({ previewDataUrl: 'data:image/png;base64,AAAA', dataBase64: 'AAAA' }),
    }),
  });
  const doc = session.pickFrontendReconstructSession(state);
  assert.deepStrictEqual(doc.request.image, {
    assetId: 'a_0123456789abcdef',
    name: 'reference.png',
    mediaType: 'image/png',
    bytes: 1024,
  });
  assert.equal(doc.analysis.draft, null, '含禁用字段的草稿必须整份丢弃');
  assert.equal(doc.analysis.summary, '参考图 [本地路径] 的布局', '绝对路径文本被脱敏，不落盘');
  const serialized = JSON.stringify(doc);
  assert.ok(!serialized.includes('data:image/'));
  assert.ok(!serialized.includes('base64'));
  assert.ok(!serialized.includes('C:\\\\Users'), '不得出现本机绝对路径');
  assert.ok(!serialized.includes('previewUrl'));
  assert.ok(!serialized.includes('dataBase64'));

  const unsafe = await stateFixture({
    status: 'planning',
    request: { image: { assetId: 'C:\\Users\\me\\secret.png', name: 'x.png', mediaType: 'image/png', bytes: 1 } },
  });
  assert.equal(session.pickFrontendReconstructSession(unsafe).request.image, null, '非资产 id 的图片引用必须丢弃');
});

test('S-R2 往返：识别结果、草稿、候选与运行时 PASS 都能恢复为 ready', async () => {
  const session = await loadSession();
  const state = await stateFixture({
    status: 'ready',
    runId: 'frun-session-1',
    revision: 3,
    analysis: analysisFixture(),
    candidate: candidateFixture(),
    staticVerification: staticFixture(),
    runtimeVerification: {
      status: 'PASS',
      code: 'PASS',
      summary: '微信运行时 PASS',
      screenshots: [{ name: 'home.png', bytes: 1200 }],
      pages: [],
      interactions: [],
      at: '2026-11-20T00:00:00.000Z',
    },
    history: [{ at: 1, stage: 'verify', status: 'done', code: 'PASS' }],
  });
  const doc = session.pickFrontendReconstructSession(state);
  const restored = session.restoreFrontendReconstructSession(doc, {
    image: state.request.image,
    candidateCheck: {
      ok: true,
      candidate: doc.candidate,
      verification: { static: doc.staticVerification, runtime: doc.runtimeVerification },
    },
  });
  assert.equal(restored.status, 'ready');
  assert.equal(restored.analysis.draft.schemaVersion, 'frontend-pack-draft.v1');
  assert.equal(restored.candidate.candidateId, 'fr-cand-1');
  assert.equal(restored.runtimeVerification.status, 'PASS');
  assert.equal(restored.request.image.assetId, 'a_0123456789abcdef');
  assert.equal(restored.revision, 3);
  assert.equal(restored.history.length, 1);
  assert.equal(restored.progress, null, '恢复后不得保留运行态进度');
  assert.equal(restored.pendingOp, null);

  const domain = await loadDomain();
  const hydrated = domain.frontendReducer(domain.createInitialFrontendReconstructState(), {
    type: 'FRONTEND_HYDRATE',
    state: restored,
  });
  assert.equal(hydrated.status, 'ready');
  assert.equal(hydrated.candidate.candidateId, 'fr-cand-1');
  assert.equal(hydrated.progress, null);
});

test('S-R3 在途状态：不自动续跑，有分析→planning；完全没有结果→failed/interrupted', async () => {
  const session = await loadSession();
  const withAnalysis = await stateFixture({
    status: 'generating',
    runId: 'frun-session-1',
    revision: 2,
    analysis: analysisFixture(),
  });
  const docA = session.pickFrontendReconstructSession(withAnalysis);
  const restoredA = session.restoreFrontendReconstructSession(docA, { image: withAnalysis.request.image });
  assert.equal(restoredA.status, 'planning');
  assert.match(restoredA.notice, /未自动继续/);
  assert.equal(restoredA.candidate, null);

  const empty = await stateFixture({ status: 'analyzing', runId: 'frun-session-1', revision: 2 });
  const docB = session.pickFrontendReconstructSession(empty);
  const restoredB = session.restoreFrontendReconstructSession(docB, { image: empty.request.image });
  assert.equal(restoredB.status, 'failed');
  assert.equal(restoredB.error.code, 'FRONTEND_RESTORE_INTERRUPTED');
  assert.match(restoredB.error.message, /明确重试/);
});

test('S-R4 候选复核失败：只清候选，识别结果与草稿保留，状态回到 planning', async () => {
  const session = await loadSession();
  const state = await stateFixture({
    status: 'partial',
    runId: 'frun-session-1',
    revision: 3,
    analysis: analysisFixture(),
    candidate: candidateFixture(),
    staticVerification: staticFixture(),
    runtimeVerification: null,
  });
  const doc = session.pickFrontendReconstructSession(state);
  const restored = session.restoreFrontendReconstructSession(doc, {
    image: state.request.image,
    candidateCheck: { ok: false, code: 'FRONTEND_VERIFICATION_MISSING', message: '候选文件缺失' },
  });
  assert.equal(restored.status, 'planning');
  assert.equal(restored.candidate, null);
  assert.ok(restored.analysis && restored.analysis.draft);
  assert.equal(restored.error.code, 'FRONTEND_CANDIDATE_UNAVAILABLE');
  assert.match(restored.notice, /识别结果与草稿已保留/);
});

test('S-R4b 主进程说没有运行时证据：不得沿用旧快照的 PASS，只能 partial', async () => {
  const session = await loadSession();
  const state = await stateFixture({
    status: 'ready',
    runId: 'frun-session-1',
    revision: 3,
    analysis: analysisFixture(),
    candidate: candidateFixture(),
    staticVerification: staticFixture(),
    runtimeVerification: {
      status: 'PASS',
      code: 'PASS',
      summary: '旧快照写过 PASS',
      screenshots: [],
      pages: [],
      interactions: [],
      at: '2026-11-20T00:00:00.000Z',
    },
  });
  const doc = session.pickFrontendReconstructSession(state);
  const restored = session.restoreFrontendReconstructSession(doc, {
    image: state.request.image,
    candidateCheck: { ok: true, candidate: doc.candidate, verification: { static: doc.staticVerification, runtime: null } },
  });
  assert.equal(restored.status, 'partial');
  assert.equal(restored.runtimeVerification, null);
});

test('S-R5 候选静态失败：保留候选供放弃/重试，但绝不显示 ready', async () => {
  const session = await loadSession();
  const state = await stateFixture({
    status: 'failed',
    runId: 'frun-session-1',
    revision: 3,
    analysis: analysisFixture(),
    candidate: candidateFixture(),
    staticVerification: staticFixture({ ok: false, code: 'DRY_RUN_FAILED', summary: 'dry-run 失败' }),
  });
  const doc = session.pickFrontendReconstructSession(state);
  const restored = session.restoreFrontendReconstructSession(doc, {
    image: state.request.image,
    candidateCheck: {
      ok: true,
      candidate: doc.candidate,
      verification: { static: doc.staticVerification, runtime: null },
    },
  });
  assert.equal(restored.status, 'failed');
  assert.equal(restored.candidate.candidateId, 'fr-cand-1');
  assert.equal(restored.error.code, 'DRY_RUN_FAILED');
});

test('S-R6 版本不兼容：不读旧字段，不阻塞打开，原文件保留提示', async () => {
  const session = await loadSession();
  const restored = session.restoreFrontendReconstructSession({
    schemaVersion: 'frontend-reconstruct-session.v0',
    status: 'ready',
    candidate: candidateFixture(),
  });
  assert.equal(restored.status, 'idle');
  assert.equal(restored.analysis, null);
  assert.equal(restored.candidate, null);
  assert.match(restored.notice, /不兼容的旧版本/);
});

test('S-R8 项目快照接线：frontendReconstruct 进 project.json 并从 fromDocument 恢复', async () => {
  const session = await loadSession();
  const snapshot = await import(pathToFileURL(path.join(REPO, 'src', 'domain', 'projectSnapshot.mjs')).href);
  const state = await stateFixture({
    status: 'planning',
    runId: 'frun-session-1',
    revision: 2,
    analysis: analysisFixture(),
  });
  const doc = snapshot.toDocument(
    { phase: 'home', store: { name: '松月食堂' }, frontendReconstruct: state },
    { projectId: 'p_abc12345', createdAt: '2026-11-20T00:00:00.000Z' },
  );
  assert.equal(doc.frontendReconstruct.schemaVersion, session.FRONTEND_RECONSTRUCT_SESSION_VERSION);
  assert.equal(doc.frontendReconstruct.request.image.assetId, 'a_0123456789abcdef');
  assert.ok(!JSON.stringify(doc.frontendReconstruct).includes('data:image/'));
  const reopened = snapshot.fromDocument(doc);
  assert.equal(reopened.phase, 'frontend-reconstruct');
  assert.equal(reopened.frontendReconstruct.status, 'planning');
  const legacyPlacement = JSON.parse(JSON.stringify(doc));
  legacyPlacement.unmappedFields = { frontendReconstruct: legacyPlacement.frontendReconstruct };
  delete legacyPlacement.frontendReconstruct;
  const reopenedLegacy = snapshot.fromDocument(legacyPlacement);
  assert.equal(reopenedLegacy.phase, 'frontend-reconstruct');
  assert.equal(reopenedLegacy.frontendReconstruct.status, 'planning');
  assert.ok(reopened.frontendReconstruct.analysis.draft);
  assert.equal(reopened.frontendReconstruct.candidate, null);
  assert.match(reopened.frontendReconstruct.notice, /预览当前不可用/);
});

test('S-R7 相位接线：参考图重构属于「页面骨架」阶段，不再挂门店资料', async () => {
  const stages = await loadStages();
  const constants = await loadConstants();
  assert.equal(constants.PHASES.FRONTEND_RECONSTRUCT, 'frontend-reconstruct');
  assert.equal(stages.stageForPhase(constants.PHASES.FRONTEND_RECONSTRUCT), 'template');
  assert.equal(constants.PHASE_META[constants.PHASES.FRONTEND_RECONSTRUCT].label, '参考图重构');
});
test('S-R9 恢复可重复执行：fromDocument 后再次恢复也不会清掉识别与草稿', async () => {
  const session = await loadSession();
  const snapshot = await import(pathToFileURL(path.join(REPO, 'src', 'domain', 'projectSnapshot.mjs')).href);
  const state = await stateFixture({
    status: 'planning',
    runId: 'frun-session-1',
    revision: 2,
    analysis: analysisFixture(),
  });
  const doc = snapshot.toDocument(
    { store: { name: '松月食堂' }, frontendReconstruct: state },
    { projectId: 'p_abc12345', createdAt: '2026-11-20T00:00:00.000Z' },
  );
  const once = snapshot.fromDocument(doc).frontendReconstruct;
  const twice = session.restoreFrontendReconstructSession(once);
  assert.equal(twice.status, 'planning');
  assert.equal(twice.runId, 'frun-session-1');
  assert.ok(twice.analysis?.draft);
  assert.doesNotMatch(twice.notice || '', /不兼容的旧版本/);
});

test('candidateRestoreTarget：已采用/已丢弃一律不复核，只有 codeEdit 记录时按它的 runId+attempt 复核', async () => {
  const session = await loadSession();
  const domain = await loadDomain();

  // 已采用：验收记录是唯一事实源，重开项目不许再去复核候选。
  assert.equal(
    session.candidateRestoreTarget({ status: domain.FRONTEND_STATUS.ADOPTED, runId: 'frun-a', candidate: { attempt: 1 } }),
    null,
  );
  // 用户主动丢弃过：同样不再复核。
  assert.equal(
    session.candidateRestoreTarget({ status: 'ready', discardedAt: '2026-12-14T00:00:00.000Z', runId: 'frun-a', candidate: { attempt: 1 } }),
    null,
  );
  // 未采用：按 runId + attempt 复核。
  assert.deepEqual(
    session.candidateRestoreTarget({ status: 'ready', runId: 'frun-a', candidate: { attempt: 2 } }),
    { runId: 'frun-a', attempt: 2 },
  );
  // 预览模式（直接改代码）只留 codeEdit：身份从 codeEdit 里取，且必须与快照 runId 同源。
  assert.deepEqual(
    session.candidateRestoreTarget({ status: 'ready', runId: 'frun-b', codeEdit: { code: 'CODE_LOOP_PREVIEW_ONLY', runId: 'frun-b', attempt: 3 } }),
    { runId: 'frun-b', attempt: 3 },
  );
  assert.equal(
    session.candidateRestoreTarget({ status: 'ready', runId: 'frun-c', codeEdit: { code: 'CODE_LOOP_PREVIEW_ONLY', runId: 'frun-other', attempt: 3 } }),
    null,
  );
  // 别的 code：不认。
  assert.equal(
    session.candidateRestoreTarget({ status: 'ready', runId: 'frun-d', codeEdit: { code: 'SOMETHING_ELSE', runId: 'frun-d', attempt: 3 } }),
    null,
  );
  // 什么都没有：null，调用方据此不发起 IPC。
  assert.equal(session.candidateRestoreTarget(null), null);
  assert.equal(session.candidateRestoreTarget({ status: 'ready' }), null);
});
