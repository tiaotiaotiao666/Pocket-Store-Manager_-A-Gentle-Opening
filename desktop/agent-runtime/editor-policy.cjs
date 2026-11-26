'use strict';

/**
 * E 阶段 T2：Runtime 侧编辑策略（页面 + 组件真实写入 / 业务门禁 / L1-L2 能力分层 / 修复回合）。
 *
 * 为什么单独一份：这些是**模型可见的硬约束**，必须同时出现在
 * 1) 系统提示词（模型据此行动）、2) `describe().editor`（UI/验证器可读的同一份契约）。
 * 两处共用本模块导出的文本与常量，避免出现第二套措辞。
 *
 * 纯常量 + 纯函数：不读文件、不写盘、不碰 Electron。
 */

/** E1 默认目标页（8 页枚举里的菜单页）。 */
const DEFAULT_TARGET_PAGE = 'menu';
/** 商品卡组件目录（E1 要求“页面与组件内部同时变化”）。 */
const PRODUCT_CARD_COMPONENT = 'components/product-card';
/** 组件目录前缀：`components/<id>/...`。 */
const COMPONENT_PREFIX = 'components/';
/** 页面目录前缀：`pages/<page>/...`。 */
const PAGE_PREFIX = 'pages/';
/** 单次回合里最多记这么多条改动路径（有界，进 data 不进 trace）。 */
const MAX_TRACKED_PATHS = 32;
/** 路径上限（字符）：只收相对路径。 */
const MAX_PATH_CHARS = 160;

const PAGE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const RELATIVE_PATH_PATTERN = /^[A-Za-z0-9_@./-]+$/;

/**
 * 商品卡视觉请求的关键词：命中即要求本回合**至少改动一处 product-card 内部文件**
 * （只改页面外壳不算完成 —— E1 验收第 3 条）。
 */
const CARD_VISUAL_PATTERN = /(商品卡|商品图|卡片|圆角|价格|图片更大|图更大|更突出|留白)/;

/**
 * t7-F2：**组件是否必须动**的判定（比 CARD_VISUAL_PATTERN 更宽一点：单纯点名“商品卡”也算）。
 * 真实链实测：模型改了 components/product-card/index.wxss（+99/−97）却完全没碰 pages/menu/**，
 * 而平台当时只核对组件侧 —— 所以组件侧与页面侧必须**并列**核对，见 requiredAreasOf。
 */
const CARD_COMPONENT_PATTERN = /(商品卡|卡片|product-card)/;

/**
 * t7-F2：**页面外壳是否有可见变化要求**的两个信号：
 * - PAGE_VISUAL_PATTERN：请求里明确提到页面级外观（页面/菜单页/参考图/间距/标题/背景/排版/列数/配色…）；
 * - CARD_VISUAL_CUE_PATTERN：卡片视觉细节（商品图更大/圆角/价格/留白/布局…）——这类改动必然要配合页面外壳，
 *   所以也要求页面侧至少一处可见变化。
 *
 * 刻意**不含**单独的“商品卡”三个字：只说“给商品卡加个角标”属于 L2 组件能力补齐，
 * 不强制页面外壳变化（否则会把合理的组件级改动误判成未完成）。
 */
const PAGE_VISUAL_PATTERN = /(页面|菜单页|首页|菜单图|参考图|间距|留白|排版|布局|列|标题|副标题|背景|配色|颜色|字号|字体|整体|风格|大气|清爽|边距|内边距|分割线|空出来)/;
const CARD_VISUAL_CUE_PATTERN = /(商品图|圆角|价格|图片更大|图更大|更突出|留白|视觉|美观|好看|设计|字号|间距|配色|两列|三列|布局|排版)/;

/** 目标页 + 商品卡必须先读/后改的真实源码（相对路径，按页 id 派生）。 */
function readTargetFiles(targetPage, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const page = typeof targetPage === 'string' && PAGE_ID_PATTERN.test(targetPage)
    ? targetPage
    : DEFAULT_TARGET_PAGE;
  const files = [
    PAGE_PREFIX + page + '/index.wxml',
    PAGE_PREFIX + page + '/index.wxss',
    PAGE_PREFIX + page + '/index.js',
  ];
  if (opts.component !== false) {
    files.push(PRODUCT_CARD_COMPONENT + '/index.wxml', PRODUCT_CARD_COMPONENT + '/index.wxss');
  }
  return files;
}

/**
 * 业务门禁：视觉调整不得删除这些入口（与 `templates/base/ordering-base/1.0.0/src` 真实源码同源）。
 * 每个 scope 给一份“标记必须仍然存在”的清单，删掉任一 → 该门禁缺失。
 */
const BUSINESS_GATES = Object.freeze([
  Object.freeze({
    id: 'category-nav',
    label: '分类导航',
    scopes: Object.freeze([
      Object.freeze({ path: PAGE_PREFIX + 'menu/index.wxml', markers: Object.freeze(['<category-nav', 'bind:select="onSelectCategory"']) }),
    ]),
  }),
  Object.freeze({
    id: 'add-to-cart',
    label: '加购',
    scopes: Object.freeze([
      Object.freeze({ path: PAGE_PREFIX + 'menu/index.wxml', markers: Object.freeze(['bind:add="onProductAdd"']) }),
      Object.freeze({ path: PRODUCT_CARD_COMPONENT + '/index.wxml', markers: Object.freeze(['catch:tap="onAdd"']) }),
    ]),
  }),
  Object.freeze({
    id: 'cart',
    label: '购物车',
    scopes: Object.freeze([
      Object.freeze({ path: PAGE_PREFIX + 'menu/index.wxml', markers: Object.freeze(['<cart-bar', 'bind:checkout="onCheckout"']) }),
      Object.freeze({ path: PAGE_PREFIX + 'menu/index.wxml', markers: Object.freeze(['<cart-panel']) }),
    ]),
  }),
]);

/**
 * 门禁缺失检查：`sources` 传 `{ 'pages/menu/index.wxml': 文本, ... }`。
 * 只检查**给了文本的文件**里的标记；文本缺失（文件被删）同样算缺失。
 * @returns {Array<{gateId: string, path: string, missing: string[]}>}
 */
function missingGateMarkers(sources) {
  const map = sources && typeof sources === 'object' ? sources : {};
  const out = [];
  for (const gate of BUSINESS_GATES) {
    for (const scope of gate.scopes) {
      const text = typeof map[scope.path] === 'string' ? map[scope.path] : '';
      const missing = scope.markers.filter((marker) => !text.includes(marker));
      if (missing.length > 0) out.push({ gateId: gate.id, path: scope.path, missing });
    }
  }
  return out;
}

/** 归一化一条相对路径：拒绝绝对路径/反斜杠/超长，其余转成 POSIX 相对形式。 */
function normalizeRelativePath(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '' || raw.length > MAX_PATH_CHARS) return null;
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) return null;
  const normalized = raw.split('\\').join('/').replace(/^\.\//, '');
  if (normalized === '' || normalized.startsWith('..') || !RELATIVE_PATH_PATTERN.test(normalized)) return null;
  return normalized;
}

/** 路径 → 区域：`page` / `component` / `other`，并给出页面 id 或组件 id。 */
function classifyPath(value) {
  const relative = normalizeRelativePath(value);
  if (!relative) return { ok: false, relative: null, area: 'other', id: null };
  if (relative.startsWith(PAGE_PREFIX)) {
    const parts = relative.split('/');
    return { ok: true, relative, area: 'page', id: parts.length > 1 ? parts[1] : null };
  }
  if (relative.startsWith(COMPONENT_PREFIX)) {
    const parts = relative.split('/');
    return { ok: true, relative, area: 'component', id: parts.length > 1 ? parts[1] : null };
  }
  return { ok: true, relative, area: 'other', id: null };
}

/**
 * 组件影响摘要：`components/<id>/...` → `[{ componentId, files[] }]`（页面不动组件也照报）。
 * 只用于 UI/验证证据，不参与任何写入决策。
 */
function summarizeComponentImpact(paths) {
  if (!Array.isArray(paths)) return [];
  const byId = new Map();
  for (const value of paths) {
    const classified = classifyPath(value);
    if (!classified.ok || classified.area !== 'component' || !classified.id) continue;
    const entry = byId.get(classified.id) || { componentId: classified.id, files: [] };
    if (!entry.files.includes(classified.relative)) entry.files.push(classified.relative);
    byId.set(classified.id, entry);
  }
  return Array.from(byId.values())
    .map((entry) => ({ componentId: entry.componentId, files: entry.files.slice().sort() }))
    .sort((left, right) => (left.componentId < right.componentId ? -1 : left.componentId > right.componentId ? 1 : 0));
}

/**
 * 页面影响摘要：`pages/<page>/...` → `[{ pageId, files[] }]`（t7-F2：页面侧也要能量化）。
 * 只用于 UI/验证证据，不参与任何写入决策。
 */
function summarizePageImpact(paths) {
  if (!Array.isArray(paths)) return [];
  const byId = new Map();
  for (const value of paths) {
    const classified = classifyPath(value);
    if (!classified.ok || classified.area !== 'page' || !classified.id) continue;
    const entry = byId.get(classified.id) || { pageId: classified.id, files: [] };
    if (!entry.files.includes(classified.relative)) entry.files.push(classified.relative);
    byId.set(classified.id, entry);
  }
  return Array.from(byId.values())
    .map((entry) => ({ pageId: entry.pageId, files: entry.files.slice().sort() }))
    .sort((left, right) => (left.pageId < right.pageId ? -1 : left.pageId > right.pageId ? 1 : 0));
}

/** 页面区 id：`pages/<page>`（与 components/<id> 同一命名习惯，直接可做前缀匹配）。 */
function pageAreaOf(targetPage) {
  const page = typeof targetPage === 'string' && PAGE_ID_PATTERN.test(targetPage)
    ? targetPage
    : DEFAULT_TARGET_PAGE;
  return PAGE_PREFIX + page;
}

/**
 * 本轮“必须改到的区域”（t7-F2 修法）：
 *
 * 判定依据：
 * 1. **组件侧**：命中 `CARD_COMPONENT_PATTERN`（点名商品卡/卡片）或 `CARD_VISUAL_CUE_PATTERN`
 *    （商品图更大 / 圆角 / 价格 / 留白 …）→ 必须动 `components/product-card/**`；
 * 2. **页面侧**（本次新增，与组件侧并列）：命中 `PAGE_VISUAL_PATTERN`（页面/菜单页/参考图/间距/
 *    标题/背景/排版/列数…）或 `CARD_VISUAL_CUE_PATTERN`（卡片视觉细节必然要配合页面外壳）→
 *    必须动 `pages/<页>/**` 至少一处。
 *
 * 为什么页面侧必须与组件侧并列：真实链出现过「组件 +99/−97、pages/menu/** 零命中」却被平台判为
 * 已完成的情况；缺了页面侧核对，“页面+组件都要变”就无法被平台量化（只靠提示词喊话不算）。
 *
 * 只做**事后核对**（data.missingAreas / data.areaChecks），不在运行时改模型行为——模型看的是系统提示词。
 */
function requiredAreasOf(input) {
  const source = input && typeof input === 'object' ? input : {};
  const utterance = typeof source.utterance === 'string' ? source.utterance : '';
  const profile = source.profile === 'chat' ? 'chat' : 'direct-edit';
  if (profile !== 'direct-edit') return [];
  const pageRequired = PAGE_VISUAL_PATTERN.test(utterance) || CARD_VISUAL_CUE_PATTERN.test(utterance);
  const componentRequired = CARD_COMPONENT_PATTERN.test(utterance) || CARD_VISUAL_CUE_PATTERN.test(utterance);
  const areas = [];
  // 顺序固定：页面侧在前、组件侧在后（UI/验证器可稳定比对）。
  if (pageRequired) areas.push(pageAreaOf(source.targetPage));
  if (componentRequired) areas.push(PRODUCT_CARD_COMPONENT);
  return areas;
}

/**
 * 区域命中核对（t7-F2）：把 requiredAreas 逐项落到真实 changedFiles 上。
 * 返回 `[{ area, kind: 'page'|'component', id, required: true, hit, files[] }]`（顺序与 requiredAreas 一致）。
 */
function evaluateAreaHits(input) {
  const source = input && typeof input === 'object' ? input : {};
  const required = Array.isArray(source.areas) ? source.areas : [];
  const paths = (Array.isArray(source.changedFiles) ? source.changedFiles : [])
    .map((path) => normalizeRelativePath(path))
    .filter((path) => typeof path === 'string' && path.length > 0);
  return required.map((area) => {
    const files = paths.filter((path) => path.startsWith(area + '/'));
    const kind = area.startsWith(PAGE_PREFIX) ? 'page' : (area.startsWith(COMPONENT_PREFIX) ? 'component' : 'other');
    const id = area.split('/').length > 1 ? area.split('/')[1] : null;
    return { area, kind, id, required: true, hit: files.length > 0, files: files.slice().sort() };
  });
}

/** 必须改到但没有改到的区域。 */
function missingAreasOf(requiredAreas, changedPaths) {
  const required = Array.isArray(requiredAreas) ? requiredAreas : [];
  const paths = Array.isArray(changedPaths) ? changedPaths : [];
  return required.filter((area) => !paths.some((path) => normalizeRelativePath(path) === null
    ? false
    : normalizeRelativePath(path).startsWith(area + '/')));
}

/* --------------------------- 模型可见提示词 --------------------------- */

const EDIT_TARGET_LINES = Object.freeze([
  '【编辑目标：当前版本真实源码，绝不从空白重建】',
  '1. 动手前必须先 list_files / read_file 读**当前版本真实源码**：目标页 pages/<页>/index.wxml|wxss|js 与组件 ' + PRODUCT_CARD_COMPONENT + '/index.wxml|wxss；没读过就写等于重造页面。',
  '2. write_files 必须给完整文件内容，并且是在刚读到的原文上做最小必要修改；禁止凭想象整页重写、禁止把页面清空后重建、禁止删除你看不懂的既有结构。',
  '3. 视觉类请求（商品图更大 / 价格更突出 / 圆角更柔和 / 卡片更透气）必须**页面外壳与组件内部同时动手，两者并列、缺一不可**：(a) 页面侧 pages/<页>/index.wxml 或 index.wxss 至少一处**可见变化**（间距 / 标题 / 背景 / 排版等）；(b) 组件侧 ' + PRODUCT_CARD_COMPONENT + ' 内部至少一处可见变化（index.wxml 或 index.wxss）。只改组件内部 = 页面没命中（平台会判 pages/<页> 缺失），只改页面外壳 = 组件内部没命中，两种都算没做完。',
  '4. 不得删除业务门禁：分类导航（<category-nav> / bind:select="onSelectCategory"）、加购（bind:add="onProductAdd" / catch:tap="onAdd"）、购物车（<cart-bar> / bind:checkout="onCheckout"）。只调视觉，不动业务链路与事件绑定。',
]);

const CAPABILITY_LAYER_LINES = Object.freeze([
  '【能力分层：L1 业务能力缺失 → 拒绝/降级；L2 组件缺失 → 可用原生 WXML 或新组件】',
  '- L1（业务链路/数据能力，例如拼团、优惠券、支付、桌台库存、会员价）：基线里没有的能力**不要假装实现**，也不要写占位假逻辑或假数据；如实说明缺什么、需要谁补，本轮按 rejected/degraded 收尾。',
  '- L2（纯展示能力，例如缺少某个现成 UI 组件）：允许直接用原生 WXML/WXSS 写出来，或在 ' + COMPONENT_PREFIX + '<新id>/index.* 下新建组件（usingComponents 路径必须是 /' + COMPONENT_PREFIX + '<id>/index）；不得为展示效果引入外部 URL、CDN 脚本或新依赖。',
]);

const REPAIR_TURN_LINES = Object.freeze([
  '【平台修复回合（最多一次）】修复回合的用户消息由平台根据四项冻结检查的当前证据生成：只有平台给出的有界 issues 摘要和你本轮的补充，没有任何历史对话、没有 root、没有命令。',
  '你只修 issues 里列出的问题，不要顺手改无关文件；改完按顺序重跑 source.check → composer.dry-run → mini.check → output.consistency 再 submit。平台不会给你第二次修复回合。',
]);

/** 把策略段拼到基础提示词后面（基础提示词保持原样，顺序契约仍在前）。 */
function buildSystemPrompt(baseLines) {
  const base = Array.isArray(baseLines) ? baseLines.filter((line) => typeof line === 'string' && line) : [];
  return base.concat(EDIT_TARGET_LINES, CAPABILITY_LAYER_LINES, REPAIR_TURN_LINES).join('\n');
}

/** `describe().editor`：与提示词同一份事实（UI/验证器可读）。 */
function describeEditorPolicy(targetPage) {
  const page = typeof targetPage === 'string' && PAGE_ID_PATTERN.test(targetPage) ? targetPage : DEFAULT_TARGET_PAGE;
  return {
    readTargetFiles: readTargetFiles(targetPage),
    targetPage: page,
    pageArea: pageAreaOf(targetPage),
    componentArea: PRODUCT_CARD_COMPONENT,
    productCardComponent: PRODUCT_CARD_COMPONENT,
    productCardVisualPattern: CARD_VISUAL_PATTERN.source,
    // t7-F2：页面侧与组件侧并列核对（只加不减：旧字段名/含义保持不变）。
    pageVisualPattern: PAGE_VISUAL_PATTERN.source,
    cardVisualCuePattern: CARD_VISUAL_CUE_PATTERN.source,
    requiresComponentChangeForCardVisual: true,
    requiresPageChangeForCardVisual: true,
    missingAreaSemantics: 'pages/<页> = 页面侧未命中；components/product-card = 组件侧未命中；两者并列回报',
    businessGates: BUSINESS_GATES.map((gate) => ({
      id: gate.id,
      label: gate.label,
      files: gate.scopes.map((scope) => scope.path),
      markers: gate.scopes.flatMap((scope) => scope.markers),
    })),
    capabilityLayers: {
      l1Missing: 'rejected/degraded',
      l2Missing: ['native-wxml', 'new-component'],
    },
    repairTurn: { maxTurns: 1, source: 'platform-issues-summary' },
  };
}

module.exports = {
  DEFAULT_TARGET_PAGE,
  PRODUCT_CARD_COMPONENT,
  COMPONENT_PREFIX,
  PAGE_PREFIX,
  MAX_TRACKED_PATHS,
  MAX_PATH_CHARS,
  CARD_VISUAL_PATTERN,
  CARD_COMPONENT_PATTERN,
  PAGE_VISUAL_PATTERN,
  CARD_VISUAL_CUE_PATTERN,
  BUSINESS_GATES,
  EDIT_TARGET_LINES,
  CAPABILITY_LAYER_LINES,
  REPAIR_TURN_LINES,
  readTargetFiles,
  missingGateMarkers,
  normalizeRelativePath,
  classifyPath,
  summarizeComponentImpact,
  summarizePageImpact,
  pageAreaOf,
  requiredAreasOf,
  missingAreasOf,
  evaluateAreaHits,
  buildSystemPrompt,
  describeEditorPolicy,
};
