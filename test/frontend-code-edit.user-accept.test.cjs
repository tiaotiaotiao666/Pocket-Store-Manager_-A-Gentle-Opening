/*
 * 用户验收制端到端：生成候选 → 只读恢复 → 用户采用 → 重开/导出复核 → 篡改检测。
 *
 * 这一组用例锁的是 2026-12-13 的两条用户要求：
 * 1. 微信实时验收不做门禁：循环只到 dryRun 就返回候选，`ok` 恒为 false；
 * 2. 采用由用户自己完成：记录 `userAccepted:true` + `runtimeStatus:'NOT_RUN'`，
 *    重开与导出按**候选工程树摘要**复核（没有旧 DSL overlay 也成立），
 *    候选被人改动后必须判漂移，不许静默放过。
 *
 * 全程本地替身：不联网、不跑模型、不碰微信开发者工具。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ipc = require('../desktop/frontend-reconstruct-ipc.cjs');
const adoption = require('../desktop/frontend-reconstruct/adoption.cjs');
const workspace = require('../desktop/frontend-reconstruct/workspace.cjs');
const defaultReconstruct = require('../desktop/frontend-reconstruct/index.cjs');
const { createComposerIpc } = require('../desktop/composer-ipc.cjs');
const outputConsistency = require('../desktop/output-consistency.cjs');
const devtoolsCli = require('../desktop/devtools-cli.cjs');
const devtoolsLaunch = require('../desktop/devtools-launch.cjs');

const CHANNEL = 'frontend:run-code-loop';
const PAGE_RELATIVE = 'pages/home/index.wxml';
const NEW_BODY = '<view class="hero" id="ai-rewrite">按参考图改过的首页</view>';

function tempUserData(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-accept-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不影响断言 */
    }
  });
  return dir;
}

function trustedEvent() {
  const sent = [];
  return {
    senderFrame: { url: 'http://127.0.0.1:5173/' },
    sender: { send: (channel, payload) => sent.push({ channel, payload }) },
    sent,
  };
}

function stubCredentials() {
  return {
    getAuthorization: async () => ({ ok: true, authorization: 'Bearer ds_stub', expiresAt: null }),
    invalidate: () => {},
    describe: () => ({ hasToken: true, expiresAt: null, lastFailureCode: null }),
  };
}

/** 只替换落盘之外的步骤：真正写盘的 applyEdit 走生产实现，摘要才有意义。 */
function loopDeps() {
  return {
    listFiles: () => ({ ok: true, files: [{ path: PAGE_RELATIVE, bytes: 128, summary: '首页模板' }] }),
    reproject: async ({ attemptDir, round }) => {
      const overlayDir = path.join(attemptDir, 'code-edit-overlays', 'overlay-' + round);
      return { ok: true, overlayDir, overlayRegistryRoot: overlayDir, assetRoots: [overlayDir], integrity: 'sha256:' + '0'.repeat(64) };
    },
    rollback: async () => ({ ok: true, restored: 0, removed: 0 }),
  };
}

function buildIpc(t, options) {
  const opts = options || {};
  return ipc.createFrontendReconstructIpc({
    userDataDir: opts.userDataDir,
    enableCodeLoop: true,
    codeLoopTransport: async () => ({
      ok: true,
      proposal: {
        contractVersion: 'frontend-code-edit.v1',
        requestId: 'fr-user-accept-1',
        baseTurn: 1,
        operations: [{ op: 'write', path: PAGE_RELATIVE, content: NEW_BODY }],
        summary: '按参考图改首页',
        expectedChecks: [],
      },
    }),
    codeLoopDeps: loopDeps(),
    // 静态自检本身由 code-edit-dry-run 负责（另有 dry-run 用例覆盖），这里固定成一句事实，
    // 让本组用例专注「落盘 → 恢复 → 采用 → 重开/导出复核」这条链。
    codeEditDryRun: async () => ({ ok: true, code: 'OK', summary: '静态自检通过', checks: [], issues: [] }),
    loadSettings: async () => ({ config: { apiBaseUrl: 'http://127.0.0.1:3999/api/v1' } }),
    credentials: stubCredentials(),
    fetchImpl: async () => ({ ok: false, status: 500, text: async () => '{}' }),
    reconstruct: Object.assign({}, defaultReconstruct, opts.reconstruct || {}, {
      workspace,
      dryRunCandidate: async () => ({ ok: true, code: 'OK', summary: '静态自检通过', checks: [], issues: [] }),
    }),
  });
}

function attemptDirOf(userDataDir, projectId, runId, attempt) {
  return path.join(userDataDir, 'projects', projectId, 'frontend-runs', runId, 'attempts', 'attempt-' + attempt);
}

test('用户验收闭环：生成候选 → 恢复 → 采用 → 重开/导出按树摘要复核', async (t) => {
  const userDataDir = tempUserData(t);
  const created = buildIpc(t, { userDataDir });

  // 1) 生成候选：不再跑微信实时验收，脚本结论不得当通过。
  const run = await created.handlers[CHANNEL](trustedEvent(), { projectId: 'p_accept1234', targetPages: ['home'] });
  assert.equal(run.candidateGenerated, true, '候选必须真的落盘：' + JSON.stringify(run));
  assert.equal(run.ok, false, '脚本结果不得以 ok:true 交给 UI');
  assert.equal(run.status, 'NOT_RUN', '终态只能如实是 NOT_RUN');
  assert.equal(run.code, 'CODE_LOOP_PREVIEW_ONLY');
  assert.equal(run.staticOk, true, '静态自检通过是事实，要如实回传');
  assert.match(run.message, /未运行微信实时验收/);
  assert.doesNotMatch(JSON.stringify(run), /[A-Za-z]:[\\/]/, '返回体不得带绝对路径');

  const attemptDir = attemptDirOf(userDataDir, 'p_accept1234', run.runId, run.attempt);
  const candidatePage = path.join(attemptDir, 'candidate', PAGE_RELATIVE);
  assert.equal(fs.readFileSync(candidatePage, 'utf8'), NEW_BODY, '候选里必须真的是模型写入的新正文');
  assert.equal(fs.existsSync(path.join(attemptDir, 'overlay')), false, '直接代码候选没有旧 DSL overlay');

  // 2) 只读恢复：没有 overlay 也必须能恢复（重开项目走这条路）。
  const restored = await created.handlers['frontend:restore-candidate'](trustedEvent(), {
    projectId: 'p_accept1234',
    runId: run.runId,
    attempt: run.attempt,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.code, 'FRONTEND_CANDIDATE_READY');
  // 静态门禁如实回传（这一轮 dry-run 真的通过了），但运行时必须是 NOT_RUN：
  // 「脚本不得自称验收通过」这条不变量的落点是 runtime，而不是把 static 说成失败。
  assert.equal(restored.verification.static.ok, true, '静态结果要如实（本轮 dry-run 通过）');
  assert.equal(restored.verification.runtime.status, 'NOT_RUN', '没有微信证据时必须 NOT_RUN，不得当验收通过');
  const candidateId = restored.candidate.candidateId;
  assert.ok(candidateId, '恢复必须带回候选 id');

  // 3) 用户采用：不需要 partial 确认，也没有微信证据。
  const adopted = await created.handlers['frontend:adopt-candidate'](trustedEvent(), {
    projectId: 'p_accept1234',
    runId: run.runId,
    attempt: run.attempt,
    candidateId,
    revision: 0,
    partialConfirmed: false,
  });
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(adopted.adoption.userAccepted, true, '采用记录必须标明这是用户验收');
  assert.equal(adopted.adoption.runtimeStatus, 'NOT_RUN', '未跑微信就必须如实 NOT_RUN');
  assert.equal(adopted.adoption.partialConfirmed, false, '用户验收不需要 partial 确认');
  assert.match(adopted.message, /用户验收/);
  assert.doesNotMatch(adopted.message, /微信运行时验证 PASS/);

  const record = JSON.parse(fs.readFileSync(path.join(attemptDir, 'adopted.json'), 'utf8'));
  assert.equal(record.userAccepted, true);
  assert.match(record.integrity, /^sha256:[0-9a-f]{64}$/, '必须记下候选树摘要');
  assert.equal(record.runtimeStatus, 'NOT_RUN', '采用记录里的运行时状态只能如实是 NOT_RUN');
  // 证据只允许登记那份「未运行」的预览记录：没有截图、没有 PASS 字样。
  if (record.evidence) {
    assert.equal(typeof record.evidence.dirName, 'string', '证据只登记目录名');
    assert.equal(record.evidence.screenshots, undefined, '没有微信截图就不许编截图');
  }
  assert.doesNotMatch(JSON.stringify(record), /"status":"PASS"/, '采用记录不得出现 PASS');
  assert.ok(!JSON.stringify(record).includes(userDataDir), '采用记录不得含本机绝对路径');

  // 4) 重开项目：按同一份候选树摘要复核通过。
  const reopened = adoption.inspectAdoption({
    userDataDir,
    projectId: 'p_accept1234',
    adoption: adoption.pickAdoption({ ...record, status: 'adopted', candidateId, candidateVersion: restored.candidate.candidateVersion, attempt: run.attempt, runId: run.runId, projectId: 'p_accept1234' }),
  });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.equal(reopened.directProjectRoot, path.join(attemptDir, 'candidate'));
  assert.equal(reopened.candidate.integrity, record.integrity);

  // 5) 导出：直接候选走整棵复制，闸门只认「用户已验收」。
  const exported = adoption.resolveExportOverlay({
    userDataDir,
    candidateOverlay: {
      projectId: 'p_accept1234',
      runId: run.runId,
      attempt: run.attempt,
      candidateId,
      candidateVersion: restored.candidate.candidateVersion,
      integrity: record.integrity,
      runtimeStatus: 'NOT_RUN',
      repairs: 0,
    },
    frontendPack: { id: candidateId, version: restored.candidate.candidateVersion },
  });
  assert.equal(exported.ok, true, JSON.stringify(exported));
  assert.equal(exported.candidate.runtimeStatus, 'NOT_RUN');
  assert.equal(exported.directProjectRoot, path.join(attemptDir, 'candidate'));

  // 6) 采用后候选被人改动 → 重开与导出都必须判漂移，不许静默放过。
  fs.writeFileSync(candidatePage, NEW_BODY + '<!-- 手改 -->');
  const drifted = adoption.inspectAdoption({
    userDataDir,
    projectId: 'p_accept1234',
    adoption: adoption.pickAdoption({ ...record, status: 'adopted', candidateId, candidateVersion: restored.candidate.candidateVersion, attempt: run.attempt, runId: run.runId, projectId: 'p_accept1234' }),
  });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'FRONTEND_DIGEST_MISMATCH');
  assert.match(drifted.message, /重新验收/);

  const driftedExport = adoption.resolveExportOverlay({
    userDataDir,
    candidateOverlay: {
      projectId: 'p_accept1234',
      runId: run.runId,
      attempt: run.attempt,
      candidateId,
      candidateVersion: restored.candidate.candidateVersion,
      integrity: record.integrity,
      runtimeStatus: 'NOT_RUN',
      repairs: 0,
    },
    frontendPack: { id: candidateId, version: restored.candidate.candidateVersion },
  });
  assert.equal(driftedExport.ok, false, '导出必须阻断漂移的候选');
  assert.equal(driftedExport.code, 'FRONTEND_DIGEST_MISMATCH');
});

test('采用门禁：没有采用记录时导出照样被拒（用户验收不等于放行一切）', async (t) => {
  const userDataDir = tempUserData(t);
  const created = buildIpc(t, { userDataDir });
  const run = await created.handlers[CHANNEL](trustedEvent(), { projectId: 'p_accept5678', targetPages: ['home'] });
  assert.equal(run.candidateGenerated, true, JSON.stringify(run));

  const restored = await created.handlers['frontend:restore-candidate'](trustedEvent(), {
    projectId: 'p_accept5678',
    runId: run.runId,
    attempt: run.attempt,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));

  const denied = adoption.resolveExportOverlay({
    userDataDir,
    candidateOverlay: {
      projectId: 'p_accept5678',
      runId: run.runId,
      attempt: run.attempt,
      candidateId: restored.candidate.candidateId,
      candidateVersion: restored.candidate.candidateVersion,
      runtimeStatus: 'NOT_RUN',
      repairs: 0,
    },
    frontendPack: { id: restored.candidate.candidateId, version: restored.candidate.candidateVersion },
  });
  assert.equal(denied.ok, false, '没点过采用就不能导出');
  assert.equal(denied.code, 'FRONTEND_CANDIDATE_NOT_ADOPTED');
});

test('composer:export 直接候选：整棵复制，报告如实写「用户验收 / 未跑微信」', async (t) => {
  const userDataDir = tempUserData(t);
  const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), 'user-accept-export-'));
  t.after(() => {
    try {
      fs.rmSync(exportParent, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不影响断言 */
    }
  });

  const created = buildIpc(t, { userDataDir });
  const run = await created.handlers[CHANNEL](trustedEvent(), { projectId: 'p_export1234', targetPages: ['home'] });
  assert.equal(run.candidateGenerated, true, JSON.stringify(run));
  const restored = await created.handlers['frontend:restore-candidate'](trustedEvent(), {
    projectId: 'p_export1234',
    runId: run.runId,
    attempt: run.attempt,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  const candidateId = restored.candidate.candidateId;
  const candidateVersion = restored.candidate.candidateVersion;
  const adopted = await created.handlers['frontend:adopt-candidate'](trustedEvent(), {
    projectId: 'p_export1234',
    runId: run.runId,
    attempt: run.attempt,
    candidateId,
    revision: 0,
  });
  assert.equal(adopted.ok, true, JSON.stringify(adopted));

  const composer = createComposerIpc({
    userDataDir,
    previewParentDir: exportParent,
    dialog: { showOpenDialog: async () => ({ canceled: true }) },
    shell: { openPath: async () => '' },
    // 直接候选不经过 Composer：一旦被调用就说明走错了分支。
    compose: async () => {
      throw new Error('直接代码候选不得再交给 Composer 编排');
    },
    validateComposition: () => ({ ok: true }),
    enableCommitFallback: false,
    commitRetryDelays: [1],
  });
  const event = { senderFrame: { url: 'file:///app/index.html' }, sender: { send: () => {} } };
  const plan = {
    schemaVersion: 'wechat-composer-plan.v1',
    planId: 'plan-export-direct',
    planVersion: '1.0.0',
    baseTemplate: { id: 'ordering-base', version: '1.0.0' },
    registryVersion: '1.0.0',
    pages: [],
    themeTokens: {},
    apiBinding: {},
    frontendPack: { id: candidateId, version: candidateVersion },
  };

  const exported = await composer.handlers['composer:export'](event, {
    parentDir: '__preview__',
    plan,
    projectName: 'direct-candidate-export',
    mode: 'development',
    candidateOverlay: {
      projectId: 'p_export1234',
      runId: run.runId,
      attempt: run.attempt,
      candidateId,
      candidateVersion,
      integrity: adopted.adoption.integrity,
      runtimeStatus: 'NOT_RUN',
      repairs: 0,
    },
  });
  assert.equal(exported.ok, true, JSON.stringify(exported));
  const outputPath = exported.outputPath;
  assert.equal(
    fs.readFileSync(path.join(outputPath, PAGE_RELATIVE), 'utf8'),
    NEW_BODY,
    '导出产物必须是模型改过的那份，不许回落模板',
  );
  const report = JSON.parse(fs.readFileSync(path.join(outputPath, 'generation-report.json'), 'utf8'));
  assert.equal(report.acceptance, 'user', '报告必须写清是用户验收');
  assert.equal(report.runtime, 'NOT_RUN', '报告不得暗示跑过微信');
  assert.equal(report.integrity, adopted.adoption.integrity, '报告里的摘要必须是采用时那份');
  assert.equal(exported.candidate.direct, true);
  assert.equal(exported.candidate.runtimeStatus, 'NOT_RUN');

  // 采用后有人偷偷改了候选 → 导出必须阻断，且不留下半成品目录。
  const attemptDir = attemptDirOf(userDataDir, 'p_export1234', run.runId, run.attempt);
  const sneakyDir = path.join(attemptDir, 'candidate', 'components', 'sneaky');
  fs.mkdirSync(sneakyDir, { recursive: true });
  fs.writeFileSync(path.join(sneakyDir, 'sneaky.wxml'), '<view/>');
  const after = fs.readdirSync(exportParent).sort();
  const blocked = await composer.handlers['composer:export'](event, {
    parentDir: '__preview__',
    plan,
    projectName: 'direct-candidate-export-2',
    mode: 'development',
    candidateOverlay: {
      projectId: 'p_export1234',
      runId: run.runId,
      attempt: run.attempt,
      candidateId,
      candidateVersion,
      integrity: adopted.adoption.integrity,
      runtimeStatus: 'NOT_RUN',
      repairs: 0,
    },
  });
  assert.equal(blocked.ok, false, '改动过的候选不许导出');
  assert.equal(blocked.code, 'FRONTEND_DIGEST_MISMATCH');
  assert.deepEqual(fs.readdirSync(exportParent).sort(), after, '阻断时不得留下半成品目录');
});

// ---------------------------------------------------------------------------
// A1：直接候选产物的「AppID 写入 + 预览打开」口径
//
// 背景（2026-12-14 用户实测）：采用 AI 候选后点「使用微信开发者工具预览」，
// 导出成功但卡在 `产物缺少 composition.lock.json，无法安全回填摘要`。
// 根因：直接候选产物是整棵复制的候选工程，本来就没有 Composer 摘要，而 AppID
// 写入与预览打开仍按 Composer 清单口径硬套。这里锁住三条事实：
//   1. 直接候选产物能写入 AppID，但绝不伪造 lock/摘要；
//   2. 写完后产物自洽（报告摘要 = 磁盘树摘要），同值重复写入是幂等的；
//   3. 预览打开对直接候选产物按候选树口径放行，对「什么都没有的目录」仍然拒绝。
// ---------------------------------------------------------------------------

const REAL_APPID = 'wx3b1c04f63cf6cfd0';
const ALT_APPID = 'wx1111111111111111';

/** 走真链路产出一个「直接候选」导出产物：生成 → 恢复 → 采用 → composer:export。 */
async function exportDirectProduct(t, tag) {
  const userDataDir = tempUserData(t);
  const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-export-' + tag + '-'));
  t.after(() => {
    try {
      fs.rmSync(exportParent, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不影响断言 */
    }
  });

  const created = buildIpc(t, { userDataDir });
  const projectId = 'p_direct' + tag;
  const run = await created.handlers[CHANNEL](trustedEvent(), { projectId, targetPages: ['home'] });
  assert.equal(run.candidateGenerated, true, JSON.stringify(run));
  const restored = await created.handlers['frontend:restore-candidate'](trustedEvent(), {
    projectId,
    runId: run.runId,
    attempt: run.attempt,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  const candidateId = restored.candidate.candidateId;
  const candidateVersion = restored.candidate.candidateVersion;
  const adopted = await created.handlers['frontend:adopt-candidate'](trustedEvent(), {
    projectId,
    runId: run.runId,
    attempt: run.attempt,
    candidateId,
    revision: 0,
  });
  assert.equal(adopted.ok, true, JSON.stringify(adopted));

  const composer = createComposerIpc({
    userDataDir,
    previewParentDir: exportParent,
    dialog: { showOpenDialog: async () => ({ canceled: true }) },
    shell: { openPath: async () => '' },
    compose: async () => {
      throw new Error('直接代码候选不得再交给 Composer 编排');
    },
    validateComposition: () => ({ ok: true }),
    enableCommitFallback: false,
    commitRetryDelays: [1],
  });
  const event = { senderFrame: { url: 'file:///app/index.html' }, sender: { send: () => {} } };
  const plan = {
    schemaVersion: 'wechat-composer-plan.v1',
    planId: 'plan-' + tag,
    planVersion: '1.0.0',
    baseTemplate: { id: 'ordering-base', version: '1.0.0' },
    registryVersion: '1.0.0',
    pages: [],
    themeTokens: {},
    apiBinding: {},
    frontendPack: { id: candidateId, version: candidateVersion },
  };
  const exported = await composer.handlers['composer:export'](event, {
    parentDir: '__preview__',
    plan,
    projectName: 'direct-' + tag,
    mode: 'development',
    candidateOverlay: {
      projectId,
      runId: run.runId,
      attempt: run.attempt,
      candidateId,
      candidateVersion,
      integrity: adopted.adoption.integrity,
      runtimeStatus: 'NOT_RUN',
      repairs: 0,
    },
  });
  assert.equal(exported.ok, true, JSON.stringify(exported));
  return { composer, event, outputPath: exported.outputPath, exportParent };
}

test('A1：直接候选产物写 AppID 不伪造 Composer 摘要，且写完产物自洽', async (t) => {
  const { composer, event, outputPath } = await exportDirectProduct(t, 'a1');

  // 前提：这份产物本来就没有 Composer 摘要文件（否则本用例测的不是同一条路）。
  assert.equal(fs.existsSync(path.join(outputPath, 'composition.lock.json')), false);
  assert.equal(fs.existsSync(path.join(outputPath, '生成报告.md')), false);

  const configPath = path.join(outputPath, 'project.config.json');
  const reportPath = path.join(outputPath, 'generation-report.json');
  const before = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const target = before.appid === REAL_APPID ? ALT_APPID : REAL_APPID;

  const applied = await composer.handlers['composer:apply-appid'](event, { outputPath, appid: target });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.direct, true, '必须如实标明这是直接候选产物');
  assert.equal(applied.unchanged, false, 'AppID 变了就不是 unchanged');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).appid, target, 'AppID 必须真的写进产物');
  assert.equal(fs.existsSync(path.join(outputPath, 'composition.lock.json')), false, '不许伪造 composition.lock.json');

  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.appidApplied, true);
  assert.match(report.integrity, /^sha256:[0-9a-f]{64}$/);

  // 写完必须自洽：报告里的树摘要 == 磁盘上（排除元数据）的树摘要。
  const inspected = outputConsistency.inspectDirectProduct(outputPath, { expectAppid: target, requireValidAppid: true });
  assert.equal(inspected.ok, true, JSON.stringify(inspected));
  assert.equal(report.integrity, inspected.tree, '报告摘要必须跟着 AppID 写入一起更新');

  // 侧车如实说明「非 Composer 产物、无摘要可回填」。
  const sidecar = JSON.parse(fs.readFileSync(path.join(outputPath, 'appid-postprocess.json'), 'utf8'));
  assert.equal(sidecar.schemaVersion, 'appid-postprocess-direct.v1');
  assert.equal(sidecar.scope, 'direct-candidate');
  assert.equal(sidecar.appidMasked.length > 0, true, '侧车只记脱敏 AppID');
  assert.doesNotMatch(JSON.stringify(sidecar), new RegExp(target), '侧车不得写入明文 AppID');

  // 同值重复写入：幂等，不再改动任何字节。
  const again = await composer.handlers['composer:apply-appid'](event, { outputPath, appid: target });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.unchanged, true);

  // 导出后被改动 → 一致性检查必须发现，不许静默放过。
  fs.appendFileSync(path.join(outputPath, PAGE_RELATIVE), '<!-- 手改 -->');
  const drifted = outputConsistency.inspectDirectProduct(outputPath, { expectAppid: target });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'OUTPUT_TREE_MISMATCH');
});

test('A1：预览打开对直接候选产物放行，对「没有身份」的目录仍然拒绝', async (t) => {
  const { composer, event, outputPath, exportParent } = await exportDirectProduct(t, 'a2');
  const configPath = path.join(outputPath, 'project.config.json');
  const before = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const target = before.appid === REAL_APPID ? ALT_APPID : REAL_APPID;
  // AppID 只走同一条受控通道（composer:apply-appid → appid-postprocess 的直接候选实现）。
  const applied = await composer.handlers['composer:apply-appid'](event, { outputPath, appid: target });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.direct, true);

  const identity = devtoolsCli.inspectDevtoolsTarget({
    projectDir: outputPath,
    requireComposer: true,
    requireAppId: true,
  });
  assert.equal(identity.ok, true, JSON.stringify(identity));
  assert.equal(identity.composer, false, '直接候选不是 Composer 产物，不许假装是');
  assert.equal(identity.directCandidate, true);
  assert.equal(identity.appid, target);

  let launched = null;
  const opened = await devtoolsLaunch.openProjectInDevtools({ projectPath: outputPath }, {
    existsSync: (target2) => /cli\.(bat|cmd)$/i.test(target2),
    launcher: (command, args) => {
      launched = { command, args };
      return { unref: () => {} };
    },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.ok(launched, '通过校验后必须真的发起一次打开请求');

  // 负向：什么都不带的目录不能借道放行。
  const plain = path.join(exportParent, 'plain-dir');
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, 'project.config.json'), JSON.stringify({ appid: target }));
  const denied = devtoolsCli.inspectDevtoolsTarget({
    projectDir: plain,
    requireComposer: true,
    requireAppId: true,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'OUTPUT_NOT_COMPOSER');
});

