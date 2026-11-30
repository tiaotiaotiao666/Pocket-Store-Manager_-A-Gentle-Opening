'use strict';

/**
 * E-CLOSE P1：微信固定运行器的 AppID 受控写入（副本）负例与正例。
 *
 * 验收口径（TASK §2「负例」）：
 * - 非法 AppID → BLOCKED，原树字节不变，不启动后续 automator；
 * - 原始导出树被篡改 → BLOCKED；
 * - 临时副本创建失败 → BLOCKED；
 * - applyAppid 失败 → BLOCKED，原树字节不变；
 * - 报告里「源候选摘要」与「验证副本摘要」必须是两个独立字段，不能互相冒充。
 *
 * 这些用例只跑进程内函数（不 spawn、不开微信、不写真实 userData），全部落在 os.tmpdir()。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO = path.resolve(__dirname, '..', '..');
const BASE_SRC = path.join(REPO, 'templates', 'base', 'ordering-base', '1.0.0', 'src');
const runner = require(path.join(REPO, 'scripts', 'wechat-devtools-run.cjs'));
const checksMod = require(path.join(REPO, 'desktop', 'agent-workspace', 'checks.cjs'));
const sourceBundle = require(path.join(REPO, 'desktop', 'agent-workspace', 'source-bundle.cjs'));

const VALID_APPID = 'wx3b1c04f63cf6cfd'; // 故意留 15 位，非法：用来验证门禁不吃「差不多就行」
const DEV_APPID = 'wx3b1c04f63cf6cfd0';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTree(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function dispose(t, dir) {
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不影响断言 */
    }
  });
}

/** 一份完整字节截图（路径 → sha256），用来证明「原树字节不变」。 */
function snapshotTree(root) {
  const entries = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        entries.push({
          relative: path.relative(root, full).split(path.sep).join('/'),
          sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        });
      }
    }
  };
  walk(root);
  return entries;
}

/** 用 Composer 真实 compose 出一棵导出树（与 agent-workspace.checks.test.cjs 同一套做法）。 */
async function composeExportTree(t) {
  const root = path.join(tempDir('wx-appid-candidate-'), 'candidate');
  copyTree(BASE_SRC, root);
  dispose(t, path.dirname(root));
  const pageFile = path.join(root, 'pages', 'menu', 'index.wxml');
  fs.writeFileSync(pageFile, fs.readFileSync(pageFile, 'utf8').replace(/<\/view>\s*$/, '  <view class="p1-note">e-close</view>\n</view>\n'));
  const read = sourceBundle.readTree(root);
  assert.strictEqual(read.ok, true, JSON.stringify(read));
  const derived = sourceBundle.deriveBundle({ candidateFiles: read.files, targetPages: ['menu'] });
  assert.strictEqual(derived.ok, true, JSON.stringify(derived));
  fs.writeFileSync(path.join(root, sourceBundle.BUNDLE_FILE), sourceBundle.renderBundle(derived.manifest));
  const parent = tempDir('wx-appid-export-');
  dispose(t, parent);
  const registry = checksMod.createCheckRegistry({});
  const dry = await registry.runCheck({ checkId: 'composer.dry-run', root, exportParentDir: parent });
  assert.strictEqual(dry.ok, true, JSON.stringify(dry));
  assert.strictEqual(dry.status, 'PASS', JSON.stringify(dry));
  assert.ok(dry.exportedRoot, 'composer.dry-run 必须给出平台派生导出根');
  return { exportRoot: dry.exportedRoot, exportTreeDigest: dry.exportTreeDigest };
}

/* ------------------------------------------------------------------ */

test('非法 AppID：APPID_INVALID，零副本、原树字节不变', (t) => {
  const root = path.join(tempDir('wx-appid-invalid-'), 'source');
  copyTree(BASE_SRC, root);
  dispose(t, path.dirname(root));
  const before = snapshotTree(root);
  const digestBefore = runner.treeDigestOf(root);

  for (const bad of [VALID_APPID, 'touristappid', '', 'wxZZZZZZZZZZZZZZZZ', 'not-an-appid']) {
    const prepared = runner.prepareVerificationCopy({ projectRoot: root, appid: bad });
    assert.strictEqual(prepared.ok, false, '非法 AppID 不得通过：' + bad);
    assert.strictEqual(prepared.code, 'APPID_INVALID');
    assert.strictEqual(prepared.appid.valid, false);
    assert.strictEqual(prepared.tempParent, '', '非法 AppID 不允许创建任何临时副本');
    assert.strictEqual(prepared.verificationCopy, null);
  }

  assert.deepStrictEqual(snapshotTree(root), before, '原树字节必须逐字节不变');
  assert.strictEqual(runner.treeDigestOf(root), digestBefore);
});

test('非 Composer 产物：applyAppid 失败 → BLOCKED，原树字节不变，副本已清理', (t) => {
  const root = path.join(tempDir('wx-appid-noncomposer-'), 'source');
  copyTree(BASE_SRC, root);
  dispose(t, path.dirname(root));
  const before = snapshotTree(root);
  const digestBefore = runner.treeDigestOf(root);

  const prepared = runner.prepareVerificationCopy({ projectRoot: root, appid: DEV_APPID });
  assert.strictEqual(prepared.ok, false, '缺 composition.lock.json 的源树不允许写 AppID');
  assert.strictEqual(prepared.code, 'APPID_TARGET_MISSING');
  assert.match(prepared.blocked, /AppID 后处理失败/);
  assert.strictEqual(prepared.appid.applied, false);
  assert.strictEqual(prepared.verificationCopy.applied, false);
  assert.strictEqual(prepared.sourceCandidate.mutated, false);
  assert.deepStrictEqual(snapshotTree(root), before, '原树字节必须逐字节不变');
  assert.strictEqual(runner.treeDigestOf(root), digestBefore);
  if (prepared.tempParent) assert.strictEqual(runner.removeTree(prepared.tempParent), true, '失败路径也要清理副本');
});

test('真实 Composer 导出树 + 合法 AppID：源候选摘要不变，副本摘要另记，侧车落地', async (t) => {
  const { exportRoot, exportTreeDigest } = await composeExportTree(t);
  const before = snapshotTree(exportRoot);
  const sourceDigestBefore = runner.treeDigestOf(exportRoot);

  const prepared = runner.prepareVerificationCopy({ projectRoot: exportRoot, appid: DEV_APPID });
  try {
    assert.strictEqual(prepared.ok, true, JSON.stringify(prepared));
    // 1) 源候选摘要必须与 Composer 的 exportTreeDigest 同源，并且没被 AppID 后处理污染
    assert.strictEqual(prepared.sourceCandidate.treeDigest, sourceDigestBefore);
    assert.strictEqual(prepared.sourceCandidate.treeDigest, exportTreeDigest, '源候选摘要必须等于 adopt 用的 exportTreeDigest');
    assert.strictEqual(prepared.sourceCandidate.mutated, false);
    assert.strictEqual(prepared.sourceCandidate.treeDigestAfterVerify, sourceDigestBefore);
    assert.deepStrictEqual(snapshotTree(exportRoot), before, '原导出树字节必须逐字节不变');

    // 2) 副本摘要必须与源候选摘要不同，并单独登记
    assert.ok(prepared.verificationCopy.treeDigestAfter);
    assert.notStrictEqual(prepared.verificationCopy.treeDigestAfter, prepared.sourceCandidate.treeDigest,
      '副本摘要不得冒充候选摘要');
    assert.strictEqual(prepared.verificationCopy.applied, true);
    assert.strictEqual(prepared.verificationCopy.treeDigestBefore, exportTreeDigest);

    // 3) 副本里 AppID 真的被写入、侧车存在、project.config.json 是目标 AppID
    const config = JSON.parse(fs.readFileSync(path.join(prepared.project, 'project.config.json'), 'utf8'));
    assert.strictEqual(config.appid, DEV_APPID);
    assert.ok(fs.existsSync(path.join(prepared.project, prepared.verificationCopy.sidecar)));
    assert.strictEqual(prepared.verificationCopy.identity.ok, true, JSON.stringify(prepared.verificationCopy.identity));
    assert.strictEqual(prepared.verificationCopy.identity.appidKind, 'real');

    // 4) 证据只说 masked + sha，不写 AppSecret / 完整 AppID
    assert.strictEqual(prepared.appid.masked, 'wx3b****f6cfd0');
    assert.strictEqual(prepared.appid.sha256, crypto.createHash('sha256').update(DEV_APPID, 'utf8').digest('hex'));
    assert.ok(!JSON.stringify(prepared.appid).includes(DEV_APPID), '报告里的 appid 字段不得出现完整 AppID');
  } finally {
    assert.strictEqual(runner.removeTree(prepared.tempParent), true, '成功路径同样必须清理一次性副本');
  }
});

test('临时副本创建失败：TEMP_COPY_FAILED，原树不动', (t) => {
  const missing = path.join(tempDir('wx-appid-missing-'), 'not-a-project');
  dispose(t, path.dirname(missing));
  const prepared = runner.prepareVerificationCopy({ projectRoot: missing, appid: DEV_APPID });
  assert.strictEqual(prepared.ok, false);
  assert.strictEqual(prepared.code, 'TEMP_COPY_FAILED');
  assert.strictEqual(prepared.tempParent, '');
  assert.strictEqual(prepared.verificationCopy, null);

  const direct = runner.createTempProjectCopy(missing, 'test');
  assert.strictEqual(direct.ok, false);
  assert.strictEqual(direct.code, 'TEMP_COPY_FAILED');
});

test('原导出树在验证期间被篡改：SOURCE_MUTATED，拒绝继续且不启动 automator', async (t) => {
  const { exportRoot, exportTreeDigest } = await composeExportTree(t);
  const target = path.join(exportRoot, 'pages', 'menu', 'index.wxss');
  const original = fs.readFileSync(target, 'utf8');

  // 正常路径：先确认干净树可以写入副本
  const okRun = runner.prepareVerificationCopy({ projectRoot: exportRoot, appid: DEV_APPID });
  assert.strictEqual(okRun.ok, true, JSON.stringify(okRun));
  runner.removeTree(okRun.tempParent);

  // 篡改发生在「副本写入完成、源树复核之前」：用进程内 seam 真实触发守卫
  const prepared = runner.prepareVerificationCopy({
    projectRoot: exportRoot,
    appid: DEV_APPID,
    onBeforeSourceRecheck: () => fs.appendFileSync(target, '\n/* tampered-during-verify */\n'),
  });
  try {
    assert.strictEqual(prepared.ok, false, '源树被改动时必须拒绝继续');
    assert.strictEqual(prepared.code, 'SOURCE_MUTATED');
    assert.strictEqual(prepared.sourceCandidate.mutated, true);
    assert.notStrictEqual(prepared.sourceCandidate.treeDigestAfterVerify, exportTreeDigest,
      '篡改后的源树摘要必须与 adopt 期登记的 exportTreeDigest 不同（真实链据此判 AGENT_EVIDENCE_STALE）');
  } finally {
    fs.writeFileSync(target, original, 'utf8');
    assert.strictEqual(runner.removeTree(prepared.tempParent), true, '被拒绝路径同样要清理副本');
  }
  // 还原后摘要回到原值
  assert.strictEqual(runner.treeDigestOf(exportRoot), exportTreeDigest);
});

test('导出树摘要与 Composer exportTreeDigest 同口径（排除 lock/report/md）', async (t) => {
  const { exportRoot, exportTreeDigest } = await composeExportTree(t);
  assert.strictEqual(runner.treeDigestOf(exportRoot), exportTreeDigest);
  // 这三份是 compose 之后才写的元数据，改动它们不应改变候选树摘要
  for (const excluded of runner.COMPOSER_EXCLUDES) {
    const file = path.join(exportRoot, excluded);
    if (fs.existsSync(file)) fs.appendFileSync(file, '\n');
  }
  assert.strictEqual(runner.treeDigestOf(exportRoot), exportTreeDigest);
});

test('必查交互清单是固定的 7 项，且每项都按关键项参与总状态', () => {
  const ids = runner.REQUIRED_INTERACTIONS.map((item) => item.id);
  assert.deepStrictEqual(ids, [
    'menu.category-switch',
    'menu.product-detail',
    'cart.quantity-add',
    'cart.quantity-decrease',
    'cart.open',
    'table.select',
    'checkout.enter',
  ]);
  // 缺任何一项（NOT_RUN）都不能得到 PASS
  const pages = [{ route: '/pages/menu/index', status: 'PASS' }];
  const interactions = runner.REQUIRED_INTERACTIONS.map((item) => ({ label: item.id, status: 'PASS', critical: true }));
  assert.strictEqual(runner.computeVerificationStatus({ pages, interactions }).status, 'PASS');
  for (const missing of ['NOT_RUN', 'BLOCKED']) {
    const partial = interactions.map((item, index) => (index === 2 ? { ...item, status: missing } : item));
    assert.notStrictEqual(runner.computeVerificationStatus({ pages, interactions: partial }).status, 'PASS',
      '必查项 ' + missing + ' 时不得 PASS');
  }
  const failed = interactions.map((item, index) => (index === 6 ? { ...item, status: 'FAIL' } : item));
  assert.strictEqual(runner.computeVerificationStatus({ pages, interactions: failed }).status, 'FAIL');
});
test('候选或 baseline 临时目录清理失败时不得保留完整 PASS', () => {
  const candidate = runner.applyCleanupTruthfulness({
    status: 'PASS',
    tempCleanup: [{ label: 'candidate', cleaned: false }],
  });
  assert.strictEqual(candidate.status, 'BLOCKED');
  assert.deepStrictEqual(candidate.cleanupIncomplete, ['candidate']);

  const baseline = runner.applyCleanupTruthfulness({
    status: 'PASS',
    tempCleanup: [{ label: 'candidate', cleaned: true }],
    baseline: { tempCleaned: false },
  });
  assert.strictEqual(baseline.status, 'BLOCKED');
  assert.deepStrictEqual(baseline.cleanupIncomplete, ['baseline']);

  const clean = runner.applyCleanupTruthfulness({
    status: 'PASS',
    tempCleanup: [{ label: 'candidate', cleaned: true }],
    baseline: { tempCleaned: true },
  });
  assert.strictEqual(clean.status, 'PASS');
});

test('证据只保留相对截图引用与文件摘要，命令输出中的绝对路径被脱敏', (t) => {
  const root = tempDir('wx-evidence-redaction-');
  dispose(t, root);
  const shots = path.join(root, 'shots');
  const baselineShots = path.join(root, 'baseline-shots');
  fs.mkdirSync(shots, { recursive: true });
  fs.mkdirSync(baselineShots, { recursive: true });
  const pageShot = path.join(shots, 'page.png');
  const baselineShot = path.join(baselineShots, 'baseline.png');
  fs.writeFileSync(pageShot, Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(baselineShot, Buffer.from([4, 5, 6]));
  const report = {
    status: 'PASS',
    pages: [{ route: '/pages/home/index', screenshot: pageShot }],
    interactions: [{ label: 'cart', screenshot: pageShot }],
    requiredInteractions: [],
    screenshots: [
      { side: 'candidate', label: '/pages/menu/index', file: pageShot },
      { side: 'baseline', label: '/pages/menu/index', file: baselineShot },
    ],
    baseline: { shots: [baselineShot] },
    steps: [{ stdout: 'opened ' + pageShot, stderr: '' }],
  };
  const view = runner.prepareReportForEvidence(report, path.join(root, 'wechat.json'), shots);
  assert.strictEqual(view.pages[0].route, '/pages/home/index');
  assert.strictEqual(view.pages[0].screenshot, 'shots/page.png');
  assert.strictEqual(view.interactions[0].screenshot, 'shots/page.png');
  assert.strictEqual(view.baseline.shots[0], 'baseline-shots/baseline.png');
  assert.strictEqual(view.screenshots[0].file, 'shots/page.png');
  assert.strictEqual(view.screenshots[0].bytes, 4);
  assert.match(view.screenshots[0].sha256, /^[0-9a-f]{64}$/);
  assert.strictEqual(view.screenshots[1].file, 'baseline-shots/baseline.png');
  assert.ok(!JSON.stringify(view).includes(root));
  assert.ok(!/[A-Za-z]:[\\/]/.test(JSON.stringify(view)));
  assert.match(view.steps[0].stdout, /<path>/);
});
test('页面 data.error 非空时不得把路由打开当成页面 PASS', () => {
  assert.strictEqual(runner.pageStatusOf({ error: '' }), 'PASS');
  assert.strictEqual(runner.pageStatusOf({ error: '目录加载失败' }), 'FAIL');
  const verdict = runner.computeVerificationStatus({
    pages: [{ route: '/pages/menu/index', status: runner.pageStatusOf({ error: '目录加载失败' }) }],
    interactions: [],
  });
  assert.strictEqual(verdict.status, 'FAIL');
});
