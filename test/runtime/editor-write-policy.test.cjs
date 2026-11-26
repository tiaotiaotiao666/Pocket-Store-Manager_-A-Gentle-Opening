'use strict';

/**
 * E2-T2：Editor 策略 / 影响摘要 / 图像证据 / 失败脱敏 / 截断零执行（fake 模型 + fake Coordinator）。
 *
 * 这一层**不碰真实文件系统、不发真实上游**（图片用注入的 resolveImages + 真 PNG bytes），
 * 只验收 runtime 自己的判断：
 * - 系统提示词与 `describe().editor` 同源（真实源码必读、组件内部必改、门禁不得删、L1/L2 分层、一次修复）；
 * - `data.effects / changedFiles / componentImpact / requiredAreas / missingAreas / changed / degraded`
 *   只来自**成功**的工具调用（不读 reply，符合 X9）；
 * - 商品卡视觉请求只改页面外壳 → `missingAreas` 含 components/product-card 且 degraded（E1 第 3 条守门）；
 * - L1 业务能力缺失 → completed 但 degraded（如实降级，不伪造）；L2 组件缺失 → 原生 WXML/新组件都放行；
 * - assetId 纯文本**不是**图像证据；真实图片才 multimodal=true 且 payload 里是真 bytes；
 * - 失败保留 code/message/images/multimodal/tool trace 摘要，且脱敏（无 Key / data URL / 绝对路径 / 完整 prompt）；
 * - 截断时本批工具零执行（前一批已执行的 trace 保留）。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const runtime = require(path.join(ROOT, 'desktop', 'agent-runtime'));
const { makeProbePng, sha256Of } = require(path.join(ROOT, 'docs', 'evidence', 'workspace-agent', 'e0-r2', 'probe-tools.cjs'));

const {
  createDirectWorkspaceRuntime,
  DEFAULT_SYSTEM_PROMPT,
  PRODUCT_CARD_COMPONENT,
  BUSINESS_GATES,
  missingGateMarkers,
  classifyImageEvidence,
  scrubMessage,
  scrubText,
  RUNTIME_CODES,
} = runtime;

const CONTEXT = Object.freeze({
  projectId: 'proj-e2',
  runId: 'frun-e2',
  turnId: 'fturn-e2',
  attemptId: 'att-e2',
  subject: { kind: 'attempt', attemptId: 'att-e2' },
});

const PAGE_WXML = 'pages/menu/index.wxml';
const PAGE_WXSS = 'pages/menu/index.wxss';
const CARD_WXML = PRODUCT_CARD_COMPONENT + '/index.wxml';
const CARD_WXSS = PRODUCT_CARD_COMPONENT + '/index.wxss';
/** t7-F2：页面侧必改区域（与 components/product-card 并列核对）。 */
const PAGE_AREA = 'pages/menu';

/* ------------------------------ 夹具 ------------------------------ */

function makeModelChat(script, options) {
  const opts = options || {};
  const calls = [];
  let index = 0;
  return {
    calls,
    describe: () => ({ transport: 'direct', wired: true, supportsVision: opts.supportsVision === true }),
    chat: async (payload) => {
      calls.push(payload);
      const step = script[index];
      index += 1;
      if (!step) throw new Error('fake model 脚本已耗尽（第 ' + index + ' 次调用）');
      if (typeof step.throwMessage === 'string') throw new Error(step.throwMessage);
      return {
        model: 'fake-model',
        content: typeof step.content === 'string' ? step.content : '',
        toolCalls: Array.isArray(step.toolCalls) ? step.toolCalls : [],
        usage: { promptTokens: 10, completionTokens: 5 },
        finishReason: step.finishReason === undefined ? 'stop' : step.finishReason,
        truncated: step.truncated === true || step.finishReason === 'length',
        maxTokens: 6000,
        profile: 'direct-edit',
      };
    },
  };
}

function makeCoordinator(options) {
  const opts = options || {};
  const calls = [];
  return {
    calls,
    invokeTool: async (input) => {
      calls.push(input);
      if (typeof opts.invoke === 'function') return opts.invoke(input, calls.length);
      return { ok: true, data: { echoed: input.tool } };
    },
    assertRunActive: () => ({ ok: true }),
  };
}

function toolCall(id, name, args) {
  return { id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args || {}) };
}

function makeRuntime(options) {
  const opts = options || {};
  return createDirectWorkspaceRuntime({
    coordinator: opts.coordinator === undefined ? makeCoordinator() : opts.coordinator,
    modelChat: opts.modelChat,
    limits: opts.limits,
    vision: opts.vision,
    resolveImages: opts.resolveImages,
    userDataDir: opts.userDataDir,
  });
}

/** 一段“真实 PNG”：base64 必须能逐字节解回来（证明是图片 bytes，不是占位文本）。 */
function probeImage(assetId) {
  const bytes = makeProbePng();
  const sha256 = sha256Of(bytes);
  return {
    image: {
      assetId,
      mime: 'image/png',
      bytes: bytes.length,
      sha256,
      dataUrl: 'data:image/png;base64,' + bytes.toString('base64'),
    },
    meta: { assetId, mime: 'image/png', bytes: bytes.length, sha256 },
    bytes,
    sha256,
  };
}

/* ------------------- 1. 提示词与 describe().editor 同源 ------------------- */

test('系统提示词写明：读当前版本真实源码、组件内部必改、门禁不得删、L1/L2 分层、只一次修复', async () => {
  const modelChat = makeModelChat([{ content: '好的', finishReason: 'stop' }]);
  const run = makeRuntime({ modelChat });
  await run.invoke({ context: CONTEXT, request: { utterance: '按参考图调整菜单页' } });

  const system = modelChat.calls[0].messages[0];
  assert.equal(system.role, 'system');
  const prompt = system.content;
  assert.equal(prompt, DEFAULT_SYSTEM_PROMPT);

  // 1) 真实源码必读、不从空白重建、页面与组件都要改
  assert.match(prompt, /当前版本真实源码/);
  assert.match(prompt, /绝不从空白重建/);
  assert.match(prompt, /pages\/<页>\/index\.wxml/);
  assert.ok(prompt.includes(PRODUCT_CARD_COMPONENT + '/index.wxml|wxss'));
  assert.match(prompt, /至少一处\*\*可见变化\*\*/);
  // t7-F2：第 3 条必须**并列**写页面外壳与组件内部（两者同级、缺一不可）
  assert.match(prompt, /页面外壳与组件内部同时动手，两者并列、缺一不可/);
  assert.match(prompt, /\(a\) 页面侧 pages\/<页>\/index\.wxml 或 index\.wxss 至少一处\*\*可见变化\*\*（间距 \/ 标题 \/ 背景 \/ 排版等）/);
  assert.match(prompt, /\(b\) 组件侧 components\/product-card 内部至少一处可见变化/);
  assert.match(prompt, /只改组件内部 = 页面没命中/);
  assert.match(prompt, /只改页面外壳 = 组件内部没命中/);

  // 2) 业务门禁不得删除
  assert.match(prompt, /不得删除业务门禁/);
  assert.match(prompt, /bind:select="onSelectCategory"/);
  assert.match(prompt, /bind:add="onProductAdd"/);
  assert.match(prompt, /catch:tap="onAdd"/);
  assert.match(prompt, /bind:checkout="onCheckout"/);

  // 3) L1 / L2 分层
  assert.match(prompt, /L1 业务能力缺失 → 拒绝\/降级/);
  assert.match(prompt, /rejected\/degraded/);
  assert.match(prompt, /L2 组件缺失 → 可用原生 WXML 或新组件/);
  assert.match(prompt, /原生 WXML/);

  // 4) 修复回合只有平台摘要、且最多一次
  assert.match(prompt, /平台修复回合（最多一次）/);
  assert.match(prompt, /没有任何历史对话、没有 root、没有命令/);

  // 5) 顺序契约（E0 冻结文本）必须还在同一份提示词里
  assert.ok(prompt.includes(runtime.ORDER_CONTRACT));
  assert.match(prompt, /写入即失效/);

  // describe().editor 与提示词同源
  const described = run.describe().editor;
  assert.equal(described.productCardComponent, PRODUCT_CARD_COMPONENT);
  assert.equal(described.requiresComponentChangeForCardVisual, true);
  // t7-F2：页面侧也与组件侧并列（只加不减：旧字段含义不变）
  assert.equal(described.pageArea, PAGE_AREA);
  assert.equal(described.componentArea, PRODUCT_CARD_COMPONENT);
  assert.equal(described.requiresPageChangeForCardVisual, true);
  assert.ok(described.pageVisualPattern.includes('菜单页'));
  assert.ok(described.cardVisualCuePattern.includes('圆角'));
  assert.match(described.missingAreaSemantics, /pages\/<页>/);
  assert.deepEqual(described.readTargetFiles, [
    PAGE_WXML, PAGE_WXSS, 'pages/menu/index.js', CARD_WXML, CARD_WXSS,
  ]);
  assert.deepEqual(described.businessGates.map((gate) => gate.id), ['category-nav', 'add-to-cart', 'cart']);
  assert.deepEqual(described.capabilityLayers, {
    l1Missing: 'rejected/degraded',
    l2Missing: ['native-wxml', 'new-component'],
  });
  assert.deepEqual(described.repairTurn, { maxTurns: 1, source: 'platform-issues-summary' });
});

test('门禁标记清单与真实 base 源码同源：删掉加购绑定就能被发现', () => {
  const fs = require('node:fs');
  const baseDir = path.join(ROOT, 'templates', 'base', 'ordering-base', '1.0.0', 'src');
  const pageText = fs.readFileSync(path.join(baseDir, 'pages', 'menu', 'index.wxml'), 'utf8');
  const cardText = fs.readFileSync(path.join(baseDir, 'components', 'product-card', 'index.wxml'), 'utf8');
  assert.deepEqual(missingGateMarkers({ [PAGE_WXML]: pageText, [CARD_WXML]: cardText }), []);

  const broken = pageText.replace('bind:add="onProductAdd"', '');
  const missing = missingGateMarkers({ [PAGE_WXML]: broken, [CARD_WXML]: cardText });
  assert.deepEqual(missing, [{ gateId: 'add-to-cart', path: PAGE_WXML, missing: ['bind:add="onProductAdd"'] }]);
  for (const gate of BUSINESS_GATES) assert.ok(gate.scopes.length > 0, gate.id);
});

/* --------------------- 2. 影响摘要（页面 + 组件） --------------------- */

test('页面 + product-card 内部同时写入 → changedFiles/componentImpact 齐全，degraded=false', async () => {
  const modelChat = makeModelChat([
    {
      content: '',
      toolCalls: [
        toolCall('c1', 'read_file', { path: PAGE_WXML }),
        toolCall('c2', 'read_file', { path: CARD_WXSS }),
      ],
    },
    {
      content: '',
      toolCalls: [toolCall('c3', 'write_files', {
        changes: [
          { path: PAGE_WXML, content: '<view class="menu menu--airy"><category-nav /></view>' },
          { path: CARD_WXSS, content: '.product-card { border-radius: 28rpx; }' },
        ],
      })],
    },
    { content: '已按参考图放大商品图、突出价格、柔化圆角，分类/加购/购物车入口都保留。', finishReason: 'stop' },
  ]);
  const coordinator = makeCoordinator({ invoke: () => ({ ok: true, data: { revision: 3 } }) });
  const run = makeRuntime({ coordinator, modelChat });

  const result = await run.invoke({
    context: CONTEXT,
    request: { utterance: '商品图更大、价格更突出、圆角更柔和，保留分类与加购逻辑' },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  const data = result.data;
  assert.equal(data.status, 'completed');
  assert.deepEqual(data.requiredAreas, [PAGE_AREA, PRODUCT_CARD_COMPONENT]);
  assert.deepEqual(data.missingAreas, []);
  assert.equal(data.changed, true);
  assert.equal(data.degraded, false);
  assert.deepEqual(data.changedFiles, [CARD_WXSS, PAGE_WXML]);
  assert.deepEqual(data.componentImpact, [{ componentId: 'product-card', files: [CARD_WXSS] }]);
  assert.deepEqual(data.effects, { writeCalls: 1, deleteCalls: 0, checkCalls: 0, submitCalls: 0, readCalls: 2, okToolCalls: 3 });
  // 路径只进 data，不进 trace（trace 仍是 name/ok/latency/字节数那套结构字段）
  for (const trace of data.toolCalls) assert.ok(!JSON.stringify(trace).includes('index.wxml'));
});

test('商品卡视觉请求只改页面外壳 → missingAreas 点名 components/product-card 且 degraded（E1 第 3 条守门）', async () => {
  const modelChat = makeModelChat([
    { content: '', toolCalls: [toolCall('c1', 'write_files', { changes: [{ path: PAGE_WXSS, content: '.menu { padding: 8rpx; }' }] })] },
    { content: '改好了。', finishReason: 'stop' },
  ]);
  const run = makeRuntime({ coordinator: makeCoordinator(), modelChat });
  const result = await run.invoke({
    context: CONTEXT,
    request: { utterance: '商品图更大、价格更突出、圆角更柔和' },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.requiredAreas, [PAGE_AREA, PRODUCT_CARD_COMPONENT]);
  assert.deepEqual(result.data.missingAreas, [PRODUCT_CARD_COMPONENT]);
  assert.deepEqual(result.data.missingPageAreas, [], '页面已命中');
  assert.deepEqual(result.data.missingComponentAreas, [PRODUCT_CARD_COMPONENT]);
  assert.equal(result.data.pageHit, true);
  assert.equal(result.data.componentHit, false);
  assert.equal(result.data.changed, true);
  assert.equal(result.data.degraded, true, '只改页面外壳不算完成商品卡视觉请求');
});

test('非视觉请求（无商品卡关键词）不额外要求组件改动，只改页面不算 degraded', async () => {
  const modelChat = makeModelChat([
    { content: '', toolCalls: [toolCall('c1', 'write_files', { changes: [{ path: PAGE_WXML, content: '<view class="menu" />' }] })] },
    { content: '改完菜单页说明行。', finishReason: 'stop' },
  ]);
  const run = makeRuntime({ coordinator: makeCoordinator(), modelChat });
  const result = await run.invoke({ context: CONTEXT, request: { utterance: '把菜单页的说明行改成一句话' } });
  // 页面级请求 → 页面侧必改；没有商品卡视觉信号 → 不额外要求组件
  assert.deepEqual(result.data.requiredAreas, [PAGE_AREA]);
  assert.deepEqual(result.data.missingAreas, []);
  assert.equal(result.data.pageHit, true);
  assert.equal(result.data.componentHit, false);
  assert.equal(result.data.degraded, false);
});

/* ------------------ 2b. t7-F2：页面侧与组件侧并列核对 ------------------ */

test('t7-F2 只改组件未改页面 → missingAreas 同时报出页面项 pages/menu', async () => {
  // 真实链实测场景：模型把 product-card 内部改了一大片（+99/−97），pages/menu/** 零命中。
  const modelChat = makeModelChat([
    {
      content: '',
      toolCalls: [toolCall('c1', 'write_files', {
        changes: [{ path: CARD_WXSS, content: '.product-card { border-radius: 28rpx; }\n.product-card__amount { font-size: 44rpx; }' }],
      })],
    },
    { content: '商品卡内部已按参考图放大商品图并突出价格。', finishReason: 'stop' },
  ]);
  const run = makeRuntime({ coordinator: makeCoordinator(), modelChat });
  const result = await run.invoke({ context: CONTEXT, request: { utterance: '把菜单页的商品卡改成两列' } });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.requiredAreas, [PAGE_AREA, PRODUCT_CARD_COMPONENT], '页面侧与组件侧并列要求');
  assert.ok(result.data.missingAreas.includes(PAGE_AREA), '页面侧未命中必须报出来：' + JSON.stringify(result.data.missingAreas));
  assert.deepEqual(result.data.missingPageAreas, [PAGE_AREA]);
  assert.deepEqual(result.data.missingComponentAreas, []);
  assert.equal(result.data.pageHit, false);
  assert.equal(result.data.componentHit, true);
  assert.deepEqual(result.data.pageImpact, [], '页面影响为空就是页面没动');
  assert.deepEqual(result.data.componentImpact, [{ componentId: 'product-card', files: [CARD_WXSS] }]);
  const pageCheck = result.data.areaChecks.find((item) => item.area === PAGE_AREA);
  assert.deepEqual(pageCheck, { area: PAGE_AREA, kind: 'page', id: 'menu', required: true, hit: false, files: [] });
  assert.equal(result.data.degraded, true, '页面没命中 → 必须降级');
});

test('t7-F2 页面 + 组件都改 → missingAreas 为空、degraded=false', async () => {
  const modelChat = makeModelChat([
    {
      content: '',
      toolCalls: [toolCall('c1', 'write_files', {
        changes: [
          { path: PAGE_WXSS, content: '.menu__products { display: flex; flex-wrap: wrap; }' },
          { path: CARD_WXSS, content: '.product-card { width: 48%; }' },
        ],
      })],
    },
    { content: '菜单页改成两列，商品卡内部同步收窄。', finishReason: 'stop' },
  ]);
  const run = makeRuntime({ coordinator: makeCoordinator(), modelChat });
  const result = await run.invoke({ context: CONTEXT, request: { utterance: '把菜单页的商品卡改成两列' } });

  assert.deepEqual(result.data.missingAreas, []);
  assert.deepEqual(result.data.missingPageAreas, []);
  assert.deepEqual(result.data.missingComponentAreas, []);
  assert.equal(result.data.pageHit, true);
  assert.equal(result.data.componentHit, true);
  assert.deepEqual(result.data.pageImpact, [{ pageId: 'menu', files: [PAGE_WXSS] }]);
  assert.equal(result.data.areaChecks.every((item) => item.hit), true);
  assert.equal(result.data.degraded, false);
});

test('t7-F2 只改页面 → missingAreas 含组件项（组件侧核对没被放松）', async () => {
  const modelChat = makeModelChat([
    {
      content: '',
      toolCalls: [toolCall('c1', 'write_files', {
        changes: [{ path: PAGE_WXSS, content: '.menu__products { display: flex; }' }],
      })],
    },
    { content: '页面改成两列了。', finishReason: 'stop' },
  ]);
  const run = makeRuntime({ coordinator: makeCoordinator(), modelChat });
  const result = await run.invoke({ context: CONTEXT, request: { utterance: '把菜单页的商品卡改成两列' } });

  assert.ok(result.data.missingAreas.includes(PRODUCT_CARD_COMPONENT), '组件侧未命中必须报出来');
  assert.deepEqual(result.data.missingPageAreas, []);
  assert.deepEqual(result.data.missingComponentAreas, [PRODUCT_CARD_COMPONENT]);
  assert.equal(result.data.pageHit, true);
  assert.equal(result.data.componentHit, false);
  assert.equal(result.data.degraded, true);
});

/* ------------------------- 3. L1 / L2 能力分层 ------------------------- */

test('L1 业务能力缺失：不写文件、如实说明 → completed 但 degraded=true（不伪造实现）', async () => {
  const modelChat = makeModelChat([
    { content: '当前基线没有拼团与凑单业务能力，也没有对应后端接口；这一项不能实现，需要先补 L1 业务能力。', finishReason: 'stop' },
  ]);
  const run = makeRuntime({ coordinator: makeCoordinator(), modelChat });
  const result = await run.invoke({ context: CONTEXT, request: { utterance: '给菜单页加拼团和凑单功能' } });

  assert.equal(result.ok, true);
  assert.equal(result.data.status, 'completed');
  assert.equal(result.data.changed, false);
  assert.deepEqual(result.data.changedFiles, []);
  assert.deepEqual(result.data.effects, { writeCalls: 0, deleteCalls: 0, checkCalls: 0, submitCalls: 0, readCalls: 0, okToolCalls: 0 });
  assert.equal(result.data.degraded, true, '一个字都没改的 direct-edit 回合必须降级，而不是当成功');
  // reply 原样透传（X9：不改写模型措辞）
  assert.match(result.data.reply, /不能实现/);
});

test('L2 组件缺失：原生 WXML 与新组件都放行，不本地拦截，组件影响如实记录', async () => {
  const modelChat = makeModelChat([
    {
      content: '',
      toolCalls: [toolCall('c1', 'write_files', {
        changes: [
          { path: PAGE_WXML, content: '<view class="menu"><view class="menu__badge">招牌</view></view>' },
          // 角标要落在商品卡内部（组件侧命中；t7-F2 起页面/组件两侧并列核对）
          { path: CARD_WXML, content: '<view class="product-card"><view class="product-card__badge">招牌</view></view>' },
          { path: 'components/rating-badge/index.wxml', content: '<view class="rating-badge">{{score}}</view>' },
          { path: 'components/rating-badge/index.wxss', content: '.rating-badge { color: #e86a17; }' },
        ],
      })],
    },
    { content: '基线没有评分组件，我用原生 WXML 写了一个新的 rating-badge 并接进商品卡。', finishReason: 'stop' },
  ]);
  const coordinator = makeCoordinator();
  const run = makeRuntime({ coordinator, modelChat });
  const result = await run.invoke({ context: CONTEXT, request: { utterance: '给商品卡加评分角标（没有现成组件就用原生写）' } });

  assert.equal(result.ok, true);
  assert.equal(result.data.changed, true);
  assert.deepEqual(result.data.requiredAreas, [PRODUCT_CARD_COMPONENT], '只说商品卡 → 不强制页面外壳');
  assert.deepEqual(result.data.missingAreas, []);
  assert.equal(result.data.degraded, false);
  // 新组件路径不被 runtime 本地拦截：全部原样下发 Coordinator（路径裁决归平台）
  assert.equal(coordinator.calls.length, 1);
  assert.equal(coordinator.calls[0].tool, 'write_files');
  assert.equal(coordinator.calls[0].args.changes.length, 4);
  assert.deepEqual(result.data.componentImpact, [
    { componentId: 'product-card', files: [CARD_WXML] },
    {
      componentId: 'rating-badge',
      files: ['components/rating-badge/index.wxml', 'components/rating-badge/index.wxss'],
    },
  ]);
  // 策略明确允许原生 WXML / 新组件（提示词与 describe 同源）
  assert.match(DEFAULT_SYSTEM_PROMPT, /原生 WXML/);
  assert.deepEqual(run.describe().editor.capabilityLayers.l2Missing, ['native-wxml', 'new-component']);
});

/* --------------------------- 4. 图像证据 --------------------------- */

test('assetId 纯文本不是图像证据：multimodal=false，payload 里没有 image_url', async () => {
  const modelChat = makeModelChat([{ content: '我只看到文字，没有收到图片。', finishReason: 'stop' }], { supportsVision: true });
  const run = makeRuntime({ modelChat });
  const result = await run.invoke({
    context: CONTEXT,
    request: { utterance: '参考图 assetId 是 a_0123456789abcdef，按它调整配色' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.multimodal, false);
  assert.equal(result.data.imageEvidence, 'asset_id_text_only');
  assert.deepEqual(result.data.images, []);
  const userMessage = modelChat.calls[0].messages.find((message) => message.role === 'user');
  assert.equal(typeof userMessage.content, 'string', 'assetId 文本不得被构造成 image_url');
  assert.ok(!JSON.stringify(modelChat.calls[0].messages).includes('image_url'));
  // 判定函数本身也是单一来源
  assert.equal(classifyImageEvidence({ images: [], utterance: 'a_0123456789abcdef' }).kind, 'asset_id_text_only');
  assert.equal(classifyImageEvidence({ images: [], utterance: '没有图' }).kind, 'none');
});

test('真实图片：image parts 里是逐字节一致的图片 bytes，multimodal=true，结果只回元数据', async () => {
  const assetId = 'a_0123456789abcdef';
  const probe = probeImage(assetId);
  const modelChat = makeModelChat([{ content: '图里有一个红色圆形和蓝色方块。', finishReason: 'stop' }], { supportsVision: true });
  const run = makeRuntime({
    modelChat,
    vision: true,
    resolveImages: ({ assetIds }) => ({ images: [Object.assign({}, probe.image, { assetId: assetIds[0] })], meta: [probe.meta] }),
  });
  const result = await run.invoke({
    context: CONTEXT,
    request: { utterance: '这张参考图的主色与布局是什么？', images: [assetId] },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.multimodal, true);
  assert.equal(result.data.imageEvidence, 'image_parts');
  assert.deepEqual(result.data.images, [probe.meta]);

  const userMessage = modelChat.calls[0].messages.find((message) => message.role === 'user');
  assert.ok(Array.isArray(userMessage.content));
  const imagePart = userMessage.content.find((part) => part.type === 'image_url');
  assert.ok(imagePart, '上游 payload 必须有 image_url content part');
  const sent = Buffer.from(imagePart.image_url.url.split(',')[1], 'base64');
  assert.equal(sent.length, probe.bytes.length, '发送字节数必须与真实样本一致');
  assert.equal(sha256Of(sent), probe.sha256, '发送内容摘要必须与真实样本一致');
  assert.ok(!JSON.stringify(result).includes('data:image'), '结果里不得出现 data URL');
});

/* ------------------------ 5. 失败路径与脱敏 ------------------------ */

test('模型调用失败：保留 code/message/images/multimodal/tool trace 摘要，并脱敏 Key/data URL/绝对路径/完整 prompt', async () => {
  const utterance = '请按参考图把 menu 页商品卡改得更大更贵气（这是完整提示词，绝不能出现在失败体里）';
  const leakyMessage = 'upstream 400: Authorization: Bearer sk-live-abcdef1234567890 '
    + 'body={"image":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="} '
    + 'config=C:\\Users\\dev\\AppData\\secret\\prompt.txt '
    + 'prompt=' + utterance;
  const probe = probeImage('a_0123456789abcdef');
  const modelChat = makeModelChat([{ throwMessage: leakyMessage }], { supportsVision: true });
  const coordinator = makeCoordinator({ invoke: () => ({ ok: true, data: { content: 'SRC' } }) });
  const run = makeRuntime({
    modelChat,
    coordinator,
    vision: true,
    resolveImages: () => ({ images: [probe.image], meta: [probe.meta] }),
  });
  // 先成功跑一次工具，让 trace 摘要里真的有一条记录
  const result = await run.invoke({
    context: CONTEXT,
    request: { utterance, images: ['a_0123456789abcdef'] },
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, RUNTIME_CODES.TXN_ABORTED, '真实 code 必须保留');
  assert.equal(result.issues[0].code, 'model_call_failed');
  // 失败体形状：images/multimodal/imageEvidence/steps/toolCalls 都要在
  assert.deepEqual(result.data.images, [probe.meta]);
  assert.equal(result.data.multimodal, true);
  assert.equal(result.data.imageEvidence, 'image_parts');
  assert.equal(result.data.status, 'failed');
  assert.ok(Array.isArray(result.data.toolCalls));
  assert.ok(Array.isArray(result.data.steps));
  assert.equal(result.data.modelCalls, 1);

  // 脱敏：无 Key / data URL / base64 正文 / 绝对路径，且 message 有界
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('sk-live-abcdef1234567890'), '不得出现 Key');
  assert.ok(!serialized.includes('data:image'), '不得出现 data URL');
  assert.ok(!serialized.includes('iVBORw0KGgo'), '不得出现图片 base64');
  assert.ok(!/[A-Za-z]:\\\\|C:\\Users/.test(serialized), '不得出现绝对路径');
  assert.ok(!serialized.includes('完整提示词'), '不得出现完整 prompt');
  assert.ok(result.message.length <= 240, 'message 必须有界，实际 ' + result.message.length);
  assert.match(result.message, /\<redacted-key\>|\<redacted-image-data-url\>/, '必须留下脱敏标记');

  // 脱敏函数本身（单一来源）
  const scrubbed = scrubText('path C:\\Users\\a\\b.txt key sk-1234567890abcdef data:image/png;base64,AAAAAAAABBBBBBBB');
  assert.equal(scrubbed.redacted, true);
  assert.ok(!scrubbed.text.includes('C:\\Users'));
  assert.ok(!scrubbed.text.includes('sk-1234567890abcdef'));
  assert.ok(!scrubbed.text.includes('data:image'));
  assert.equal(scrubMessage(''), '运行时错误（详情已被脱敏）');
});

test('工具失败但仍跑完：失败 envelope 也带 images/multimodal 摘要（不丢上下文）', async () => {
  const probe = probeImage('a_0123456789abcdef');
  const modelChat = makeModelChat([
    { content: '', toolCalls: [toolCall('c1', 'write_files', { changes: [{ path: PAGE_WXML, content: 'x' }] })] },
    { content: '写不进去，先停一下。', finishReason: 'stop' },
  ], { supportsVision: true });
  const coordinator = makeCoordinator({
    invoke: () => ({ ok: false, code: 'AGENT_PATH_INVALID', message: '路径越界：C:\\Users\\a\\b.wxml' }),
  });
  const run = makeRuntime({
    modelChat,
    coordinator,
    vision: true,
    resolveImages: () => ({ images: [probe.image], meta: [probe.meta] }),
  });
  const result = await run.invoke({
    context: CONTEXT,
    request: { utterance: '按图调整商品卡', images: ['a_0123456789abcdef'] },
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.multimodal, true, '成功回合也必须报 multimodal');
  assert.equal(result.data.changed, false, '失败的写入不算改动');
  assert.equal(result.data.toolCalls[0].ok, false);
  assert.equal(result.data.toolCalls[0].errorCode, 'AGENT_PATH_INVALID');
  // 回填给模型的 tool 正文里保留真实错误码，但不把绝对路径原样透出去
  const toolMessage = modelChat.calls[1].messages.find((message) => message.role === 'tool');
  const body = JSON.parse(toolMessage.content);
  assert.equal(body.error.code, 'AGENT_PATH_INVALID');
});

/* --------------------------- 6. 截断零执行 --------------------------- */

test('第二批截断：本批工具零执行（Coordinator 只收到第一批），trace 保留已执行的那条', async () => {
  const modelChat = makeModelChat([
    { content: '', toolCalls: [toolCall('c1', 'read_file', { path: PAGE_WXML })] },
    {
      content: '（写了一半的源码…',
      finishReason: 'length',
      toolCalls: [
        toolCall('c2', 'write_files', { changes: [{ path: PAGE_WXML, content: 'x' }] }),
        toolCall('c3', 'write_files', { changes: [{ path: CARD_WXSS, content: 'y' }] }),
      ],
    },
    { content: '不该有第三轮' },
  ]);
  const coordinator = makeCoordinator();
  const run = makeRuntime({ coordinator, modelChat });
  const result = await run.invoke({ context: CONTEXT, request: { utterance: '按参考图改商品卡' } });

  assert.equal(result.ok, false);
  assert.equal(result.code, RUNTIME_CODES.OUTPUT_TRUNCATED);
  assert.equal(result.data.status, 'output_truncated');
  assert.equal(result.data.retryable, true);
  assert.deepEqual(coordinator.calls.map((call) => call.tool), ['read_file'], '截断批的写工具一个都不能执行');
  assert.equal(result.data.toolCalls.length, 1, '已执行的那条 trace 必须保留');
  assert.equal(result.data.toolCalls[0].name, 'read_file');
  assert.equal(result.data.steps.length, 2);
  assert.equal(result.data.steps[1].truncated, true);
  assert.equal(modelChat.calls.length, 2, '截断后不得再发起上游调用');
  assert.equal(result.data.multimodal, false);
  assert.equal(result.data.imageEvidence, 'none');
});
