'use strict';

/**
 * code-edit 链路 dry-run（B 方案，2026-12-07）的守卫测试。
 *
 * 立场：候选本身就是一棵完整可运行的小程序工程，校验的是「能不能跑」，
 * 不是「像不像 FrontendPack 资产」。因此这里钉住三件事：
 *   1. 干净候选必须通过；
 *   2. 写坏 WXML / 幽灵组件必须红，且**红在正确的 check 上**（防表演）；
 *   3. 还原后必须回到与基线逐字一致的 PASS。
 *
 * 以及一条立场断言：AI 新建组件、给 WXML 加 import **不得**被本模块判非法
 * （那是 Composer 的 DSL 时代约束，本链路明确不继承）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const baseCandidate = require(path.join(REPO, 'desktop', 'frontend-reconstruct', 'base-candidate.cjs'));
const codeLoop = require(path.join(REPO, 'desktop', 'frontend-reconstruct', 'code-loop.cjs'));
const { runCodeEditDryRun, CODES } = require(path.join(REPO, 'desktop', 'frontend-reconstruct', 'code-edit-dry-run.cjs'));

function tempDir(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `code-edit-dry-run-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 真实物化 Base 骨架 + 真实 reproject，返回 attemptDir / candidateDir。 */
function makeAttempt(t, tag) {
  const userDataDir = tempDir(t, tag);
  const started = baseCandidate.materializeBaseCandidate({
    userDataDir,
    projectId: 'p_dryrun01',
    runId: 'frun-' + tag,
  });
  assert.equal(started.ok, true, 'Base 物化必须成功：' + JSON.stringify(started));
  const attemptDir = path.join(
    userDataDir, 'projects', 'p_dryrun01', 'frontend-runs', 'frun-' + tag, 'attempts', 'attempt-1',
  );
  return { userDataDir, attemptDir, candidateDir: path.join(attemptDir, 'candidate') };
}

async function runDry(attemptDir, round) {
  const projection = codeLoop.defaultReproject({
    attemptDir,
    round,
    candidate: { id: 'base-test', version: '1.0.0' },
  });
  assert.equal(projection.ok, true, '投影必须成功：' + JSON.stringify(projection));
  return runCodeEditDryRun({ attemptDir, projection });
}

function failedCheckIds(dry) {
  return (dry.checks || []).filter((c) => c.status === 'fail').map((c) => c.id).sort();
}

test('干净候选必须通过：mini:check + 引用自洽双绿', async (t) => {
  const { attemptDir } = makeAttempt(t, 'clean');
  const dry = await runDry(attemptDir, 1);
  assert.equal(dry.ok, true, '干净候选必须通过：' + JSON.stringify(dry.issues || []));
  assert.equal(dry.code, CODES.OK);
  assert.deepEqual(failedCheckIds(dry), []);
  const ids = (dry.checks || []).map((c) => c.id).sort();
  assert.deepEqual(ids, ['consistency', 'mini-check']);
});

test('写坏 WXML 必须红在 mini-check；幽灵组件必须红在 consistency；还原后回到基线', async (t) => {
  const { attemptDir, candidateDir } = makeAttempt(t, 'bite');

  const baseline = await runDry(attemptDir, 1);
  assert.equal(baseline.ok, true, '基线必须通过');

  // ① 追加未闭合的 <view>
  const wxml = path.join(candidateDir, 'pages', 'home', 'index.wxml');
  const originalWxml = fs.readFileSync(wxml, 'utf8');
  fs.writeFileSync(wxml, originalWxml + '\n<view class="broken">\n', 'utf8');
  const broken = await runDry(attemptDir, 2);
  assert.equal(broken.ok, false, '写坏 WXML 必须失败');
  assert.equal(broken.code, CODES.MINI_CHECK_FAILED);
  assert.ok(failedCheckIds(broken).includes('mini-check'), '必须红在 mini-check，实际：' + JSON.stringify(failedCheckIds(broken)));
  fs.writeFileSync(wxml, originalWxml, 'utf8');

  // ② usingComponents 指向不存在的组件
  const pageJson = path.join(candidateDir, 'pages', 'home', 'index.json');
  const originalJson = fs.readFileSync(pageJson, 'utf8');
  const parsed = JSON.parse(originalJson);
  parsed.usingComponents = parsed.usingComponents || {};
  parsed.usingComponents['ghost-comp'] = '/components/does-not-exist/index';
  fs.writeFileSync(pageJson, JSON.stringify(parsed, null, 2), 'utf8');
  const ghost = await runDry(attemptDir, 3);
  assert.equal(ghost.ok, false, '幽灵组件必须失败');
  assert.ok(failedCheckIds(ghost).includes('consistency'), '必须红在 consistency，实际：' + JSON.stringify(failedCheckIds(ghost)));
  fs.writeFileSync(pageJson, originalJson, 'utf8');

  // ③ 还原后必须与基线逐字一致（防「改哪都红在同一个地方」的表演）
  const restored = await runDry(attemptDir, 4);
  assert.equal(restored.ok, true, '还原后必须回到 PASS');
  assert.deepEqual(restored.checks, baseline.checks, '还原后 checks 必须与基线逐字一致');
});

test('立场：AI 新建组件、WXML 加 import 都不得被本链路判非法（不继承 Composer 的 DSL 内容闸）', async (t) => {
  const { attemptDir, candidateDir } = makeAttempt(t, 'freedom');

  // ① AI 新建一个 Base 里没有的组件，并在页面里注册
  const compDir = path.join(candidateDir, 'components', 'ai-made');
  fs.mkdirSync(compDir, { recursive: true });
  fs.writeFileSync(path.join(compDir, 'index.wxml'), '<view class="ai-made"><slot></slot></view>\n', 'utf8');
  fs.writeFileSync(path.join(compDir, 'index.wxss'), '.ai-made { color: #333; }\n', 'utf8');
  fs.writeFileSync(path.join(compDir, 'index.js'), 'Component({ properties: {} });\n', 'utf8');
  fs.writeFileSync(path.join(compDir, 'index.json'), '{"component":true}\n', 'utf8');

  const pageJson = path.join(candidateDir, 'pages', 'home', 'index.json');
  const parsed = JSON.parse(fs.readFileSync(pageJson, 'utf8'));
  parsed.usingComponents = parsed.usingComponents || {};
  parsed.usingComponents['ai-made'] = '/components/ai-made/index';
  fs.writeFileSync(pageJson, JSON.stringify(parsed, null, 2), 'utf8');

  const wxml = path.join(candidateDir, 'pages', 'home', 'index.wxml');
  const originalWxml = fs.readFileSync(wxml, 'utf8');
  // ② 用上这个新组件 + 加一条 import（Composer 的 DSL 闸会判这两条非法）
  fs.writeFileSync(
    wxml,
    originalWxml + '\n<ai-made>AI 新建的组件</ai-made>\n<import src="/templates/legacy.wxml" />\n',
    'utf8',
  );

  const dry = await runDry(attemptDir, 1);
  assert.equal(dry.ok, true, 'AI 新建组件 / 加 import 不得被本链路判非法：' + JSON.stringify(dry.issues || []));
});

test('fail-closed：overlay 越出 attempt、registryRoot 不一致、缺 overlayDir 一律拒绝', async (t) => {
  const { attemptDir } = makeAttempt(t, 'failclosed');
  const outside = tempDir(t, 'outside');

  const escaped = await runCodeEditDryRun({
    attemptDir,
    projection: { overlayDir: outside, overlayRegistryRoot: outside, assetRoots: [outside] },
  });
  assert.equal(escaped.ok, false);
  assert.equal(escaped.code, CODES.INPUT_INVALID);

  const mismatch = await runCodeEditDryRun({
    attemptDir,
    projection: {
      overlayDir: path.join(attemptDir, 'code-edit-overlays', 'overlay-1'),
      overlayRegistryRoot: path.join(attemptDir, 'somewhere-else'),
      assetRoots: [path.join(attemptDir, 'code-edit-overlays', 'overlay-1')],
    },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, CODES.INPUT_INVALID);

  const missing = await runCodeEditDryRun({ attemptDir, projection: {} });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, CODES.INPUT_INVALID);
});
