'use strict';

/**
 * P2/E-CLOSE：adopted 版本树 → 可交付目录的**真实导出执行器**
 * （`desktop/agent-workspace/export-adopted.cjs` + `agent:export-adopted` IPC + preload 暴露）。
 *
 * 覆盖 TASK §3 的六条验收：
 * 1. 采用 → 重开 → 导出：目标目录文件树与摘要同源（逐文件比对 + 同一 treeSha256 口径）；
 * 2. undo 后按 adopted 版本导出必须拒绝（版本指针/采用记录不符），零导出；
 * 3. 同名目录不覆盖（第二次 AGENT_EXPORT_TARGET_NOT_EMPTY，旧导出字节不变）；
 * 4. 取消/失败不留下半成品（本次创建的目标目录被删除，既有目录不动）；
 * 5. 只接受既有目标位置 token，不接受任意绝对路径/未知键；
 * 6. 证据重算不一致 → AGENT_EVIDENCE_STALE；导出树缺失 → AGENT_EXPORT_SOURCE_MISSING，均零写入。
 *
 * 全部夹具在 `os.tmpdir()` 下，不写真实 userData、不写仓库。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const h = require('./agent-workspace.helpers.cjs');

const REPO = h.REPO;
const PROJECT_ID = 'p_export01';
const RUN_ID = 'frun-export-1';
const TURN_ID = 'turn-export-1';
const ATTEMPT = 1;

const exportAdopted = require(path.join(REPO, 'desktop', 'agent-workspace', 'export-adopted.cjs'));
const versionsMod = require(path.join(REPO, 'desktop', 'agent-workspace', 'versions.cjs'));
const workspaceMod = require(path.join(REPO, 'desktop', 'agent-workspace', 'workspace.cjs'));
const manifestMod = require(path.join(REPO, 'desktop', 'agent-workspace', 'manifest.cjs'));
const transactionsMod = require(path.join(REPO, 'desktop', 'agent-workspace', 'transactions.cjs'));
const composerDigest = require(path.join(REPO, 'scripts', 'composer', 'digest.cjs'));
const toolsIpc = require(path.join(REPO, 'desktop', 'agent-tools-ipc.cjs'));

const PRELOAD = path.join(REPO, 'desktop', 'preload.cjs');

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function fileSha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * 夹具：真项目（initProject → v1）＋ 真 attempt（candidate 走事务写入）＋ adopt 期派生导出树。
 * 采用后当前版本是 v2（adoption.sourceKind=agent-edit），attempt 已是 adopted 并带导出树绑定。
 */
function buildAdoptedFixture(t) {
  const userDataDir = h.userDataWith(t, 'export-adopted');
  const init = versionsMod.initProject({ userDataDir, projectId: PROJECT_ID });
  assert.strictEqual(init.ok, true, 'initProject 失败：' + JSON.stringify(init));

  const opened = workspaceMod.openWorkspace({ userDataDir, projectId: PROJECT_ID });
  assert.strictEqual(opened.ok, true, JSON.stringify(opened));
  const created = workspaceMod.createAttempt(opened.workspace, {
    runId: RUN_ID,
    turnId: TURN_ID,
    attempt: ATTEMPT,
    source: { kind: 'version', versionId: 'v1' },
  });
  assert.strictEqual(created.ok, true, 'createAttempt 失败：' + JSON.stringify(created));

  // 真实改动走 B1 事务：revision/treeDigest 由同一 ABI 维护
  const applied = transactionsMod.applyChanges(created.attempt, [{
    op: 'write',
    path: 'pages/menu/export-extra.json',
    content: '{"note":"export-adopted"}\n',
  }]);
  assert.strictEqual(applied.ok, true, 'applyChanges 失败：' + JSON.stringify(applied));

  const reopened = workspaceMod.openAttempt(opened.workspace, { runId: RUN_ID, turnId: TURN_ID, attempt: ATTEMPT });
  assert.strictEqual(reopened.ok, true, JSON.stringify(reopened));
  const attempt = reopened.attempt;

  // adopt 期已校验的派生导出树（本轮只复用，不重新 compose）
  const exportRoot = path.join(attempt.verificationDir, 'dry-run');
  writeText(path.join(exportRoot, 'project.config.json'), '{"appid":"touristappid","projectname":"export-fixture"}\n');
  writeText(path.join(exportRoot, 'app.js'), 'App({});\n');
  writeText(path.join(exportRoot, 'pages/index/index.wxml'), '<view>fixture</view>\n');
  writeText(path.join(exportRoot, 'pages/index/index.js'), 'Page({});\n');
  writeText(path.join(exportRoot, 'composition.lock.json'), '{"lockDigest":"sha256:fixture"}\n');
  writeText(path.join(exportRoot, 'generation-report.json'), '{"ok":true}\n');
  writeText(path.join(exportRoot, '生成报告.md'), '# fixture\n');
  const exportTreeDigest = composerDigest.treeSha256(exportRoot, {
    exclude: exportAdopted.EXPORT_DIGEST_EXCLUDE.slice(),
  });
  const exportRelative = 'verification/dry-run';

  // adopt 期落下的绑定：exportRelative + exportTreeDigest（重算口径同一函数）
  const seeded = manifestMod.writeAttemptMeta(attempt, {
    status: 'adopted',
    submittedAt: new Date().toISOString(),
    targetPage: 'menu',
    exportRelative,
    exportTreeDigest,
  });
  assert.strictEqual(seeded.ok, true, 'writeAttemptMeta 失败：' + JSON.stringify(seeded));

  const adopted = versionsMod.adoptAttempt({
    userDataDir,
    projectId: PROJECT_ID,
    runId: RUN_ID,
    turnId: TURN_ID,
    attempt: ATTEMPT,
  });
  assert.strictEqual(adopted.ok, true, 'adoptAttempt 失败：' + JSON.stringify(adopted));
  const versionId = adopted.versionId;

  // adopt 之后 attempt.json 才拿到 adoptedVersionId（adopt 期才知道新版本号）
  const reopenedAfterAdopt = workspaceMod.openAttempt(opened.workspace, { runId: RUN_ID, turnId: TURN_ID, attempt: ATTEMPT });
  assert.strictEqual(reopenedAfterAdopt.ok, true, JSON.stringify(reopenedAfterAdopt));
  const bound = manifestMod.writeAttemptMeta(reopenedAfterAdopt.attempt, { adoptedVersionId: versionId });
  assert.strictEqual(bound.ok, true, '写 adoptedVersionId 失败：' + JSON.stringify(bound));

  const exportParentDir = path.join(userDataDir, 'exports');
  const baseOptions = {
    projectId: PROJECT_ID,
    userDataDir,
    runId: RUN_ID,
    turnId: TURN_ID,
    attempt: ATTEMPT,
    targetToken: '__default__',
    exportParentDir,
  };

  return {
    userDataDir,
    exportParentDir,
    exportRoot,
    exportRelative,
    exportTreeDigest,
    versionId,
    attempt,
    attemptDir: attempt.attemptDir,
    baseOptions,
    targetName: exportAdopted.targetNameOf(PROJECT_ID, versionId),
    targetDir: path.join(exportParentDir, exportAdopted.targetNameOf(PROJECT_ID, versionId)),
  };
}

test('导出口径：EXPORT_DIGEST_EXCLUDE 与 adopt 期 run-coordinator 的重算名单完全一致', () => {
  const source = fs.readFileSync(path.join(REPO, 'desktop', 'agent-workspace', 'run-coordinator.cjs'), 'utf8');
  assert.match(
    source,
    /exclude: \['composition\.lock\.json', 'generation-report\.json', '生成报告\.md'\]/,
    'run-coordinator 的 adopt 期 exclude 名单变了：必须同步 export-adopted 的重算口径',
  );
  assert.deepStrictEqual(
    exportAdopted.EXPORT_DIGEST_EXCLUDE.slice(),
    ['composition.lock.json', 'generation-report.json', '生成报告.md'],
  );
  assert.deepStrictEqual(exportAdopted.TARGET_TOKENS.slice(), ['__default__', '__preview__']);
});

test('导出执行器：采用 → 重开 → 导出，目标文件树与 digest 同源（逐文件比对）', (t) => {
  const fx = buildAdoptedFixture(t);

  // 重开项目：按 treeDigest fail-closed 复核当前版本
  const reopened = versionsMod.reopenProject({ userDataDir: fx.userDataDir, projectId: PROJECT_ID });
  assert.strictEqual(reopened.ok, true, '重开失败：' + JSON.stringify(reopened));
  assert.strictEqual(reopened.currentVersionId, fx.versionId);

  const result = exportAdopted.exportAdoptedVersion(fx.baseOptions);
  assert.strictEqual(result.ok, true, '导出失败：' + JSON.stringify(result));
  assert.strictEqual(result.status, 'EXPORTED');
  assert.strictEqual(result.versionId, fx.versionId);
  assert.strictEqual(result.targetToken, '__default__');
  assert.strictEqual(result.targetName, fx.targetName);
  assert.strictEqual(result.targetDir, undefined, '返回值不得带绝对路径');

  // 目标目录真的存在，且只多出这一个导出目录
  assert.ok(fs.statSync(fx.targetDir).isDirectory(), '目标目录不存在');
  assert.deepStrictEqual(h.entriesOf(fx.exportParentDir), [fx.targetName]);

  // 同源：文件清单一致
  const sourceFiles = h.listRelativeFiles(fx.exportRoot).map((item) => item.path);
  const targetFiles = h.listRelativeFiles(fx.targetDir).map((item) => item.path);
  assert.deepStrictEqual(targetFiles, sourceFiles, '导出目录文件清单必须与派生导出树一致');
  assert.strictEqual(result.fileCount, targetFiles.length);

  // 同源：逐文件字节摘要一致（不靠“看起来一样”）
  for (const relative of sourceFiles) {
    assert.strictEqual(
      fileSha(path.join(fx.targetDir, relative)),
      fileSha(path.join(fx.exportRoot, relative)),
      '文件内容与源导出树不一致：' + relative,
    );
  }

  // 同源：目标树摘要 === adopt 期登记摘要，且两个摘要分别记录、不混称
  const recomputed = composerDigest.treeSha256(fx.targetDir, { exclude: exportAdopted.EXPORT_DIGEST_EXCLUDE.slice() });
  assert.strictEqual(fx.exportTreeDigest, recomputed);
  assert.strictEqual(result.exportTreeDigest, recomputed);
  assert.strictEqual(result.sourceExportTreeDigest, fx.exportTreeDigest);
  assert.strictEqual(result.versionSourceTreeDigest, fx.attempt.treeDigest);
  assert.strictEqual(result.candidateTreeDigest, fx.attempt.treeDigest);

  // AppID 默认不写：候选导出树原样（touristappid 照原样导出），结果如实说明 kind
  assert.strictEqual(result.appid.applied, false);
  assert.strictEqual(result.appid.kind, 'touristappid');
  const config = JSON.parse(fs.readFileSync(path.join(fx.targetDir, 'project.config.json'), 'utf8'));
  assert.strictEqual(config.appid, 'touristappid');

  // 结果里不出现绝对路径
  h.assertNoPathLeak(result, [fx.userDataDir, fx.exportParentDir, fx.targetDir]);
  assert.ok(!/[A-Za-z]:[\\/]/.test(JSON.stringify(result)), '结果不得包含盘符绝对路径');
});

test('导出执行器：同名目录不覆盖（第二次拒绝，旧导出字节不变）', (t) => {
  const fx = buildAdoptedFixture(t);
  const first = exportAdopted.exportAdoptedVersion(fx.baseOptions);
  assert.strictEqual(first.ok, true, JSON.stringify(first));
  const before = h.listRelativeFiles(fx.targetDir).map((item) => ({
    path: item.path,
    sha: fileSha(path.join(fx.targetDir, item.path)),
  }));

  const second = exportAdopted.exportAdoptedVersion(fx.baseOptions);
  h.assertFailure(second, exportAdopted.EXPORT_CODES.TARGET_NOT_EMPTY, '同名目录');
  assert.match(second.message, /拒绝覆盖/);

  const after = h.listRelativeFiles(fx.targetDir).map((item) => ({
    path: item.path,
    sha: fileSha(path.join(fx.targetDir, item.path)),
  }));
  assert.deepStrictEqual(after, before, '既有导出内容不得被覆盖或改写');
});

test('导出执行器：undo 后按 adopted 版本导出必须拒绝（AGENT_EXPORT_IDENTITY_MISMATCH），零导出', (t) => {
  const fx = buildAdoptedFixture(t);
  const undone = versionsMod.undoVersion({ userDataDir: fx.userDataDir, projectId: PROJECT_ID });
  assert.strictEqual(undone.ok, true, 'undo 失败：' + JSON.stringify(undone));

  const result = exportAdopted.exportAdoptedVersion({ ...fx.baseOptions, versionId: fx.versionId });
  h.assertFailure(result, exportAdopted.EXPORT_CODES.IDENTITY_MISMATCH, 'undo 后导出 adopted 版本');
  assert.strictEqual(result.code, 'AGENT_EXPORT_IDENTITY_MISMATCH');
  assert.ok(!fs.existsSync(fx.targetDir), '被拒绝时不得创建任何导出目录');
  assert.deepStrictEqual(h.entriesOf(fx.exportParentDir), [], '目标父目录不得出现任何导出物');

  // 不指定 versionId 时落到 undo 后的 v1：v1 没有采用记录 → 明确 NOT_ADOPTED，同样零导出
  const current = exportAdopted.exportAdoptedVersion(fx.baseOptions);
  h.assertFailure(current, exportAdopted.EXPORT_CODES.NOT_ADOPTED, 'undo 后按当前版本导出');
  assert.ok(!fs.existsSync(fx.targetDir));
});

test('导出执行器：派生导出树被篡改 → AGENT_EVIDENCE_STALE，零写入', (t) => {
  const fx = buildAdoptedFixture(t);
  fs.appendFileSync(path.join(fx.exportRoot, 'app.js'), '// tampered\n', 'utf8');

  const result = exportAdopted.exportAdoptedVersion(fx.baseOptions);
  h.assertFailure(result, exportAdopted.EXPORT_CODES.EVIDENCE_STALE);
  assert.strictEqual(result.code, 'AGENT_EVIDENCE_STALE');
  assert.match(result.message, /不一致/);
  assert.ok(!fs.existsSync(fx.targetDir), '证据陈旧时必须零写入');
  assert.deepStrictEqual(h.entriesOf(fx.exportParentDir), []);
});

test('导出执行器：派生导出树缺失 → AGENT_EXPORT_SOURCE_MISSING，零写入', (t) => {
  const fx = buildAdoptedFixture(t);
  fs.rmSync(fx.exportRoot, { recursive: true, force: true });

  const result = exportAdopted.exportAdoptedVersion(fx.baseOptions);
  h.assertFailure(result, exportAdopted.EXPORT_CODES.SOURCE_MISSING);
  assert.strictEqual(result.code, 'AGENT_EXPORT_SOURCE_MISSING');
  assert.ok(!fs.existsSync(fx.targetDir));
});

test('导出执行器：取消 → AGENT_CANCELLED，本次创建的目标目录被删除（不留半成品）', (t) => {
  const fx = buildAdoptedFixture(t);
  // 先保留一个既有目录，证明清理不会动它
  const keepDir = path.join(fx.exportParentDir, 'keep-existing');
  fs.mkdirSync(keepDir, { recursive: true });
  writeText(path.join(keepDir, 'keep.txt'), 'keep\n');

  let calls = 0;
  const result = exportAdopted.exportAdoptedVersion({
    ...fx.baseOptions,
    // 第 1 次（复制前）放行，第 2 次（复制后）取消 → 覆盖“复制到一半/已复制”这种情况
    shouldCancel: () => {
      calls += 1;
      return calls >= 2;
    },
  });
  h.assertFailure(result, exportAdopted.EXPORT_CODES.CANCELLED);
  assert.strictEqual(result.code, 'AGENT_CANCELLED');
  assert.ok(!fs.existsSync(fx.targetDir), '取消后不得留下本次目标目录');
  assert.deepStrictEqual(h.entriesOf(fx.exportParentDir), ['keep-existing'], '既有目录不得被删除');
  assert.strictEqual(fs.readFileSync(path.join(keepDir, 'keep.txt'), 'utf8'), 'keep\n');
});

test('导出执行器：非法 AppID 直接拒绝；显式 AppID 失败时清理且不留半成品', (t) => {
  const fx = buildAdoptedFixture(t);

  const bad = exportAdopted.exportAdoptedVersion({ ...fx.baseOptions, appId: 'wx12' });
  h.assertFailure(bad, exportAdopted.EXPORT_CODES.APPID_FAILED);
  assert.match(bad.message, /AppID 格式/);
  assert.ok(!fs.existsSync(fx.targetDir), '非法 AppID 必须在写盘前拒绝');

  // 夹具导出树不是真实 Composer 产物：applyAppid 的自检必然失败 → 如实 AGENT_EXPORT_APPID_FAILED 且清理
  const applied = exportAdopted.exportAdoptedVersion({ ...fx.baseOptions, appId: 'wx0123456789abcdef' });
  h.assertFailure(applied, exportAdopted.EXPORT_CODES.APPID_FAILED);
  assert.ok(!fs.existsSync(fx.targetDir), 'AppID 失败后不得留下目标目录');
  assert.deepStrictEqual(h.entriesOf(fx.exportParentDir), [], 'AppID 失败后目标位置不得残留任何东西');
  // 源导出树（adopt 证据）字节不变
  assert.strictEqual(
    composerDigest.treeSha256(fx.exportRoot, { exclude: exportAdopted.EXPORT_DIGEST_EXCLUDE.slice() }),
    fx.exportTreeDigest,
    'AppID 失败不得改动 adopt 期派生导出树',
  );
});

test('导出执行器：目标目录预先存在且为空 → 允许导出（仍要求摘要同源）', (t) => {
  const fx = buildAdoptedFixture(t);
  fs.mkdirSync(fx.targetDir, { recursive: true });
  const result = exportAdopted.exportAdoptedVersion(fx.baseOptions);
  assert.strictEqual(result.ok, true, '空目录应允许导出：' + JSON.stringify(result));
  assert.strictEqual(result.exportTreeDigest, fx.exportTreeDigest);
  assert.deepStrictEqual(
    h.listRelativeFiles(fx.targetDir).map((item) => item.path),
    h.listRelativeFiles(fx.exportRoot).map((item) => item.path),
  );
});

test('导出执行器：目标目录预先存在且为空时取消 → 只清本次内容，不删除既有目录', (t) => {
  const fx = buildAdoptedFixture(t);
  fs.mkdirSync(fx.targetDir, { recursive: true });
  let calls = 0;
  const result = exportAdopted.exportAdoptedVersion({
    ...fx.baseOptions,
    shouldCancel: () => {
      calls += 1;
      return calls >= 2;
    },
  });
  h.assertFailure(result, exportAdopted.EXPORT_CODES.CANCELLED);
  assert.ok(fs.existsSync(fx.targetDir), '预先存在的目录不得被删除');
  assert.deepStrictEqual(h.entriesOf(fx.targetDir), [], '本次复制进去的内容必须清空');
  assert.deepStrictEqual(h.entriesOf(fx.exportParentDir), [fx.targetName], '目标位置只应留下那个预先存在的空目录');
});

test('导出执行器：只接受既有 token，且拒绝不是 adopted attempt 的组合', (t) => {
  const fx = buildAdoptedFixture(t);

  const badToken = exportAdopted.exportAdoptedVersion({ ...fx.baseOptions, targetToken: 'C:\\随便一个路径' });
  h.assertFailure(badToken, exportAdopted.EXPORT_CODES.TARGET_INVALID);
  assert.match(badToken.message, /__default__/);

  const noParent = exportAdopted.exportAdoptedVersion({ ...fx.baseOptions, exportParentDir: 'relative/dir' });
  h.assertFailure(noParent, exportAdopted.EXPORT_CODES.TARGET_INVALID);

  // 请求的 attempt 与采用记录不一致 → 身份不符，零导出
  const wrongAttempt = exportAdopted.exportAdoptedVersion({ ...fx.baseOptions, attempt: 2 });
  assert.strictEqual(wrongAttempt.ok, false);
  assert.ok(
    [exportAdopted.EXPORT_CODES.IDENTITY_MISMATCH, exportAdopted.EXPORT_CODES.VERSION_NOT_FOUND].includes(wrongAttempt.code),
    '错误码不符：' + wrongAttempt.code,
  );
  assert.ok(!fs.existsSync(fx.targetDir));
});

test('IPC：agent:export-adopted 真实导出并只回传目录名/文件数/摘要；未知键与非法 token 被拒', async (t) => {
  const fx = buildAdoptedFixture(t);
  const ipc = toolsIpc.createAgentToolsIpc({ userDataDir: fx.userDataDir, checks: false, coordinator: null });
  assert.ok(ipc.commandNames.includes('agent:export-adopted'), '命令面必须含 agent:export-adopted');

  const ok = await ipc.invoke('agent:export-adopted', {
    projectId: PROJECT_ID,
    runId: RUN_ID,
    turnId: TURN_ID,
    attemptId: 'attempt-1',
    targetToken: '__default__',
  });
  assert.strictEqual(ok.ok, true, 'IPC 导出失败：' + JSON.stringify(ok));
  assert.strictEqual(ok.data.status, 'EXPORTED');
  assert.strictEqual(ok.data.targetName, fx.targetName);
  assert.strictEqual(ok.data.targetToken, '__default__');
  assert.ok(ok.data.fileCount > 0, '必须回传真实文件数');
  assert.match(ok.data.exportTreeDigest, /^sha256:[0-9a-f]{64}$/);
  assert.strictEqual(ok.data.sourceExportTreeDigest, fx.exportTreeDigest);
  assert.strictEqual(ok.data.appid.applied, false);
  assert.ok(fs.existsSync(fx.targetDir), 'IPC 成功后目标目录必须真实存在');
  h.assertNoPathLeak(ok, [fx.userDataDir, fx.exportParentDir, fx.targetDir]);

  // 未知键（渲染层想塞路径/命令）→ AGENT_PAYLOAD_INVALID
  const withPath = await ipc.invoke('agent:export-adopted', {
    projectId: PROJECT_ID,
    runId: RUN_ID,
    turnId: TURN_ID,
    attemptId: 'attempt-1',
    targetToken: '__default__',
    exportParentDir: fx.exportParentDir,
  });
  h.assertFailure(withPath, toolsIpc.CODES.PAYLOAD_INVALID);

  // 非法 token → 拒绝（不接受任意绝对路径）
  const badToken = await ipc.invoke('agent:export-adopted', {
    projectId: PROJECT_ID,
    runId: RUN_ID,
    turnId: TURN_ID,
    attemptId: 'attempt-1',
    targetToken: 'E:\\任意目录',
  });
  h.assertFailure(badToken, toolsIpc.CODES.PAYLOAD_INVALID);
});

test('模型口径：describeExportExecution / exportExecutorLabel 只如实反映状态，不预写 EXPORTED', async () => {
  const model = await import(pathToFileURL(path.join(REPO, 'src', 'components', 'agent', 'workspace', 'workspaceModel.mjs')).href);
  const idle = model.describeExportExecution(null);
  assert.strictEqual(idle.status, 'NOT_RUN');
  assert.strictEqual(idle.targetName, null);
  assert.strictEqual(idle.exportTreeDigest, null);

  // 未知名/中文状态不得被当成 EXPORTED（fail-closed 回 NOT_RUN）
  assert.strictEqual(model.describeExportExecution({ status: '已完成' }).status, 'NOT_RUN');
  assert.strictEqual(model.describeExportExecution({ status: 'exported' }).status, 'NOT_RUN');

  const digest = 'sha256:' + 'a'.repeat(64);
  const exported = model.describeExportExecution({
    status: 'EXPORTED',
    versionId: 'v2',
    targetToken: '__default__',
    targetName: 'adopted-p_export01-v2',
    fileCount: 12,
    exportTreeDigest: digest,
    appidKind: 'touristappid',
  });
  const label = model.exportExecutorLabel(exported);
  assert.match(label, /^版本树导出执行器：EXPORTED｜目标目录 adopted-p_export01-v2｜文件数 12｜导出树摘要 sha256:/);
  assert.deepStrictEqual(model.WS_EXPORT_TARGET_TOKENS.slice(), ['__default__', '__preview__']);

  // 失败态必须带得动真实错误码（面板据此显示原因，而不是显示成功）
  const failed = model.describeExportExecution({ status: 'FAILED', code: 'AGENT_EXPORT_FAILED', note: '复制失败' });
  assert.strictEqual(failed.code, 'AGENT_EXPORT_FAILED');
  assert.match(model.exportExecutorLabel(failed), /^版本树导出执行器：FAILED/);
});

test('UI 结构：版本面板接上真实执行器状态，且项目既有入口仍标明是另一条链', async () => {
  const panelPath = path.join(REPO, 'src', 'components', 'agent', 'workspace', 'LifecyclePanel.jsx');
  const source = fs.readFileSync(panelPath, 'utf8');
  // JSX 语法可解析（esbuild 在本沙箱不可用，用离线 parser 做结构证据）
  const babelParser = require('@babel/parser');
  assert.doesNotThrow(() => babelParser.parse(source, { sourceType: 'module', plugins: ['jsx'] }), 'LifecyclePanel.jsx 语法错误');

  // 执行器状态来自真实结果（NOT_RUN 分支保留回归锚点；其余分支才可能显示 EXPORTED）
  assert.match(source, /id="ws-export-executor-not-implemented"[\s\S]*?data-export-executor-state="NOT_RUN"/);
  assert.match(source, /id="ws-export-executor-result"/);
  assert.match(source, /data-export-executor-state=\{exportView\.status\}/);
  assert.match(source, /describeExportExecution\(exportState\)/);
  assert.match(source, /id="ws-export-executor-target"/);
  assert.match(source, /id="ws-export-executor-files"/);
  assert.match(source, /id="ws-export-executor-digest"/);
  // 两条链必须同时在文案里出现并被区分
  assert.match(source, /WS_EXPORT_ADOPTED_CHAIN_TEXT/);
  assert.match(source, /WS_EXPORT_PROJECT_ENTRY_TEXT/);
  const model = await import(pathToFileURL(path.join(REPO, 'src', 'components', 'agent', 'workspace', 'workspaceModel.mjs')).href);
  assert.match(model.WS_EXPORT_ADOPTED_CHAIN_TEXT, /另一条链/);
  assert.match(model.WS_EXPORT_PROJECT_ENTRY_TEXT, /另一条链/);
  assert.match(model.WS_EXPORT_PROJECT_ENTRY_TEXT, /不是本面板展示的 adopted 版本树/);
  assert.match(model.WS_EXPORT_EXECUTOR_NOT_IMPLEMENTED_TEXT, /^adopted 版本树 → 可交付目录的导出执行器：MISSING \/ NOT_RUN/);
});

test('接线：preload 暴露的 agent:* 通道与主进程注册的命令面一致（含新增导出通道）', () => {
  const preload = fs.readFileSync(PRELOAD, 'utf8');
  const exposed = new Set();
  const pattern = /ipcRenderer\.invoke\('(agent:[a-z-]+)'/g;
  let matched = pattern.exec(preload);
  while (matched) {
    exposed.add(matched[1]);
    matched = pattern.exec(preload);
  }
  assert.ok(exposed.has('agent:export-adopted'), 'preload 必须暴露 agent:export-adopted');
  // 冻结的 24 命令面不变：导出执行器挂在 smartStore 顶层（与 composerExport 同级），不塞进 workspaceAgent
  assert.match(
    preload,
    /exportAdoptedVersion: \(payload\) => ipcRenderer\.invoke\('agent:export-adopted', payload\)/,
  );
  const workspaceBlock = preload.slice(preload.indexOf('const workspaceAgent = Object.freeze({'));
  const workspaceBody = workspaceBlock.slice(0, workspaceBlock.indexOf('});'));
  assert.doesNotMatch(workspaceBody, /agent:export-adopted/, 'workspaceAgent 的冻结命令面不得混入导出通道');

  const registered = toolsIpc.createAgentToolsIpc({ userDataDir: 'C:/tmp' }).commandNames;
  assert.deepStrictEqual([...exposed].sort(), [...registered].sort(), 'preload 暴露面必须与注册命令面一致');
  assert.ok(registered.includes('agent:export-adopted'));
});
