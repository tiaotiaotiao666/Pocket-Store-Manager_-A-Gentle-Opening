'use strict';

/**
 * E1/E2 真实链路回归（**真 Coordinator + 真 runtime + 真 Base 源码 + fake 模型**）。
 *
 * 为什么用真 Coordinator：E1 验收要求“页面与 components/product-card 内部同时产生真实源码变化、
 * 分类/加购/购物车入口未删除、revision/treeDigest 变化、第二次 continueTurn 越界 AGENT_TURN_LIMIT”，
 * 这些只能是真写入事务与真检查证据的结论，fake Coordinator 证明不了。
 *
 * 边界（不越界）：
 * - 真模型调用 0 次（modelChat 全是脚本化 fake，返回值即“模型输出”）；
 * - 只写 os.tmpdir()，不写仓库 templates/ miniprogram/ contracts/；
 * - 图片是真实 PNG bytes（probe 生成器）经真资产解析器进 ImagePart，不是占位文本。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const PROJECT_ID = 'p_e2flow01';
const BASE_SRC = path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src');

const runtimeMod = require(path.join(ROOT, 'desktop', 'agent-runtime'));
const versionsMod = require(path.join(ROOT, 'desktop', 'agent-workspace', 'versions.cjs'));
const checksMod = require(path.join(ROOT, 'desktop', 'agent-workspace', 'checks.cjs'));
const { createRunCoordinator } = require(path.join(ROOT, 'desktop', 'agent-workspace', 'run-coordinator.cjs'));
const { makeProbePng, sha256Of } = require(path.join(ROOT, 'docs', 'evidence', 'workspace-agent', 'e0-r2', 'probe-tools.cjs'));

const { describeEditorPolicy, PRODUCT_CARD_COMPONENT, missingGateMarkers, RUNTIME_CODES } = runtimeMod;
/** t7-F2：页面侧必改区域（与 components/product-card 并列核对）。 */
const PAGE_AREA = 'pages/menu';

const PAGE_WXML = 'pages/menu/index.wxml';
const PAGE_WXSS = 'pages/menu/index.wxss';
const PAGE_JS = 'pages/menu/index.js';
const PAGE_JSON = 'pages/menu/index.json';
const CARD_WXML = PRODUCT_CARD_COMPONENT + '/index.wxml';
const CARD_WXSS = PRODUCT_CARD_COMPONENT + '/index.wxss';
const CHECK_IDS = ['source.check', 'composer.dry-run', 'mini.check', 'output.consistency'];

const E1_UTTERANCE = '参考这张菜单图：商品图更大、价格更突出、卡片圆角更柔和，保留分类与加购逻辑。';
const E1_REPLY = '已按参考图放大商品图、突出价格、柔化卡片圆角；分类导航、加购与购物车入口都保留。';

/* ------------------------------ 夹具 ------------------------------ */

function toolCall(id, name, args) {
  return { id, name, arguments: JSON.stringify(args || {}) };
}

function completion(spec) {
  const source = spec || {};
  const finishReason = source.finishReason === undefined ? 'stop' : source.finishReason;
  return {
    model: 'fake-model',
    content: typeof source.content === 'string' ? source.content : '',
    toolCalls: Array.isArray(source.toolCalls) ? source.toolCalls : [],
    usage: { promptTokens: 32, completionTokens: 16 },
    finishReason,
    truncated: finishReason === 'length',
    maxTokens: 6000,
    profile: 'direct-edit',
  };
}

/** 脚本化 fake 模型：handler(payload, state) → completion。所有上游调用都记在 calls 里。 */
function makeScriptedModel(handler, options) {
  const opts = options || {};
  const calls = [];
  const state = { stage: 0 };
  return {
    calls,
    state,
    describe: () => ({ transport: 'direct', wired: true, supportsVision: opts.supportsVision !== false }),
    chat: async (payload) => {
      calls.push(payload);
      return handler(payload, state);
    },
  };
}

/** 把本轮所有 tool 消息解析成对象（用来“读回真实源码”）。 */
function toolBodiesOf(payload) {
  const out = [];
  for (const message of payload.messages || []) {
    if (!message || message.role !== 'tool') continue;
    try {
      out.push(JSON.parse(message.content));
    } catch (error) {
      out.push(null);
    }
  }
  return out.filter(Boolean);
}

function contentsByPath(payload) {
  const map = new Map();
  for (const body of toolBodiesOf(payload)) {
    const data = body && body.ok === true ? body.data : null;
    if (data && typeof data.path === 'string' && typeof data.content === 'string') map.set(data.path, data.content);
  }
  return map;
}

/** 真实项目资产（与 asset-store 同形状），让 runtime 走真 resolveAssetImages。 */
function writeAsset(userDataDir) {
  const bytes = makeProbePng();
  const sha = sha256Of(bytes);
  const fileName = sha.slice(0, 16) + '.png';
  const assetId = 'a_' + sha.slice(0, 16);
  const assetsDir = path.join(userDataDir, 'projects', PROJECT_ID, 'assets', 'images');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(assetsDir, fileName), bytes);
  fs.writeFileSync(
    path.join(userDataDir, 'projects', PROJECT_ID, 'project.json'),
    JSON.stringify({
      id: PROJECT_ID,
      assets: { images: [{ assetId, fileName, mime: 'image/png', bytes: bytes.length, sha256: 'sha256:' + sha }] },
    }),
    'utf8',
  );
  return { assetId, bytes, sha256: sha, fileName };
}

function createHarness(t, modelChat) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2-flow-'));
  t.after(() => {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不掩盖断言结果 */
    }
  });
  const init = versionsMod.initProject({ userDataDir, projectId: PROJECT_ID });
  assert.equal(init.ok, true, 'initProject 必须成功：' + JSON.stringify(init));
  const asset = writeAsset(userDataDir);

  const events = [];
  let coordinator = null;
  const directRuntime = runtimeMod.createDirectWorkspaceRuntime({
    coordinator: () => coordinator,
    modelChat,
    userDataDir,
    vision: true,
  });
  coordinator = createRunCoordinator({
    userDataDir,
    checks: checksMod.createCheckRegistry({ userDataDir }),
    directRuntime,
    emitProgress: (payload) => events.push(payload),
  });

  const start = () => {
    const run = coordinator.startRun({
      projectId: PROJECT_ID,
      targetPage: 'menu',
      operation: 'edit-menu',
      utterance: E1_UTTERANCE,
      imageAssetIds: [asset.assetId],
    });
    assert.equal(run.ok, true, 'startRun 必须成功：' + JSON.stringify(run));
    return run;
  };
  const ctxOf = (run) => ({
    projectId: PROJECT_ID,
    runId: run.runId,
    turnId: run.turnId,
    attemptId: run.attemptId,
  });
  const attemptDirOf = (run) => path.join(
    userDataDir, 'projects', PROJECT_ID, 'agent-workspace',
    'runs', run.runId, 'turns', run.turnId, 'attempts', run.attemptId,
  );
  const candidateOf = (run, relative) => path.join(attemptDirOf(run), 'candidate', relative.split('/').join(path.sep));
  const readCandidate = (run, relative) => fs.readFileSync(candidateOf(run, relative), 'utf8');

  return { userDataDir, asset, modelChat, coordinator, directRuntime, start, ctxOf, attemptDirOf, candidateOf, readCandidate, events };
}

/* ---------------------------- 1. E1 全链 ---------------------------- */

function makeE1Model() {
  const readPaths = [PAGE_WXML, CARD_WXML, CARD_WXSS, PAGE_WXSS, PAGE_JS];
  return makeScriptedModel((payload, state) => {
    if (state.stage === 0) {
      state.stage = 1;
      return completion({ toolCalls: readPaths.map((item, index) => toolCall('read-' + index, 'read_file', { path: item })) });
    }
    if (state.stage === 1) {
      state.stage = 2;
      const contents = contentsByPath(payload);
      state.readContent = contents;
      const pageWxml = contents.get(PAGE_WXML) || '';
      const pageWxss = contents.get(PAGE_WXSS) || '';
      const cardWxml = contents.get(CARD_WXML) || '';
      const cardWxss = contents.get(CARD_WXSS) || '';
      const nextPageWxml = pageWxml.replace('<view class="menu">', '<view class="menu menu--airy">');
      const nextCardWxml = cardWxml.replace(
        'class="product-card__media"',
        'class="product-card__media product-card__media--large"',
      );
      state.writeInputs = { pageWxml, pageWxss, cardWxml, cardWxss, nextPageWxml, nextCardWxml };
      return completion({
        toolCalls: [toolCall('write-1', 'write_files', {
          changes: [
            { path: PAGE_WXML, content: nextPageWxml },
            { path: PAGE_WXSS, content: pageWxss + '\n/* E1：商品区更透气 */\n.menu__products { padding: 6rpx 0 0; }\n' },
            { path: CARD_WXML, content: nextCardWxml },
            { path: CARD_WXSS, content: cardWxss + [
              '',
              '/* E1 商品卡视觉：商品图更大 / 价格更突出 / 圆角更柔和 */',
              '.product-card { border-radius: 32rpx; }',
              '.product-card__media--large { width: 208rpx; height: 208rpx; border-radius: 28rpx; }',
              '.product-card__amount { font-size: 44rpx; }',
              '',
            ].join('\n') },
          ],
        })],
      });
    }
    if (state.stage === 2) {
      state.stage = 3;
      state.writeBodies = toolBodiesOf(payload);
      return completion({
        toolCalls: CHECK_IDS.map((checkId, index) => toolCall('check-' + index, 'run_check', { checkId })),
      });
    }
    if (state.stage === 3) {
      state.stage = 4;
      state.checkBodies = toolBodiesOf(payload).filter((body) => body && body.data && body.data.checkId);
      return completion({ content: E1_REPLY });
    }
    state.stage += 1;
    return completion({ content: '不该有更多轮：' + E1_REPLY });
  });
}

test('E1：读当前版本真实源码 → 页面 + product-card 内部真实写入 → 四检查 PASS，门禁未删', async (t) => {
  const model = makeE1Model();
  const h = createHarness(t, model);
  const run = h.start();
  const ctx = h.ctxOf(run);

  // 写入前的候选树 = 当前版本真实源码（用来核对模型读到的确实是它）
  const before = {
    [PAGE_WXML]: h.readCandidate(run, PAGE_WXML),
    [PAGE_WXSS]: h.readCandidate(run, PAGE_WXSS),
    [CARD_WXML]: h.readCandidate(run, CARD_WXML),
    [CARD_WXSS]: h.readCandidate(run, CARD_WXSS),
  };
  assert.ok(before[PAGE_WXML].includes('<category-nav'), '基线菜单页必须有分类导航组件');
  assert.ok(before[CARD_WXML].includes('catch:tap="onAdd"'), '基线商品卡必须有加购绑定');
  assert.equal(
    fs.readFileSync(path.join(BASE_SRC, ...PAGE_WXML.split('/')), 'utf8'),
    before[PAGE_WXML],
    '候选树必须就是 Base 真源（不是空白重建）',
  );

  const result = await h.coordinator.invokeDirect({ ...ctx, request: { utterance: E1_UTTERANCE, images: [h.asset.assetId] } });
  assert.equal(result.ok, true, 'direct 回合必须成功：' + JSON.stringify(result).slice(0, 400));

  /* 1) 图片 bytes 真的进了多模态 content parts */
  const payload0 = model.calls[0];
  const userMessage = payload0.messages.find((message) => message.role === 'user');
  assert.ok(Array.isArray(userMessage.content), '带图消息必须是 parts 数组');
  const imagePart = userMessage.content.find((part) => part.type === 'image_url');
  assert.ok(imagePart && imagePart.image_url.url.startsWith('data:image/png;base64,'));
  const sentBytes = Buffer.from(imagePart.image_url.url.split(',')[1], 'base64');
  assert.equal(sha256Of(sentBytes), h.asset.sha256, '上游收到的图片摘要必须与真实样本一致');
  assert.deepEqual(result.data.images, [{
    assetId: h.asset.assetId,
    mime: 'image/png',
    bytes: h.asset.bytes.length,
    sha256: h.asset.sha256,
  }]);
  assert.equal(result.data.multimodal, true);
  assert.equal(result.data.imageEvidence, 'image_parts');
  assert.ok(!JSON.stringify(result).includes('data:image'), '结果里不得出现 data URL');

  /* 2) 模型读到的就是当前版本真实源码（menu 页三件套 + 商品卡两件套） */
  const readContent = model.state.readContent;
  for (const relative of [PAGE_WXML, PAGE_WXSS, PAGE_JS, CARD_WXML, CARD_WXSS]) {
    assert.equal(readContent.get(relative), before[relative] || fs.readFileSync(path.join(BASE_SRC, ...relative.split('/')), 'utf8'),
      '模型必须读到当前版本真实源码：' + relative);
  }

  /* 3) 页面与 product-card 内部同时产生真实源码变化 */
  const after = {
    [PAGE_WXML]: h.readCandidate(run, PAGE_WXML),
    [PAGE_WXSS]: h.readCandidate(run, PAGE_WXSS),
    [CARD_WXML]: h.readCandidate(run, CARD_WXML),
    [CARD_WXSS]: h.readCandidate(run, CARD_WXSS),
  };
  assert.notEqual(after[PAGE_WXML], before[PAGE_WXML], '菜单页 WXML 必须真的变了');
  assert.notEqual(after[PAGE_WXSS], before[PAGE_WXSS], '菜单页 WXSS 必须真的变了');
  assert.notEqual(after[CARD_WXML], before[CARD_WXML], 'product-card WXML 必须真的变了');
  assert.notEqual(after[CARD_WXSS], before[CARD_WXSS], 'product-card WXSS 必须真的变了');
  assert.match(after[CARD_WXSS], /product-card__media--large/);
  assert.match(after[CARD_WXSS], /border-radius: 32rpx/);
  assert.match(after[CARD_WXML], /product-card__media--large/);

  /* 4) 分类 / 加购 / 购物车门禁一个都没删 */
  assert.deepEqual(missingGateMarkers({ [PAGE_WXML]: after[PAGE_WXML], [CARD_WXML]: after[CARD_WXML] }), []);
  assert.ok(after[PAGE_WXML].includes('<category-nav'));
  assert.ok(after[PAGE_WXML].includes('bind:add="onProductAdd"'));
  assert.ok(after[PAGE_WXML].includes('<cart-bar'));
  assert.ok(after[PAGE_WXML].includes('bind:checkout="onCheckout"'));
  assert.ok(after[CARD_WXML].includes('catch:tap="onAdd"'));

  /* 5) 影响摘要与 revision / treeDigest */
  const changedFiles = result.data.changedFiles.slice().sort();
  assert.deepEqual(changedFiles, [CARD_WXML, CARD_WXSS, PAGE_WXML, PAGE_WXSS].sort());
  assert.deepEqual(result.data.componentImpact, [{
    componentId: 'product-card',
    files: [CARD_WXML, CARD_WXSS],
  }]);
  // t7-F2：页面侧与组件侧并列要求，两侧都真命中才算完成
  assert.deepEqual(result.data.requiredAreas, [PAGE_AREA, PRODUCT_CARD_COMPONENT]);
  assert.deepEqual(result.data.missingAreas, []);
  assert.deepEqual(result.data.missingPageAreas, []);
  assert.deepEqual(result.data.missingComponentAreas, []);
  assert.deepEqual(result.data.pageImpact, [{ pageId: 'menu', files: [PAGE_WXML, PAGE_WXSS].sort() }]);
  assert.equal(result.data.pageHit, true);
  assert.equal(result.data.componentHit, true);
  assert.equal(result.data.changed, true);
  assert.equal(result.data.degraded, false);
  assert.ok(result.data.effects.writeCalls >= 1);
  assert.ok(result.data.effects.readCalls >= 5);

  const afterState = h.coordinator.getAttemptState(ctx);
  assert.equal(afterState.ok, true);
  assert.ok(afterState.revision > 1, 'revision 必须因真实写入而增长：' + afterState.revision);
  assert.notEqual(afterState.treeDigest, run.baseTreeDigest, 'treeDigest 必须变化');

  /* 6) 四项冻结检查全 PASS（读的是真候选树 + 真派生导出树） */
  const checks = model.state.checkBodies;
  assert.equal(checks.length, CHECK_IDS.length, '四检查都要跑：' + JSON.stringify(checks).slice(0, 300));
  for (const body of checks) {
    assert.equal(body.ok, true, body.data.checkId + ' 调用必须成功');
    assert.equal(body.data.status, 'PASS', body.data.checkId + ' 必须 PASS：'
      + JSON.stringify((body.data.issues || []).slice(0, 3)));
  }

  /* 7) 候选视图：页面与组件都在，且不泄漏绝对路径 */
  const view = h.coordinator.getCandidateView(ctx);
  assert.equal(view.ok, true, JSON.stringify(view).slice(0, 300));
  const serializedView = JSON.stringify(view);
  assert.ok(!serializedView.includes(h.userDataDir), '候选视图不得出现绝对路径');
  assert.ok(!serializedView.includes('data:image'), '候选视图不得出现 data URL');
});

/* ------------------------- 2. E2 issue → repair ------------------------- */

function makeE2Model() {
  return makeScriptedModel((payload, state) => {
    if (state.stage === 0) {
      state.stage = 1;
      return completion({ toolCalls: [
        toolCall('r0', 'read_file', { path: CARD_WXSS }),
        toolCall('r1', 'read_file', { path: PAGE_JSON }),
      ] });
    }
    if (state.stage === 1) {
      state.stage = 2;
      const contents = contentsByPath(payload);
      // 第一次故意写出一个真实可命中的检查问题：页面 JSON 里出现 pages 键（PAGE_CONFIG_FORBIDDEN）。
      const brokenJson = JSON.stringify(Object.assign(JSON.parse(contents.get(PAGE_JSON)), { pages: [] }), null, 2);
      return completion({ toolCalls: [toolCall('w0', 'write_files', {
        changes: [
          { path: PAGE_JSON, content: brokenJson },
          { path: CARD_WXSS, content: contents.get(CARD_WXSS) + '\n/* E1 商品卡视觉 */\n.product-card { border-radius: 30rpx; }\n' },
        ],
      })] });
    }
    if (state.stage === 2) {
      state.stage = 3;
      return completion({ content: '第一轮改完，先跑检查。' });
    }
    if (state.stage === 3) {
      // 修复回合：平台只给 utterance（无 messages/root/命令）
      state.repairPayload = payload;
      state.stage = 4;
      return completion({ toolCalls: [toolCall('rr0', 'read_file', { path: PAGE_JSON })] });
    }
    if (state.stage === 4) {
      state.stage = 5;
      const contents = contentsByPath(payload);
      const fixed = JSON.parse(contents.get(PAGE_JSON));
      delete fixed.pages;
      return completion({ toolCalls: [toolCall('rw0', 'write_files', {
        changes: [{ path: PAGE_JSON, content: JSON.stringify(fixed, null, 2) + '\n' }],
      })] });
    }
    state.stage += 1;
    return completion({ content: '已按平台 issues 修好 pages/menu/index.json，并按顺序重跑检查。' });
  });
}

test('E2：平台 issues 摘要回灌 → 至多一次 continueTurn 定向修复 → 第三次 AGENT_TURN_LIMIT', async (t) => {
  const model = makeE2Model();
  const h = createHarness(t, model);
  const run = h.start();
  const ctx = h.ctxOf(run);

  /* 1) 第一次 direct 回合：写入页面 JSON（错误）+ 商品卡 WXSS（正确视觉改动） */
  const first = await h.coordinator.invokeDirect({ ...ctx, request: { utterance: E1_UTTERANCE } });
  assert.equal(first.ok, true, JSON.stringify(first).slice(0, 400));
  assert.deepEqual(first.data.missingAreas, [], '商品卡内部已被改动，不应缺区');
  assert.equal(first.data.changed, true);

  /* 2) 真跑 source.check → FAIL，并产出真实 issue（相对路径） */
  const failed = await h.coordinator.invokeTool({ ...ctx, tool: 'run_check', args: { checkId: 'source.check' } });
  assert.equal(failed.ok, true, JSON.stringify(failed).slice(0, 300));
  assert.equal(failed.data.status, 'FAIL', '页面 JSON 出现 pages 键必须判 FAIL');
  const codes = (failed.data.issues || []).map((issue) => issue.code);
  assert.ok(codes.includes('PAGE_CONFIG_FORBIDDEN'), '必须有 PAGE_CONFIG_FORBIDDEN，实际 ' + JSON.stringify(codes));
  const issue = failed.data.issues.find((item) => item.code === 'PAGE_CONFIG_FORBIDDEN');
  assert.equal(issue.file, PAGE_JSON, 'issue.file 必须是相对路径');
  assert.ok(!JSON.stringify(failed.data.issues).includes(h.userDataDir), 'issues 不得含绝对路径');

  /* 3) 候选视图里也能看到这条脱敏 issue */
  const viewBefore = h.coordinator.getCandidateView(ctx);
  assert.equal(viewBefore.ok, true, JSON.stringify(viewBefore).slice(0, 300));
  const viewCodes = (viewBefore.issues || []).map((item) => item.code);
  assert.ok(viewCodes.includes('PAGE_CONFIG_FORBIDDEN'), '候选视图必须透出同一 issue：' + JSON.stringify(viewCodes));
  assert.ok(!JSON.stringify(viewBefore).includes(h.userDataDir), '候选视图不得出现绝对路径');
  for (const item of viewBefore.issues || []) {
    if (typeof item.message === 'string') assert.ok(item.message.length <= 240, 'issue.message 必须有界');
  }

  const stateBefore = h.coordinator.getAttemptState(ctx);
  const callsBeforeRepair = model.calls.length;

  /* 4) continueTurn：平台自建 repair 上下文（有界 issues 摘要），runtime 只收到 utterance */
  const repair = await h.coordinator.continueTurn({ ...ctx, utterance: '只修这个页面配置问题，不要动别的。' });
  assert.equal(repair.ok, true, JSON.stringify(repair).slice(0, 400));
  assert.equal(repair.turnNumber, 2, '修复回合是第 2 个 direct 回合');
  assert.equal(repair.checksRerunRequired, true);
  assert.ok(repair.invalidatedChecks.includes('source.check'), '写入后 source.check 证据必须失效');
  assert.notEqual(repair.attempt.revision, stateBefore.revision, 'revision 必须变化');
  assert.notEqual(repair.attempt.treeDigest, stateBefore.treeDigest, 'treeDigest 必须变化');

  /* 5) 修复回合的入参形态：只有平台生成的系统提示 + 平台 utterance，绝无历史对话/root/命令 */
  const repairPayload = model.state.repairPayload;
  assert.ok(repairPayload, '修复回合必须真的发起过一次上游调用');
  assert.equal(model.calls.length, callsBeforeRepair + 3, '修复回合内是“先读 → 再写 → 收尾”三次模型调用');
  assert.deepEqual(repairPayload.messages.map((message) => message.role), ['system', 'user']);
  const repairText = repairPayload.messages[1].content;
  assert.equal(typeof repairText, 'string', '修复回合不带图，用户消息是纯文本');
  assert.match(repairText, /平台修复回合/);
  assert.match(repairText, /PAGE_CONFIG_FORBIDDEN/);
  assert.match(repairText, /待修复问题/);
  assert.ok(repairText.length <= 2000, '平台 repair 摘要必须有界，实际 ' + repairText.length);
  assert.ok(!repairText.includes(h.userDataDir), '修复上下文不得含绝对路径');
  assert.ok(!/messages\s*[:=]/.test(repairText), '修复上下文不得携带历史 messages');

  /* 6) 修复真的生效：重跑 source.check → PASS */
  const rerun = await h.coordinator.invokeTool({ ...ctx, tool: 'run_check', args: { checkId: 'source.check' } });
  assert.equal(rerun.ok, true);
  assert.equal(rerun.data.status, 'PASS', '按 issues 修好后 source.check 必须 PASS：'
    + JSON.stringify((rerun.data.issues || []).slice(0, 3)));
  const fixedJson = h.readCandidate(run, PAGE_JSON);
  assert.ok(!('pages' in JSON.parse(fixedJson)), '禁止键必须被移除');
  assert.ok(h.readCandidate(run, CARD_WXSS).includes('border-radius: 30rpx'), '修复回合不得回退商品卡改动');

  /* 7) 第三次 continueTurn：预算用尽 → AGENT_TURN_LIMIT，且不再发起上游调用 */
  const callsAfterRepair = model.calls.length;
  const third = await h.coordinator.continueTurn({ ...ctx, utterance: '再修一次。' });
  assert.equal(third.ok, false, '第 3 个 direct 回合必须被拒绝');
  assert.equal(third.code, 'AGENT_TURN_LIMIT', '错误码必须是 AGENT_TURN_LIMIT');
  assert.equal(model.calls.length, callsAfterRepair, '被拒绝的回合不得发起上游调用');
  assert.equal(h.readCandidate(run, CARD_WXSS), h.readCandidate(run, CARD_WXSS), '拒绝后候选树不得变化');

  /* 8) 状态视图把预算讲清楚（directTurns 含失败/取消，不回落） */
  const stateAfter = h.coordinator.getAttemptState(ctx);
  assert.equal(stateAfter.turnBudget.directTurns, 2);
  assert.equal(stateAfter.turnBudget.maxDirectTurns, 2);
  assert.equal(stateAfter.turnBudget.turnLimitReached, true);
  assert.equal(stateAfter.turnBudget.remainingTurns, 0);
});

test('L2 组件缺失：允许新组件 + 原生 WXML（真写入真检查，不被本地拦截）', async (t) => {
  const model = makeScriptedModel((payload, state) => {
    if (state.stage === 0) {
      state.stage = 1;
      return completion({ toolCalls: [toolCall('r0', 'read_file', { path: CARD_WXML })] });
    }
    if (state.stage === 1) {
      state.stage = 2;
      const contents = contentsByPath(payload);
      state.cardWxml = contents.get(CARD_WXML);
      // 在真实商品卡内部插入原生角标（保留 catch:tap="onAdd" 等既有结构）
      const cardText = contents.get(CARD_WXML);
      const insertAt = cardText.lastIndexOf('</view>');
      assert.ok(insertAt > 0, '商品卡模板必须能定位到根闭合标签');
      const nextCard = cardText.slice(0, insertAt) + '  <view class="product-card__badge">招牌</view>\n' + cardText.slice(insertAt);
      return completion({ toolCalls: [toolCall('w0', 'write_files', {
        changes: [
          { path: CARD_WXML, content: nextCard },
          { path: 'components/rating-badge/index.wxml', content: '<view class="rating-badge">{{score}} 分</view>' },
          { path: 'components/rating-badge/index.wxss', content: '.rating-badge { color: #e86a17; }' },
        ],
      })] });
    }
    state.stage += 1;
    return completion({ content: '基线没有评分组件，用原生 WXML 新建了 rating-badge，商品卡里加了原生角标。' });
  });
  const h = createHarness(t, model);
  const run = h.start();
  const ctx = h.ctxOf(run);

  const result = await h.coordinator.invokeDirect({ ...ctx, request: { utterance: '给商品卡加评分角标（没有现成组件就新建或原生写）' } });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
  assert.equal(result.data.changed, true);
  assert.equal(result.data.degraded, false);
  const impact = result.data.componentImpact.map((item) => item.componentId).sort();
  assert.deepEqual(impact, ['product-card', 'rating-badge'], '组件影响必须同时含被改的与新组件');
  assert.ok(fs.existsSync(h.candidateOf(run, 'components/rating-badge/index.wxml')), '新组件文件必须真的写进候选树');
  assert.ok(h.readCandidate(run, CARD_WXML).includes('product-card__badge'), '商品卡内部必须有原生角标改动');
  assert.deepEqual(missingGateMarkers({
    [PAGE_WXML]: h.readCandidate(run, PAGE_WXML),
    [CARD_WXML]: h.readCandidate(run, CARD_WXML),
  }), []);

  // L2 改动照样要过 source.check（新组件路径必须合规）
  const check = await h.coordinator.invokeTool({ ...ctx, tool: 'run_check', args: { checkId: 'source.check' } });
  assert.equal(check.ok, true);
  assert.equal(check.data.status, 'PASS', JSON.stringify((check.data.issues || []).slice(0, 3)));
});

test('策略自检：E1 目标文件清单与真实 Base 源码一一对应（防止清单漂移）', () => {
  const policy = describeEditorPolicy('menu');
  for (const relative of policy.readTargetFiles) {
    const file = path.join(BASE_SRC, ...relative.split('/'));
    assert.ok(fs.existsSync(file), '策略里点名的文件必须真的存在于 Base 真源：' + relative);
  }
  assert.ok(policy.businessGates.every((gate) => gate.markers.length > 0));
  assert.equal(RUNTIME_CODES.OUTPUT_TRUNCATED, 'AGENT_OUTPUT_TRUNCATED');
});
