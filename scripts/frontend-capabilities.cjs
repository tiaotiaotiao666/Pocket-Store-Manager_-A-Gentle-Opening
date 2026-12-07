#!/usr/bin/env node
'use strict';

/**
 * 只读能力快照生成器（frontend-reconstruct.v1 的 FrontendFacts + 页面级事实）。
 *
 * 唯一真源（全部只读）：
 * - `templates/base/ordering-base/1.0.0/manifest.json`：页面、插槽、内置组件、主题 token；
 * - `templates/base/ordering-base/1.0.0/theme.tokens.json`：七类颜色 token；
 * - `templates/catalog/pages/<page>.json`：页面真实使用的组件与控制器方法；
 * - `templates/catalog/components/<component>.json`：组件 props / events 声明；
 * - Base 页面 `index.json` 的 usingComponents、`index.js` 的 data 字段、`index.wxml` 的
 *   事件处理器（`bind:*`）与真实 `{{a.b}}` 数据绑定。
 *
 * 输出（全部同源，`--check` 会一起校验）：
 * - `capabilities.snapshot.json` / `.ts`：全局能力事实（FrontendFacts）；
 * - `page-capabilities.snapshot.json` / `.ts`：页面级事实
 *   `{ [pageId]: { components, slots, dataPaths } }`，与服务端 P1 校验、桌面 P2
 *   `loadPageFacts` 使用同一口径（页面 usingComponents / 插槽 / 本页 WXML 数据路径）。
 *
 * 纪律：
 * - 不读环境变量、不写时间戳、不访问网络；相同输入必须产生逐字节相同的输出；
 * - 不读取模型/客户端提供的任何 id；所有能力都来自仓库真源；
 * - 任何无法解释的组件、事件、数据绑定一律报错退出（fail closed），不静默丢弃；
 * - 文本快照比较按 LF 归一化，避免 Windows core.autocrlf=true 的干净检出误报；
 *   非文本文件按字节比较。
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const BASE_ROOT = path.join(REPO_ROOT, 'templates', 'base', 'ordering-base', '1.0.0');
const BASE_SRC = path.join(BASE_ROOT, 'src');
const CATALOG_ROOT = path.join(REPO_ROOT, 'templates', 'catalog');
const SNAPSHOT_DIR = path.join(REPO_ROOT, 'server', 'src', 'agent', 'frontend-reconstruct');
const SNAPSHOT_JSON = path.join(SNAPSHOT_DIR, 'capabilities.snapshot.json');
const SNAPSHOT_TS = path.join(SNAPSHOT_DIR, 'capabilities.snapshot.ts');
const PAGE_SNAPSHOT_JSON = path.join(SNAPSHOT_DIR, 'page-capabilities.snapshot.json');
const PAGE_SNAPSHOT_TS = path.join(SNAPSHOT_DIR, 'page-capabilities.snapshot.ts');

/** 组件的**唯一真源目录**：Base 里真实存在的组件实现（index.js / index.wxml）。 */
const COMPONENTS_SRC = path.join(BASE_SRC, 'components');
const SERVICES_SRC = path.join(BASE_SRC, 'services');
const DOMAIN_SRC = path.join(BASE_SRC, 'domain');
const STATE_SRC = path.join(BASE_SRC, 'state');
const ASSETS_SRC = path.join(BASE_SRC, 'assets');
const SERVER_SRC = path.join(REPO_ROOT, 'server', 'src');
const SERVER_MAIN = path.join(SERVER_SRC, 'main.ts');

/**
 * 快照的两类顶层键必须在这里登记清楚，`buildSnapshot()` 会校验"快照里出现的键都被登记过"：
 * - `FRONTEND_SNAPSHOT_FACT_KEYS`：P1 的 `FrontendFacts` 本体（服务端 `validateFrontendFacts` 严格校验）；
 * - `FRONTEND_SNAPSHOT_NON_FACTS_KEYS`：快照额外携带的**只读参考**分区（页面级事实 + 组件库 + 对接事实 + 资源），
 *   不是 FrontendFacts 的一部分。
 *
 * 为什么必须是单一常量：任何"把快照减掉非事实键就当成 FrontendFacts"的消费方
 * （`scripts/frontend-contract-cases.cjs`、`desktop/frontend-reconstruct/materialize.cjs`）
 * 一旦漏掉一个新区快照就会 fail closed —— 2026-12-06 那次 DSL 链路 6 个测试变红就是这么来的。
 * 所以消费方一律 require 这个常量，绝不再各写一份剥离表；新增分区只改这一处。
 */
const FRONTEND_SNAPSHOT_FACT_KEYS = Object.freeze([
  'version',
  'pageIds',
  'components',
  'slots',
  'actions',
  'dataPaths',
  'themeTokens',
  'sizeKeys',
]);

const FRONTEND_SNAPSHOT_NON_FACTS_KEYS = Object.freeze([
  'componentLibrary',
  'services',
  'domain',
  'state',
  'backendRoutes',
  'assets',
  'pageFacts',
  'keyActions',
  'requiredActions',
  'pageBlueprints',
]);

/** 认可的图片后缀（决定 assets 分区收哪些文件）。 */
const ASSET_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.svg', '.webp', '.gif']);
/** usedBy 的扫描范围：只扫这些后缀的文本文件（二进制的 assets 自身不扫）。 */
const TEXT_SCAN_EXTENSIONS = Object.freeze(['.js', '.json', '.wxml', '.wxss', '.wxs']);

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);
const ROUTE_PATH_PATTERN = /^\/[A-Za-z0-9/:._-]*$/;
/** JS 标识符：service/domain/state 的导出名允许 UPPER_SNAKE 常量，不只是 camelCase。 */
const JS_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/** 模块名：base 里既有 kebab（cart-store）也有 camel（errorText），两者都要放行。 */
const MODULE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const JSDOC_MAX_CHARS = 160;

/** 契约常量（页面/主题 token/尺寸键/版本/正则）全部来自生成模块，本文件不再复制一份。 */
const contract = require(path.join(REPO_ROOT, 'desktop', 'frontend-reconstruct', 'contract.generated.cjs'));

const TARGET_PAGES = contract.TARGET_PAGES;
const THEME_TOKEN_KEYS = contract.THEME_TOKEN_KEYS;
const SIZE_KEYS = contract.SIZE_KEYS;
const FACTS_VERSION = contract.FACTS_VERSION;
const PAGE_FACTS_VERSION = contract.PAGE_FACTS_VERSION;

const LOWERCASE_ID_PATTERN = contract.LOWERCASE_ID_PATTERN;
const PROP_ID_PATTERN = contract.PROP_ID_PATTERN;
const EVENT_ID_PATTERN = contract.EVENT_ID_PATTERN;
const ACTION_PATTERN = contract.ACTION_PATTERN;
const DATA_PATH_PATTERN = contract.DATA_PATH_PATTERN;

const MAX_FACTS_ENTRIES = contract.LIMITS.maxFactsEntries;

/** WXML 条件/循环属性表达的是页面状态，不作为可绑定数据 token。 */
const STATE_ATTRIBUTE_PATTERN = /\s(?:wx:if|wx:elif|wx:else|wx:for|wx:for-item|wx:for-index|wx:key)\s*=\s*"[^"]*"/g;
const HANDLER_ATTRIBUTE_PATTERN = /\b(?:bind|catch)[:a-zA-Z]*\s*=\s*"([^"]+)"/g;
const MUSTACHE_PATTERN = /\{\{([^{}]*)\}\}/g;
const IDENTIFIER_CHAIN_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*/g;
const LOOP_LOCALS = new Set(['item', 'index', 'true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);

/**
 * 规范化 dataPath 命名空间（P1/P2 单一事实源）：
 * - `store.*` 保持 WXML 原路径（store.name / store.fulfillment.dineIn）；
 * - `cartSummary.*` 归一为 `cart.count|cart.totalCents|cart.items`；
 * - 其他控制器 data 字段归一为 `<pageId>.<key>`（如 home.mode / menu.products）；
 * - 只暴露可展示数据，内部页面状态（loading/error/requestId 等）不进入 DSL。
 */
const INTERNAL_DATA_KEYS = Object.freeze([
  'activeCategoryId',
  'cartVisible',
  'demoMode',
  'detailVisible',
  'error',
  'errorAction',
  'loading',
  'merchantStoreId',
  'quantityMap',
  'requestId',
  'slotProps',
  'storeId',
  'tableOptions',
  'tablesError',
  'tablesLoading',
  'visit',
]);

const CART_SUMMARY_TOKENS = Object.freeze({
  items: 'cart.items',
  totalCents: 'cart.totalCents',
  totalQuantity: 'cart.count',
});

function fail(message) {
  throw new Error('[frontend-capabilities] ' + message);
}

function relative(file) {
  return path.relative(REPO_ROOT, file).replace(/\\/g, '/');
}

function readText(file) {
  if (!fs.existsSync(file)) fail('缺少真源文件：' + relative(file));
  return fs.readFileSync(file, 'utf8');
}

function readJson(file) {
  const text = readText(file);
  try {
    return JSON.parse(text);
  } catch (error) {
    fail('无法解析 ' + relative(file) + '：' + (error instanceof Error ? error.message : String(error)));
  }
}

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

function assertPattern(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    fail(label + ' 非法：' + JSON.stringify(value));
  }
  return value;
}

function readManifest() {
  const manifest = readJson(path.join(BASE_ROOT, 'manifest.json'));
  if (!manifest || !Array.isArray(manifest.pages) || !Array.isArray(manifest.slots)) {
    fail('Base manifest 缺少 pages/slots');
  }
  return manifest;
}

function readThemeTokens(manifest) {
  const themeFile = readJson(path.join(BASE_ROOT, 'theme.tokens.json'));
  if (!themeFile || !Array.isArray(themeFile.tokens)) fail('theme.tokens.json 缺少 tokens');
  const declared = themeFile.tokens.map((token) => {
    if (!token || typeof token.key !== 'string') fail('theme token 缺少 key');
    return token.key;
  });
  for (const key of THEME_TOKEN_KEYS) {
    if (!declared.includes(key)) fail('Base theme 缺少契约 token：' + key);
  }
  const manifestTokens = (manifest.themeTokens || []).map((token) => token.key);
  for (const key of THEME_TOKEN_KEYS) {
    if (!manifestTokens.includes(key)) fail('Base manifest 缺少契约 token：' + key);
  }
  return [...THEME_TOKEN_KEYS];
}

function readPageCatalog(pageId) {
  const entry = readJson(path.join(CATALOG_ROOT, 'pages', pageId + '.json'));
  if (!entry || entry.pageId !== pageId) fail('页面目录条目与 pageId 不一致：' + pageId);
  if (!entry.controller || !Array.isArray(entry.controller.methods) || !Array.isArray(entry.controller.dataKeys)) {
    fail('页面目录缺少 controller.methods/dataKeys：' + pageId);
  }
  if (!Array.isArray(entry.components)) fail('页面目录缺少 components：' + pageId);
  return entry;
}

function readBasePageJson(pageId) {
  const entry = readJson(path.join(BASE_SRC, 'pages', pageId, 'index.json'));
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    fail('Base 页面配置非法：' + pageId);
  }
  return entry;
}

function readBasePageWxml(pageId) {
  return readText(path.join(BASE_SRC, 'pages', pageId, 'index.wxml'));
}

/**
 * 从页面真实 WXML/控制器派生**页面级规范化 dataPath**。
 * 与 P2 renderer 的 token→WXML 映射约定一起构成单一事实源：
 * home.mode -> {{mode}}、menu.categories -> {{categories}}、
 * cart.count -> {{cartSummary.totalQuantity}} 等。
 */
function canonicalPageDataPaths(pageCatalog, wxml) {
  const dataKeys = new Set(pageCatalog.controller.dataKeys);
  const internal = new Set(INTERNAL_DATA_KEYS);
  const paths = [];
  const source = String(wxml)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(STATE_ATTRIBUTE_PATTERN, ' ');

  MUSTACHE_PATTERN.lastIndex = 0;
  let mustache;
  while ((mustache = MUSTACHE_PATTERN.exec(source)) !== null) {
    const expression = mustache[1].replace(/'[^']*'/g, ' ').replace(/"[^"]*"/g, ' ');
    IDENTIFIER_CHAIN_PATTERN.lastIndex = 0;
    let token;
    while ((token = IDENTIFIER_CHAIN_PATTERN.exec(expression)) !== null) {
      const chain = token[0];
      const after = expression.slice(token.index + chain.length).trimStart();
      if (after.startsWith('(')) continue; // 函数调用不是数据绑定
      const segments = chain.split('.');
      const top = segments[0];
      if (LOOP_LOCALS.has(top)) continue;

      if (top === 'store') {
        if (segments.length < 2 || segments.length > 3) {
          fail('页面 ' + pageCatalog.pageId + ' 的 store 绑定深度非法：' + chain);
        }
        paths.push(assertPattern(chain, DATA_PATH_PATTERN, 'data path'));
        continue;
      }
      if (top === 'cartSummary') {
        if (segments.length < 2) continue;
        const mapped = CART_SUMMARY_TOKENS[segments[1]];
        if (mapped === undefined) {
          fail('页面 ' + pageCatalog.pageId + ' 出现未声明的 cartSummary 字段：' + chain);
        }
        paths.push(assertPattern(mapped, DATA_PATH_PATTERN, 'data path'));
        continue;
      }
      if (!dataKeys.has(top) || internal.has(top)) continue;
      if (segments.length === 1 || (segments.length === 2 && segments[1] === 'length')) {
        paths.push(assertPattern(pageCatalog.pageId + '.' + top, DATA_PATH_PATTERN, 'data path'));
      }
    }
  }
  return sortedUnique(paths).slice(0, MAX_FACTS_ENTRIES);
}

function readComponentCatalog(componentId, manifest) {
  assertPattern(componentId, LOWERCASE_ID_PATTERN, 'componentId');
  if (!(manifest.builtinComponents || []).includes(componentId)) {
    fail('页面使用了非 Base 内置组件：' + componentId);
  }
  const entry = readJson(path.join(CATALOG_ROOT, 'components', componentId + '.json'));
  if (!entry || entry.id !== componentId) fail('组件目录条目与 componentId 不一致：' + componentId);
  const iface = entry.interface || {};
  const props = (iface.props || []).map((prop) => {
    if (!prop || typeof prop.name !== 'string') fail('组件 ' + componentId + ' 的 prop 缺少 name');
    return assertPattern(prop.name, PROP_ID_PATTERN, 'component:' + componentId + ' prop');
  });
  const events = (iface.events || []).map((event) => {
    if (!event || typeof event.name !== 'string') fail('组件 ' + componentId + ' 的 event 缺少 name');
    return assertPattern(event.name, EVENT_ID_PATTERN, 'component:' + componentId + ' event');
  });
  return {
    props: sortedUnique(props),
    events: sortedUnique(events),
  };
}

/**
 * ------------------------------------------------------------------
 * 组件库（componentLibrary）：覆盖 Base `src/components/` 下**全部**组件目录
 * ------------------------------------------------------------------
 * 与 `components`（页面口径：home/menu 真实使用的组件）不同，这一节是**库口径**：
 * 模型要知道"我们有哪些可复用组件、怎么调"，少一个就等于让它自己发明组件。
 *
 * 事实来源全部是机械提取，不手抄：
 * - props 名与类型：`index.js` 的 `Component({ properties })`；
 * - events：`index.js` 里的 `triggerEvent('name', …)`（必须是字面量，否则 fail closed）；
 * - slot：`index.wxml` 是否含 `<slot`；
 * - usage：由上面三者拼出的一行 WXML（属性 kebab-case）。
 * `templates/catalog/components/<id>.json` 只做**交叉校验**：两边不一致即报错，
 * 避免出现第二份真源。
 */

/** WXML 属性值占位：Boolean/Number 给字面量，其余按同名数据字段绑定，可直接抄改。 */
const PROPERTY_TYPE_NAMES = new Set(['String', 'Number', 'Boolean', 'Object', 'Array', 'null']);
const TRIGGER_EVENT_CALL_PATTERN = /triggerEvent\s*\(/g;
const TRIGGER_EVENT_LITERAL_PATTERN = /triggerEvent\s*\(\s*(?:'([^']*)'|"([^"]*)")/g;
const SLOT_TAG_PATTERN = /<slot[\s/>]/;

function kebabCase(name) {
  return String(name).replace(/[A-Z]/g, (char) => '-' + char.toLowerCase());
}

/**
 * 从 `openIndex`（指向 `{`）开始做括号配对，跳过字符串字面量与注释。
 * @returns {number} 配对 `}` 的下标
 */
function matchBraceBlock(text, openIndex, label) {
  let depth = 0;
  let quote = '';
  let index = openIndex;
  while (index < text.length) {
    const char = text[index];
    if (quote) {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === quote) quote = '';
      index += 1;
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      const newline = text.indexOf('\n', index);
      index = newline === -1 ? text.length : newline + 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      if (end === -1) fail(label + ' 的块注释未闭合');
      index = end + 2;
      continue;
    }
    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return fail(label + ' 的对象字面量未闭合');
}

/** 按顶层分隔符切分（跳过字符串/括号内的分隔符）。 */
function splitTopLevel(text, separator) {
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === '\\') {
        current += text[index + 1] || '';
        index += 1;
      } else if (char === quote) {
        quote = '';
      }
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    if (char === ')' || char === ']' || char === '}') depth -= 1;
    if (char === separator && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

/** 取 `source` 中第一个 `properties: { … }` 的内部文本。 */
function extractPropertiesBlock(source, componentId) {
  const pattern = /(?:^|[\s{,])(properties)\s*:\s*\{/;
  const match = pattern.exec(source);
  if (!match) fail('组件 ' + componentId + ' 的 index.js 找不到 Component({ properties })');
  const openIndex = match.index + match[0].length - 1;
  const closeIndex = matchBraceBlock(source, openIndex, '组件 ' + componentId + ' 的 properties');
  return source.slice(openIndex + 1, closeIndex);
}

/**
 * 解析 properties 块 → `{ [propName]: 'String'|'Number'|… }`。
 * 结构不符合 `name: { type: X, value: … }` 一律报错，不猜。
 */
function parseProperties(block, componentId) {
  const properties = {};
  const keyPattern = /([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*\{/g;
  let match;
  while ((match = keyPattern.exec(block)) !== null) {
    const name = match[1];
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = matchBraceBlock(block, openIndex, '组件 ' + componentId + ' 的属性 ' + name);
    const body = block.slice(openIndex + 1, closeIndex);
    const typeMatch = /(?:^|[\s,])type\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(body);
    if (!typeMatch) fail('组件 ' + componentId + ' 的属性 ' + name + ' 缺少 type');
    const type = typeMatch[1];
    if (!PROPERTY_TYPE_NAMES.has(type)) {
      fail('组件 ' + componentId + ' 的属性 ' + name + ' 类型不支持：' + type);
    }
    assertPattern(name, PROP_ID_PATTERN, 'component:' + componentId + ' property');
    if (Object.prototype.hasOwnProperty.call(properties, name)) {
      fail('组件 ' + componentId + ' 的属性重复：' + name);
    }
    properties[name] = type;
    keyPattern.lastIndex = closeIndex;
  }
  if (Object.keys(properties).length === 0) {
    fail('组件 ' + componentId + ' 的 properties 为空，无法机械提取');
  }
  return properties;
}

/** 从 index.js 提取 triggerEvent 事件名；非字面量调用直接 fail closed。 */
function extractEvents(source, componentId) {
  TRIGGER_EVENT_CALL_PATTERN.lastIndex = 0;
  const callCount = (source.match(TRIGGER_EVENT_CALL_PATTERN) || []).length;
  const events = [];
  TRIGGER_EVENT_LITERAL_PATTERN.lastIndex = 0;
  let match;
  while ((match = TRIGGER_EVENT_LITERAL_PATTERN.exec(source)) !== null) {
    const name = match[1] !== undefined ? match[1] : match[2];
    events.push(assertPattern(name, EVENT_ID_PATTERN, 'component:' + componentId + ' event'));
  }
  if (callCount !== events.length) {
    fail('组件 ' + componentId + ' 的 triggerEvent 含非字面量事件名，无法机械提取');
  }
  return sortedUnique(events);
}

/** 依据 properties/events/slot 拼一行可直接抄的 WXML 用法示例（属性 kebab-case）。 */
function buildUsageExample(componentId, properties, slot) {
  const attributes = Object.keys(properties).map((name) => {
    const type = properties[name];
    const attribute = kebabCase(name);
    if (type === 'Boolean') return attribute + '="{{false}}"';
    if (type === 'Number') return attribute + '="{{0}}"';
    return attribute + '="{{' + name + '}}"';
  });
  const head = '<' + componentId + (attributes.length > 0 ? ' ' + attributes.join(' ') : '');
  if (slot) return head + '>{{插槽内容}}</' + componentId + '>';
  return head + ' />';
}

/** 读取 Base 里某个组件的实现，机械提取 props/events/slot/用法。 */
function readComponentSource(componentId) {
  assertPattern(componentId, LOWERCASE_ID_PATTERN, 'componentId');
  const dir = path.join(COMPONENTS_SRC, componentId);
  const scriptFile = path.join(dir, 'index.js');
  const templateFile = path.join(dir, 'index.wxml');
  if (!fs.existsSync(scriptFile) || !fs.existsSync(templateFile)) {
    fail('组件 ' + componentId + ' 缺少 index.js / index.wxml');
  }
  const source = readText(scriptFile);
  const template = readText(templateFile);
  const properties = parseProperties(extractPropertiesBlock(source, componentId), componentId);
  const events = extractEvents(source, componentId);
  const slot = SLOT_TAG_PATTERN.test(template);
  return {
    properties,
    props: sortedUnique(Object.keys(properties)),
    events,
    slot,
    usage: buildUsageExample(componentId, properties, slot),
  };
}

/** Base 里真实存在的组件目录（真源）。 */
function listComponentDirectories() {
  if (!fs.existsSync(COMPONENTS_SRC)) fail('Base 缺少 src/components 目录');
  const dirs = fs
    .readdirSync(COMPONENTS_SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  if (dirs.length === 0) fail('Base src/components 下没有任何组件目录');
  return dirs;
}

/** 两个字符串集合的差异描述（供 --check 与交叉校验点名到字段）。 */
function diffLists(expected, actual) {
  const expectedList = Array.isArray(expected) ? expected : [];
  const actualList = Array.isArray(actual) ? actual : [];
  const out = [];
  const missing = expectedList.filter((item) => !actualList.includes(item));
  const extra = actualList.filter((item) => !expectedList.includes(item));
  if (missing.length > 0) out.push('缺少 ' + missing.join('/'));
  if (extra.length > 0) out.push('多出 ' + extra.join('/'));
  return out;
}

/**
 * 组件库 = 全部组件目录。与 manifest.builtinComponents 双向比对：
 * 目录多出 → 忘了登记；manifest 多出 → 目录缺失。两向都点名，不允许静默。
 */
function buildComponentLibrary(manifest, options) {
  const opts = options || {};
  const dirs = listComponentDirectories();
  const declared = sortedUnique((manifest.builtinComponents || []).map((id) => {
    assertPattern(id, LOWERCASE_ID_PATTERN, 'manifest builtinComponent');
    return id;
  }));
  const missingInManifest = dirs.filter((id) => !declared.includes(id));
  const missingInSource = declared.filter((id) => !dirs.includes(id));
  if (missingInManifest.length > 0) {
    fail('组件目录未登记进 Base manifest.builtinComponents：' + missingInManifest.join(','));
  }
  if (missingInSource.length > 0) {
    fail('Base manifest 声明了不存在的组件目录：' + missingInSource.join(','));
  }

  const library = {};
  for (const componentId of dirs) {
    library[componentId] = readComponentSource(componentId);
  }

  if (opts.crossCheck === true) {
    for (const componentId of Object.keys(library)) {
      const catalog = readComponentCatalog(componentId, manifest);
      const entry = library[componentId];
      const propsDiff = diffLists(catalog.props, entry.props);
      if (propsDiff.length > 0) {
        fail('组件 ' + componentId + ' 的 props 与 templates/catalog 不同源：' + propsDiff.join('；'));
      }
      const eventsDiff = diffLists(catalog.events, entry.events);
      if (eventsDiff.length > 0) {
        fail('组件 ' + componentId + ' 的 events 与 templates/catalog 不同源：' + eventsDiff.join('；'));
      }
    }
  }
  return library;
}

/** 组件库形状自检：条目必须自洽（properties 与 props 一致、usage 指向本组件）。 */
function validateComponentLibraryShape(library) {
  if (library === null || typeof library !== 'object') fail('snapshot.componentLibrary 缺失');
  const ids = Object.keys(library).sort();
  if (ids.length === 0 || ids.length > MAX_FACTS_ENTRIES) fail('snapshot.componentLibrary 数量非法');
  for (const componentId of ids) {
    assertPattern(componentId, LOWERCASE_ID_PATTERN, 'componentLibrary key');
    const entry = library[componentId];
    if (!entry || typeof entry !== 'object') fail('组件库条目非法：' + componentId);
    if (typeof entry.slot !== 'boolean') fail('组件库条目缺少 slot 布尔：' + componentId);
    if (typeof entry.usage !== 'string' || entry.usage.indexOf('<' + componentId) !== 0) {
      fail('组件库条目 usage 未指向本组件：' + componentId);
    }
    const propertyNames = Object.keys(entry.properties || {}).sort();
    if (propertyNames.length === 0) fail('组件库条目 properties 为空：' + componentId);
    if (propertyNames.join('|') !== (entry.props || []).join('|')) {
      fail('组件库条目 properties 与 props 不同源：' + componentId);
    }
    for (const prop of entry.props) assertPattern(prop, PROP_ID_PATTERN, 'componentLibrary prop');
    for (const event of entry.events) assertPattern(event, EVENT_ID_PATTERN, 'componentLibrary event');
    if (entry.slot === true && entry.usage.indexOf('</' + componentId + '>') === -1) {
      fail('组件库条目声明了 slot 但用法示例没有子节点：' + componentId);
    }
    if (entry.slot === false && !/\/>$/.test(entry.usage)) {
      fail('组件库条目未声明 slot 但用法示例不是自闭合标签：' + componentId);
    }
  }
}

/**
 * ------------------------------------------------------------------
 * 对接事实（services / domain / state / backendRoutes）
 * ------------------------------------------------------------------
 * 目的：让模型能**查到**"既有 service 函数怎么调、后端有哪些路由"，
 * 从而调用 base 已经接好的 services，而不是自己发明 `wx.request`。
 *
 * 全部机械提取，禁止手写：
 * - services：`src/services/*.js` 的导出名、参数名与顺序、`request({ path, method })`
 *   里包的真实 HTTP method+path（路径拼接里的变量归一成 `{name}`）、可静态推断的返回键；
 * - domain：`src/domain/*.js` 的导出名 + 文件头 JSDoc 的一句话用途（没有就 null，不编）；
 * - state：`src/state/*.js` 的导出名、字段（`default*()` 返回的字面量键）、写操作；
 * - backendRoutes：扫 `server/src/**\/*.controller.ts` 的 `@Controller` 与
 *   `@Get/@Post/@Put/@Delete/@Patch`，前缀取自 `main.ts` 的 `setGlobalPrefix`。
 */

/** 紧贴 `beforeIndex` 之前的 JSDoc 首行；不是紧邻就返回 null（不猜）。 */
function jsDocFirstLine(source, beforeIndex) {
  const slice = source.slice(0, beforeIndex);
  const end = slice.lastIndexOf('*/');
  if (end === -1) return null;
  if (slice.slice(end + 2).trim() !== '') return null;
  const start = slice.lastIndexOf('/**', end);
  if (start === -1) return null;
  for (const raw of slice.slice(start + 3, end).split('\n')) {
    const line = raw.replace(/^\s*\*\s?/, '').trim();
    if (line) return line.slice(0, JSDOC_MAX_CHARS);
  }
  return null;
}

/** 文件开头 JSDoc 的首行（模块级用途）；没有就 null。 */
function leadingJsDocFirstLine(source) {
  const start = /^\uFEFF?\s*\/\*\*/.exec(source);
  if (!start) return null;
  const openIndex = source.indexOf('/**', start.index);
  const end = source.indexOf('*/', openIndex);
  if (openIndex === -1 || end === -1) return null;
  for (const raw of source.slice(openIndex + 3, end).split('\n')) {
    const line = raw.replace(/^\s*\*\s?/, '').trim();
    if (line) return line.slice(0, JSDOC_MAX_CHARS);
  }
  return null;
}

/** CommonJS 导出名（`module.exports = { a, b: c }` / `module.exports.a =` / `exports.a =`）。 */
function readExportNames(source, file) {
  const names = new Set();
  const objectPattern = /module\.exports\s*=\s*\{/g;
  let match;
  while ((match = objectPattern.exec(source)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = matchBraceBlock(source, openIndex, file + ' 的 module.exports');
    for (const part of splitTopLevel(source.slice(openIndex + 1, closeIndex), ',')) {
      const entry = part.trim();
      if (!entry) continue;
      const key = entry.split(':')[0].trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) names.add(key);
    }
  }
  const assigned = /(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g;
  while ((match = assigned.exec(source)) !== null) names.add(match[1]);
  return sortedUnique([...names]);
}

/** 函数参数名与顺序（去默认值/剩余参数，不含类型注解）。 */
function readFunctionParams(source, name, file) {
  const patterns = [
    new RegExp('function\\s+' + name + '\\s*\\('),
    new RegExp('(?:const|let|var)\\s+' + name + '\\s*=\\s*(?:async\\s*)?\\('),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(source);
    if (!match) continue;
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = matchParenBlock(source, openIndex, file + ' 的 ' + name + ' 参数表');
    const params = [];
    for (const part of splitTopLevel(source.slice(openIndex + 1, closeIndex), ',')) {
      let token = part.trim();
      if (!token) continue;
      token = token.split('=')[0].trim().replace(/^\.\.\./, '');
      token = token.split(':')[0].trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(token)) params.push(token);
    }
    return params;
  }
  return null;
}

/** 函数体文本；找不到就返回 null（不猜）。 */
function readFunctionBody(source, name, file) {
  const match = new RegExp('function\\s+' + name + '\\s*\\(').exec(source);
  if (!match) return null;
  const paramsOpen = match.index + match[0].length - 1;
  const paramsClose = matchParenBlock(source, paramsOpen, file + ' 的 ' + name + ' 参数表');
  let index = paramsClose + 1;
  while (index < source.length && source[index] !== '{') index += 1;
  if (index >= source.length) return null;
  const bodyClose = matchBraceBlock(source, index, file + ' 的 ' + name + ' 函数体');
  return source.slice(index + 1, bodyClose);
}

/** 路径表达式 → 归一化模板：字面量原样，变量归一成 `{name}`；推不出就 null。 */
function normalizePathExpression(expression) {
  const parts = splitTopLevel(expression, '+').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  let out = '';
  for (const part of parts) {
    let match;
    if ((match = /^'([^']*)'$/.exec(part)) !== null) {
      out += match[1];
      continue;
    }
    if ((match = /^"([^"]*)"$/.exec(part)) !== null) {
      out += match[1];
      continue;
    }
    if ((match = /^`([^`$]*)`$/.exec(part)) !== null) {
      out += match[1];
      continue;
    }
    if ((match = /^(?:encodeURIComponent|String)\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)$/.exec(part)) !== null) {
      out += '{' + match[1] + '}';
      continue;
    }
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part)) {
      out += '{' + part + '}';
      continue;
    }
    return null;
  }
  return out === '' ? null : out;
}

/** 从函数体里抓 `request({ path, method })` / `rawRequest({...})` 的真实方法与路径。 */
function extractServiceCall(body, label) {
  const callPattern = /\b(?:request|rawRequest)\s*\(\s*\{/;
  const match = callPattern.exec(body);
  if (!match) return { httpMethod: null, httpPath: null };
  const openIndex = match.index + match[0].length - 1;
  const closeIndex = matchBraceBlock(body, openIndex, label + ' 的 request 调用');
  const inner = body.slice(openIndex + 1, closeIndex);
  const methodMatch = /(?:^|[\s,{])method\s*:\s*'([A-Za-z]+)'/.exec(inner);
  const pathMatch = /(?:^|[\s,{])path\s*:\s*([^,\n]+)/.exec(inner);
  const httpMethod = methodMatch ? methodMatch[1].toUpperCase() : null;
  if (httpMethod !== null && !HTTP_METHODS.has(httpMethod)) {
    fail(label + ' 的 HTTP method 非法：' + httpMethod);
  }
  return {
    httpMethod,
    httpPath: pathMatch ? normalizePathExpression(pathMatch[1]) : null,
  };
}

/** `return { a, b }` 的键；不是字面量就 null。 */
function inferReturnKeys(body, label) {
  const match = /\breturn\s*\{/.exec(body);
  if (!match) return null;
  const openIndex = match.index + match[0].length - 1;
  const closeIndex = matchBraceBlock(body, openIndex, label + ' 的 return');
  const keys = [];
  for (const part of splitTopLevel(body.slice(openIndex + 1, closeIndex), ',')) {
    const entry = part.trim();
    if (!entry) continue;
    if (entry.startsWith('...')) return null;
    const key = entry.split(':')[0].trim();
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return null;
    keys.push(key);
  }
  return keys.length > 0 ? sortedUnique(keys) : null;
}

function listJsFiles(dir, label) {
  if (!fs.existsSync(dir)) fail('缺少真源目录：' + label);
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort();
}

/** services 段：每个导出的调用契约（名字/参数顺序/HTTP/返回）。 */
function buildServiceFacts() {
  const facts = [];
  for (const fileName of listJsFiles(SERVICES_SRC, 'src/services')) {
    const file = 'src/services/' + fileName;
    const moduleName = path.basename(fileName, '.js');
    assertPattern(moduleName, MODULE_ID_PATTERN, 'service module');
    const source = readText(path.join(SERVICES_SRC, fileName));
    for (const name of readExportNames(source, file)) {
      assertPattern(name, JS_IDENTIFIER_PATTERN, 'service export:' + moduleName);
      const body = readFunctionBody(source, name, file);
      const label = 'services/' + fileName + ' 的 ' + name;
      const call = body === null ? { httpMethod: null, httpPath: null } : extractServiceCall(body, label);
      facts.push({
        module: moduleName,
        name,
        kind: body === null ? 'value' : 'function',
        params: body === null ? null : readFunctionParams(source, name, file),
        httpMethod: call.httpMethod,
        httpPath: call.httpPath,
        returns: body === null ? null : inferReturnKeys(body, label),
      });
    }
  }
  if (facts.length === 0) fail('services 段为空：base 没有可调用的 service');
  return facts.sort((left, right) => (left.module + '.' + left.name).localeCompare(right.module + '.' + right.name));
}

/** domain 段：文件 → 导出名 + 一句话用途（无 JSDoc 即 null，不编造）。 */
function buildDomainFacts() {
  const facts = [];
  for (const fileName of listJsFiles(DOMAIN_SRC, 'src/domain')) {
    const file = 'src/domain/' + fileName;
    const moduleName = path.basename(fileName, '.js');
    assertPattern(moduleName, MODULE_ID_PATTERN, 'domain module');
    const source = readText(path.join(DOMAIN_SRC, fileName));
    facts.push({
      module: moduleName,
      exports: readExportNames(source, file),
      purpose: leadingJsDocFirstLine(source),
    });
  }
  if (facts.length === 0) fail('domain 段为空');
  return facts.sort((left, right) => left.module.localeCompare(right.module));
}

/** state 段：字段（`default*()` 返回的字面量键）+ 写操作（函数体里真的落存储）。 */
function buildStateFacts() {
  const facts = [];
  for (const fileName of listJsFiles(STATE_SRC, 'src/state')) {
    const file = 'src/state/' + fileName;
    const moduleName = path.basename(fileName, '.js');
    assertPattern(moduleName, MODULE_ID_PATTERN, 'state module');
    const source = readText(path.join(STATE_SRC, fileName));
    const exports = readExportNames(source, file);
    const actions = exports.filter((name) => {
      const body = readFunctionBody(source, name, file);
      return body !== null && /\bsave\s*\(|\bstorage\.set\s*\(|\bstorage\.remove\s*\(/.test(body);
    });
    facts.push({
      module: moduleName,
      fields: inferDefaultFields(source),
      actions: sortedUnique(actions),
      exports,
      purpose: leadingJsDocFirstLine(source),
    });
  }
  if (facts.length === 0) fail('state 段为空');
  return facts.sort((left, right) => left.module.localeCompare(right.module));
}

/** `function defaultXxx() { return { a: … } }` 的键；没有就空数组。 */
function inferDefaultFields(source) {
  const match = /function\s+default[A-Za-z0-9_$]*\s*\(\s*\)\s*\{/.exec(source);
  if (!match) return [];
  const bodyOpen = match.index + match[0].length - 1;
  const bodyClose = matchBraceBlock(source, bodyOpen, 'state default()');
  const body = source.slice(bodyOpen + 1, bodyClose);
  const returned = /\breturn\s*\{/.exec(body);
  if (!returned) return [];
  const objectOpen = returned.index + returned[0].length - 1;
  const objectClose = matchBraceBlock(body, objectOpen, 'state default() 返回值');
  const fields = [];
  for (const part of splitTopLevel(body.slice(objectOpen + 1, objectClose), ',')) {
    const entry = part.trim();
    if (!entry) continue;
    const key = entry.split(':')[0].trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) fields.push(key);
  }
  return sortedUnique(fields);
}

/** `app.setGlobalPrefix('api/v1')` —— 路由前缀也机械读取，不手写。 */
function readGlobalPrefix() {
  if (!fs.existsSync(SERVER_MAIN)) fail('缺少 server/src/main.ts，无法确定路由前缀');
  const source = readText(SERVER_MAIN);
  const match = /setGlobalPrefix\s*\(\s*'([^']*)'/.exec(source);
  if (!match) fail('server/src/main.ts 找不到 setGlobalPrefix，无法确定路由前缀');
  return match[1];
}

function listFilesRecursive(dir, predicate) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...listFilesRecursive(full, predicate));
    } else if (predicate(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function joinRoutePath(prefix, controllerPath, methodPath) {
  const segments = [prefix, controllerPath, methodPath]
    .map((segment) => String(segment || '').replace(/^\/+|\/+$/g, ''))
    .filter((segment) => segment !== '');
  return '/' + segments.join('/');
}

/** 从 `openIndex`（指向 `(`）开始做圆括号配对，跳过字符串与注释。 */
function matchParenBlock(text, openIndex, label) {
  let depth = 0;
  let quote = '';
  let index = openIndex;
  while (index < text.length) {
    const char = text[index];
    if (quote) {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === quote) quote = '';
      index += 1;
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return fail(label + ' 的圆括号未闭合');
}

/**
 * 从路由装饰器之后找出处理方法名：中间可能还夹着 `@UseGuards(...)`、
 * `@UseInterceptors(FileInterceptor('file', { … }))` 这类嵌套装饰器，必须整体跳过。
 */
function readRouteHandlerName(source, index, label) {
  let cursor = index;
  for (;;) {
    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
    if (source[cursor] !== '@') break;
    const decorator = /^@[A-Za-z_.]+/.exec(source.slice(cursor));
    if (!decorator) fail(label + ' 的装饰器无法解析');
    cursor += decorator[0].length;
    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
    if (source[cursor] === '(') cursor = matchParenBlock(source, cursor, label) + 1;
  }
  const handler = /^(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(source.slice(cursor));
  return handler ? handler[1] : null;
}

/** backendRoutes 段：扫 NestJS 控制器装饰器，禁用任何手写路由清单。 */
function buildBackendRoutes() {
  const prefix = readGlobalPrefix();
  const files = listFilesRecursive(SERVER_SRC, (name) => name.endsWith('.controller.ts'));
  if (files.length === 0) fail('server/src 下没有任何 *.controller.ts');
  const routes = [];
  for (const file of files) {
    const source = readText(file);
    const controllerMatch = /@Controller\s*\(\s*(?:'([^']*)'|"([^"]*)"|)\s*\)/.exec(source);
    if (!controllerMatch) continue;
    const controllerPath = controllerMatch[1] !== undefined ? controllerMatch[1] : controllerMatch[2] || '';
    const controller = path.basename(file).replace(/\.controller\.ts$/, '');
    const routePattern = /@(Get|Post|Put|Delete|Patch)\s*\(\s*(?:'([^']*)'|"([^"]*)"|)\s*\)/g;
    let match;
    while ((match = routePattern.exec(source)) !== null) {
      const method = match[1].toUpperCase();
      const methodPath = match[2] !== undefined ? match[2] : match[3] || '';
      const handler = readRouteHandlerName(source, match.index + match[0].length, '控制器 ' + controller + ' 的 @' + match[1].toUpperCase());
      if (handler === null) fail('控制器 ' + controller + ' 的 @' + method + ' 找不到处理方法名');
      const routePath = joinRoutePath(prefix, controllerPath, methodPath);
      if (!ROUTE_PATH_PATTERN.test(routePath)) fail('路由路径非法：' + routePath);
      routes.push({
        method,
        path: routePath,
        controller,
        handler,
        purpose: jsDocFirstLine(source, match.index),
      });
    }
  }
  if (routes.length === 0) fail('backendRoutes 段为空：没有扫到任何路由');
  return routes.sort((left, right) => (left.path + ' ' + left.method).localeCompare(right.path + ' ' + right.method));
}

/**
 * assets 段：Base `src/assets/**` 下**真实存在**的图片清单。
 *
 * 为什么需要：模型不知道 base 里有哪些图，就会自造 `<image src="assets/xxx.png">`。
 *
 * 口径（硬约束，别改）：
 * - 只扫真源 `templates/base/ordering-base/1.0.0/src/assets/**`；
 * - `miniprogram/` 是只读镜像，里面的 `assets/tabbar/*.svg` 与 `components/poster-carousel/*`
 *   属于用户资产、不存在于真源，**绝不进快照**（镜像不是真源，进了就会让"base 有什么"说谎）；
 * - `usedBy` 只做机械子串扫描（扫 `src/**` 的文本文件里是否出现该路径），不猜用途。
 */
function listAssetFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listAssetFiles(full));
    } else if (ASSET_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out.sort();
}

function listBaseTextFiles() {
  const out = [];
  for (const file of listFilesRecursive(BASE_SRC, (name) => TEXT_SCAN_EXTENSIONS.includes(path.extname(name).toLowerCase()))) {
    const relativeToBase = toPosixPath(path.relative(BASE_SRC, file));
    if (relativeToBase.startsWith('assets/')) continue;
    out.push({ file, relativeToBase });
  }
  return out;
}

function toPosixPath(value) {
  return String(value).split(path.sep).join('/');
}

function buildAssetFacts() {
  const files = listAssetFiles(ASSETS_SRC);
  if (files.length === 0) fail('Base src/assets 下没有任何图片，assets 段不能凭空造');
  const textFiles = listBaseTextFiles();
  const facts = [];
  for (const file of files) {
    const assetPath = toPosixPath(path.relative(BASE_SRC, file));
    if (!assetPath.startsWith('assets/')) fail('资源路径必须位于 assets/ 下：' + assetPath);
    const usedBy = [];
    for (const text of textFiles) {
      if (readText(text.file).includes(assetPath)) usedBy.push(text.relativeToBase);
    }
    facts.push({
      path: assetPath,
      kind: path.extname(assetPath).slice(1).toLowerCase(),
      bytes: fs.statSync(file).size,
      usedBy: sortedUnique(usedBy),
    });
  }
  return facts.sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * assets 段自检：条目必须落在真源 assets/ 下、字段类型必须正确；
 * 镜像独有资产（svg / poster-carousel）出现即失败，防止有人把 `miniprogram/` 当真源。
 */
function validateAssetFacts(assets) {
  if (!Array.isArray(assets) || assets.length === 0) fail('snapshot.assets 缺失或为空');
  if (assets.length > MAX_FACTS_ENTRIES * 8) fail('snapshot.assets 超过上限');
  const seen = new Set();
  for (const entry of assets) {
    if (!/^assets\/[A-Za-z0-9._/-]+$/.test(entry.path)) fail('assets.path 非法：' + entry.path);
    if (!ASSET_EXTENSIONS.includes('.' + entry.kind)) fail('assets.kind 非法：' + entry.path);
    if (!Number.isInteger(entry.bytes) || entry.bytes <= 0) fail('assets.bytes 非法：' + entry.path);
    if (!Array.isArray(entry.usedBy)) fail('assets.usedBy 必须是数组：' + entry.path);
    if (seen.has(entry.path)) fail('assets.path 重复：' + entry.path);
    seen.add(entry.path);
    if (entry.path.includes('poster-carousel')) fail('镜像独有资产不得进快照：' + entry.path);
    if (entry.kind === 'svg') fail('镜像独有 svg 不得进快照（真源只有 png）：' + entry.path);
    if (!fs.existsSync(path.join(BASE_SRC, entry.path))) fail('assets.path 在真源里不存在：' + entry.path);
    for (const user of entry.usedBy) {
      if (typeof user !== 'string' || user === '') fail('assets.usedBy 条目非法：' + entry.path);
      if (user.startsWith('assets/')) fail('assets.usedBy 不应指向 assets 自身：' + user);
      if (!fs.existsSync(path.join(BASE_SRC, user))) fail('assets.usedBy 指向的文件不存在：' + user);
    }
  }
}

/**
 * 顶层键登记自检：快照出现的每个键都必须在 FACT_KEYS/NON_FACT_KEYS 里登记过。
 * 这条就是"加分区忘了同步剥离表"的结构性拦截 —— 生成时就 fail closed，
 * 而不是等到 DSL 链路 6 个测试变红才发现。
 */
function validateSnapshotKeyRegistry(snapshot) {
  const declared = new Set([...FRONTEND_SNAPSHOT_FACT_KEYS, ...FRONTEND_SNAPSHOT_NON_FACTS_KEYS]);
  for (const key of Object.keys(snapshot)) {
    if (!declared.has(key)) {
      fail(
        '快照顶层键未登记：' +
          key +
          '（新分区必须同时登记进 FRONTEND_SNAPSHOT_NON_FACTS_KEYS，否则 DSL 链路会因未知键 fail closed）',
      );
    }
  }
  for (const key of FRONTEND_SNAPSHOT_FACT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(snapshot, key)) fail('快照缺少事实键：' + key);
  }
}

function validateIntegrationFacts(snapshot) {
  const groups = [
    ['services', snapshot.services],
    ['domain', snapshot.domain],
    ['state', snapshot.state],
    ['backendRoutes', snapshot.backendRoutes],
    ['assets', snapshot.assets],
  ];
  for (const [key, value] of groups) {
    if (!Array.isArray(value) || value.length === 0) fail('snapshot.' + key + ' 缺失或为空');
    if (value.length > MAX_FACTS_ENTRIES * 8) fail('snapshot.' + key + ' 超过上限');
  }
  for (const fact of snapshot.services) {
    assertPattern(fact.module, MODULE_ID_PATTERN, 'services.module');
    assertPattern(fact.name, JS_IDENTIFIER_PATTERN, 'services.name');
    if (fact.kind !== 'function' && fact.kind !== 'value') fail('services.kind 非法：' + fact.name);
    if (fact.params !== null && !Array.isArray(fact.params)) fail('services.params 必须是数组或 null');
    if (fact.httpMethod !== null && !HTTP_METHODS.has(fact.httpMethod)) fail('services.httpMethod 非法：' + fact.httpMethod);
    if (fact.httpPath !== null && !/^\//.test(fact.httpPath)) fail('services.httpPath 必须以 / 开头：' + fact.httpPath);
  }
  for (const fact of snapshot.domain) {
    assertPattern(fact.module, MODULE_ID_PATTERN, 'domain.module');
    if (!Array.isArray(fact.exports) || fact.exports.length === 0) fail('domain.exports 为空：' + fact.module);
    for (const name of fact.exports) assertPattern(name, JS_IDENTIFIER_PATTERN, 'domain export');
  }
  for (const fact of snapshot.state) {
    assertPattern(fact.module, MODULE_ID_PATTERN, 'state.module');
    if (!Array.isArray(fact.fields) || !Array.isArray(fact.actions) || !Array.isArray(fact.exports)) {
      fail('state 条目字段不全：' + fact.module);
    }
    for (const field of fact.fields) assertPattern(field, PROP_ID_PATTERN, 'state field');
    for (const action of fact.actions) assertPattern(action, JS_IDENTIFIER_PATTERN, 'state action');
    for (const name of fact.exports) assertPattern(name, JS_IDENTIFIER_PATTERN, 'state export');
  }
  for (const route of snapshot.backendRoutes) {
    if (!HTTP_METHODS.has(route.method)) fail('backendRoutes.method 非法：' + route.method);
    if (!ROUTE_PATH_PATTERN.test(route.path)) fail('backendRoutes.path 非法：' + route.path);
    if (typeof route.handler !== 'string' || route.handler === '') fail('backendRoutes.handler 为空：' + route.path);
    if (route.purpose !== null && typeof route.purpose !== 'string') fail('backendRoutes.purpose 必须是字符串或 null');
  }
  validateAssetFacts(snapshot.assets);
}

/**
 * 快照漂移的**字段级**说明：组件增删、props/events 变化、类型/插槽/用法变化、
 * service 导出与 HTTP 变化、domain/state 导出变化、后端路由增删，全部点名到
 * `对象 + 字段`，而不只报"文件不一致"。
 * @param {string} actualText 磁盘上的快照 JSON 文本
 * @param {object} expected buildSnapshot() 的结果
 * @returns {string[]}
 */
function describeSnapshotDrift(actualText, expected) {
  let actual;
  try {
    actual = JSON.parse(normalizeSnapshotText(actualText));
  } catch (error) {
    return ['快照 JSON 无法解析：' + (error && error.message ? error.message : String(error))];
  }
  const drift = [];

  // 1) 组件（页面口径 + 库口径）
  for (const [key, label] of [['components', 'components'], ['componentLibrary', '组件库']]) {
    const expectedGroup = (expected && expected[key]) || {};
    const actualGroup = (actual && actual[key]) || {};
    for (const id of Object.keys(expectedGroup).sort()) {
      if (!actualGroup[id]) {
        drift.push(label + '组件缺失：' + id);
        continue;
      }
      const expectedEntry = expectedGroup[id];
      const actualEntry = actualGroup[id] || {};
      for (const field of ['props', 'events']) {
        if (!Array.isArray(expectedEntry[field])) continue;
        const fieldDiff = diffLists(expectedEntry[field], actualEntry[field]);
        if (fieldDiff.length > 0) drift.push(label + ' ' + id + '.' + field + '：' + fieldDiff.join('；'));
      }
      if (expectedEntry.properties !== undefined) {
        const expectedProps = expectedEntry.properties || {};
        const actualProps = actualEntry.properties || {};
        for (const name of Object.keys(expectedProps)) {
          if (!Object.prototype.hasOwnProperty.call(actualProps, name)) {
            drift.push(label + ' ' + id + '.properties：缺少 ' + name);
          } else if (actualProps[name] !== expectedProps[name]) {
            drift.push(label + ' ' + id + '.properties.' + name + '：类型 ' + actualProps[name] + ' ≠ ' + expectedProps[name]);
          }
        }
        for (const name of Object.keys(actualProps)) {
          if (!Object.prototype.hasOwnProperty.call(expectedProps, name)) {
            drift.push(label + ' ' + id + '.properties：多出 ' + name);
          }
        }
      }
      for (const field of ['slot', 'usage']) {
        if (expectedEntry[field] === undefined) continue;
        if (actualEntry[field] !== expectedEntry[field]) {
          drift.push(label + ' ' + id + '.' + field + '：' + JSON.stringify(actualEntry[field]) + ' ≠ ' + JSON.stringify(expectedEntry[field]));
        }
      }
    }
    for (const id of Object.keys(actualGroup).sort()) {
      if (!expectedGroup[id]) drift.push(label + '组件多余：' + id);
    }
  }

  // 2) 对接事实（services / domain / state / backendRoutes）：按稳定键逐条点名
  const arrayGroups = [
    ['services', (entry) => entry.module + '.' + entry.name, ['params', 'httpMethod', 'httpPath', 'returns']],
    ['domain', (entry) => entry.module, ['exports', 'purpose']],
    ['state', (entry) => entry.module, ['exports', 'fields', 'actions', 'purpose']],
    ['backendRoutes', (entry) => entry.method + ' ' + entry.path, ['controller', 'handler', 'purpose']],
    ['assets', (entry) => entry.path, ['kind', 'bytes', 'usedBy']],
  ];
  for (const [key, keyOf, fields] of arrayGroups) {
    if (!Array.isArray(expected[key])) continue;
    const actualList = Array.isArray(actual[key]) ? actual[key] : [];
    const actualByKey = new Map();
    for (const entry of actualList) actualByKey.set(keyOf(entry), entry);
    const expectedKeys = new Set();
    for (const expectedEntry of expected[key]) {
      const id = keyOf(expectedEntry);
      expectedKeys.add(id);
      const actualEntry = actualByKey.get(id);
      if (!actualEntry) {
        drift.push(key + ' 缺少：' + id);
        continue;
      }
      for (const field of fields) {
        const wanted = expectedEntry[field];
        const got = actualEntry[field];
        if (Array.isArray(wanted)) {
          const fieldDiff = diffLists(wanted, got);
          if (fieldDiff.length > 0) drift.push(key + ' ' + id + '.' + field + '：' + fieldDiff.join('；'));
        } else if (JSON.stringify(wanted) !== JSON.stringify(got)) {
          drift.push(key + ' ' + id + '.' + field + '：' + JSON.stringify(got) + ' ≠ ' + JSON.stringify(wanted));
        }
      }
    }
    for (const entry of actualList) {
      const id = keyOf(entry);
      if (!expectedKeys.has(id)) drift.push(key + ' 多余：' + id);
    }
  }

  // 3) 其余顶层集合
  for (const field of ['slots', 'actions', 'dataPaths']) {
    if (!Array.isArray(expected[field]) || !Array.isArray(actual[field])) continue;
    const fieldDiff = diffLists(expected[field], actual[field]);
    if (fieldDiff.length > 0) drift.push(field + '：' + fieldDiff.join('；'));
  }
  return drift;
}

function collectUsedComponents(pageCatalog) {
  const used = [];
  for (const component of pageCatalog.components) {
    if (!component || typeof component.componentId !== 'string') {
      fail('页面目录 components 条目缺少 componentId：' + pageCatalog.pageId);
    }
    // declared-only 只在 usingComponents 里声明、页面 WXML 未使用，不能当作可生成能力。
    if (component.mode === 'declared-only') continue;
    used.push(component.componentId);
  }
  return used;
}

function collectActions(pageCatalog, wxml) {
  const methods = new Set(pageCatalog.controller.methods);
  const actions = [];
  HANDLER_ATTRIBUTE_PATTERN.lastIndex = 0;
  let match;
  while ((match = HANDLER_ATTRIBUTE_PATTERN.exec(wxml)) !== null) {
    const handler = match[1].trim();
    if (!methods.has(handler)) {
      fail('页面 ' + pageCatalog.pageId + ' 的事件处理器不在控制器 methods 中：' + handler);
    }
    actions.push(assertPattern(pageCatalog.pageId + '.' + handler, ACTION_PATTERN, 'action'));
  }
  return actions;
}

function buildPageBlueprints(pageIds) {
  const themeText = readText(path.join(BASE_SRC, 'theme.generated.wxss'));
  const defaultTheme = {};
  const variablePattern = /(--[a-z0-9-]+)\s*:\s*([^;{}]+);/gi;
  let variable;
  while ((variable = variablePattern.exec(themeText)) !== null) {
    const value = variable[2].trim();
    if (!value || value.length > 120 || /[<>]/.test(value)) fail('Base 默认主题变量非法');
    defaultTheme[variable[1]] = value;
    if (Object.keys(defaultTheme).length > 40) fail('Base 默认主题变量超过蓝图上限');
  }
  if (Object.keys(defaultTheme).length === 0) fail('Base 默认主题为空');

  const blueprints = {};
  for (const pageId of pageIds) {
    const catalog = readPageCatalog(pageId);
    const wxml = readBasePageWxml(pageId);
    const requiredActions = contract.REQUIRED_ACTIONS_BY_PAGE[pageId];
    if (!Array.isArray(requiredActions)) fail('缺少页面核心动作策略：' + pageId);
    const candidates = [];

    for (const component of catalog.components) {
      if (component.mode === 'declared-only') continue;
      candidates.push({
        baseRef: pageId + '.' + component.componentId,
        sourceLine: Number(component.sourceLine) || 0,
        role: 'component',
        component: component.componentId,
        required: false,
        hint: component.componentId,
      });
    }
    for (const slot of catalog.slots || []) {
      candidates.push({
        baseRef: pageId + '.' + slot.slotId,
        sourceLine: Number(slot.sourceLine) || 0,
        role: 'slot',
        slot: slot.slotId,
        required: false,
        hint: slot.slotId + ' 插槽',
      });
    }

    const lines = wxml.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      HANDLER_ATTRIBUTE_PATTERN.lastIndex = 0;
      let match;
      while ((match = HANDLER_ATTRIBUTE_PATTERN.exec(line)) !== null) {
        const handler = match[1].trim();
        const action = pageId + '.' + handler;
        if (!catalog.controller.methods.includes(handler)) fail('蓝图动作不在控制器中：' + action);
        const classMatch = line.match(/\bclass\s*=\s*"([^"]+)"/);
        const className = classMatch ? classMatch[1].trim().split(/\s+/)[0] : handler;
        const text = line
          .replace(/<[^>]*>/g, ' ')
          .replace(/\{\{[^{}]*\}\}/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const conditionMatch = line.match(/\bwx:(?:if|elif)\s*=\s*"([^"]+)"/);
        candidates.push({
          baseRef: pageId + '.' + className + '.' + handler,
          sourceLine: lineIndex + 1,
          role: 'action',
          action,
          required: requiredActions.includes(action),
          hint: (text || className || handler).slice(0, 80),
          ...(conditionMatch ? { condition: conditionMatch[1].slice(0, 120) } : {}),
        });
      }
    }

    candidates.sort((a, b) => a.sourceLine - b.sourceLine || a.baseRef.localeCompare(b.baseRef));
    const used = new Set();
    const sections = [];
    for (const candidate of candidates) {
      if (used.has(candidate.baseRef)) continue;
      used.add(candidate.baseRef);
      const { sourceLine, ...section } = candidate;
      sections.push({ ...section, order: sections.length + 1 });
      if (sections.length >= 40) break;
    }
    if (sections.length === 0) fail('页面蓝图没有真实区块：' + pageId);
    blueprints[pageId] = {
      archetype: 'Base WXML/Catalog 同源页面骨架',
      sections,
      visualRules: [
        'sections 按 Base 真实源码顺序排列，不要求候选照抄旧顺序',
        'defaultTheme 来自 Base theme.generated.wxss 的实际 CSS 变量值',
      ],
      defaultTheme: { ...defaultTheme },
    };
  }
  return blueprints;
}

/** 页面级事实：usingComponents / 插槽 / 本页规范化数据路径（P1/P2 共用的唯一来源）。 */
function buildPageFacts(manifest, pageIds) {
  const pages = {};
  for (const pageId of pageIds) {
    const pageConfig = readBasePageJson(pageId);
    const using = pageConfig.usingComponents && typeof pageConfig.usingComponents === 'object'
      ? pageConfig.usingComponents
      : {};
    const pageCatalog = readPageCatalog(pageId);
    const slots = (manifest.slots || [])
      .filter((slot) => slot && slot.pageId === pageId)
      .map((slot) => {
        if (typeof slot.slotId !== 'string') fail('Base manifest 插槽缺少 slotId');
        return assertPattern(slot.slotId, LOWERCASE_ID_PATTERN, 'slotId');
      })
      .sort();
    const dataPaths = canonicalPageDataPaths(pageCatalog, readBasePageWxml(pageId));
    for (const dataPath of dataPaths) assertPattern(dataPath, DATA_PATH_PATTERN, 'page data path');
    pages[pageId] = {
      components: sortedUnique(Object.keys(using).map((componentId) => assertPattern(componentId, LOWERCASE_ID_PATTERN, 'usingComponent'))),
      slots,
      dataPaths,
    };
  }
  return { version: PAGE_FACTS_VERSION, pages };
}

function buildSnapshot() {
  const manifest = readManifest();
  const pageIds = TARGET_PAGES.filter((pageId) => manifest.pages.some((page) => page.pageId === pageId));
  if (pageIds.length !== TARGET_PAGES.length) fail('Base manifest 缺少契约目标页：' + TARGET_PAGES.join('/'));

  const themeTokens = readThemeTokens(manifest);
  const pageFacts = buildPageFacts(manifest, pageIds);

  const componentIds = [];
  const actions = [];
  const dataPaths = [];
  const slots = [];
  for (const pageId of pageIds) {
    const pageCatalog = readPageCatalog(pageId);
    const wxml = readBasePageWxml(pageId);
    componentIds.push(...collectUsedComponents(pageCatalog));
    actions.push(...collectActions(pageCatalog, wxml));
    dataPaths.push(...pageFacts.pages[pageId].dataPaths);
    slots.push(...pageFacts.pages[pageId].slots);

    const catalogSlots = (pageCatalog.slots || [])
      .map((slot) => {
        if (!slot || typeof slot.slotId !== 'string') fail('页面目录插槽缺少 slotId');
        return slot.slotId;
      })
      .sort();
    if (pageFacts.pages[pageId].slots.join('|') !== catalogSlots.join('|')) {
      fail('页面 ' + pageId + ' 的插槽与 Base manifest 不同源：' + pageFacts.pages[pageId].slots.join(',') + ' ≠ ' + catalogSlots.join(','));
    }
  }

  const components = {};
  for (const componentId of sortedUnique(componentIds)) {
    components[componentId] = readComponentCatalog(componentId, manifest);
  }

  // 组件库（库口径）：Base `src/components` 下**全部**组件目录，而不是只有目标页用到的。
  // props/events 从 index.js 机械提取，并与 templates/catalog 交叉校验（两处不一致立即失败）。
  const componentLibrary = buildComponentLibrary(manifest, { crossCheck: true });
  for (const componentId of Object.keys(components)) {
    if (componentLibrary[componentId] === undefined) {
      fail('页面使用的组件不在组件库中：' + componentId);
    }
  }

  const snapshot = {
    version: FACTS_VERSION,
    pageIds,
    components,
    componentLibrary,
    services: buildServiceFacts(),
    domain: buildDomainFacts(),
    state: buildStateFacts(),
    backendRoutes: buildBackendRoutes(),
    assets: buildAssetFacts(),
    slots: sortedUnique(slots),
    actions: sortedUnique(actions),
    dataPaths: sortedUnique(dataPaths),
    themeTokens,
    sizeKeys: [...SIZE_KEYS],
  };

  validateSnapshotShape(snapshot);
  validatePageSnapshotShape(pageFacts);

  // 单文件规范源：全局事实 + 页面事实 + 每页关键动作，P2 直接消费这一份快照。
  const keyActions = {};
  for (const pageId of pageIds) {
    keyActions[pageId] = snapshot.actions
      .filter((action) => action.split('.')[0] === pageId)
      .sort();
    if (keyActions[pageId].length === 0) fail('页面缺少关键动作：' + pageId);
  }
  const canonical = {
    ...snapshot,
    pageFacts: pageFacts.pages,
    keyActions,
    requiredActions: Object.fromEntries(pageIds.map((pageId) => [
      pageId,
      [...contract.REQUIRED_ACTIONS_BY_PAGE[pageId]],
    ])),
    pageBlueprints: buildPageBlueprints(pageIds),
  };
  validateCanonicalShape(canonical);
  return canonical;
}

/**
 * 单一事实源自检：页面事实与关键动作必须覆盖全部契约目标页，
 * 且 keyActions 必须等于 actions 中该页前缀的动作（不能两套真源）。
 */
function validateCanonicalShape(canonical) {
  if (canonical.pageFacts === null || typeof canonical.pageFacts !== 'object') {
    fail('snapshot.pageFacts 缺失');
  }
  if (canonical.keyActions === null || typeof canonical.keyActions !== 'object') {
    fail('snapshot.keyActions 缺失');
  }
  for (const pageId of TARGET_PAGES) {
    const page = canonical.pageFacts[pageId];
    if (!page) fail('snapshot.pageFacts 缺少页面：' + pageId);
    const expectedActions = canonical.actions.filter((action) => action.split('.')[0] === pageId).sort();
    const declared = canonical.keyActions[pageId];
    if (!Array.isArray(declared) || declared.join('|') !== expectedActions.join('|')) {
      fail('snapshot.keyActions 与 actions 不同源：' + pageId);
    }
    for (const action of declared) {
      assertPattern(action, ACTION_PATTERN, 'key action');
      if (!page.components) fail('pageFacts 缺少 components：' + pageId);
    }
    const required = canonical.requiredActions && canonical.requiredActions[pageId];
    if (!Array.isArray(required) || required.length === 0) fail('snapshot.requiredActions 缺少页面：' + pageId);
    for (const action of required) {
      if (!declared.includes(action)) fail('核心动作不在真实动作集合：' + action);
    }
    const blueprint = canonical.pageBlueprints && canonical.pageBlueprints[pageId];
    if (!blueprint || !Array.isArray(blueprint.sections) || blueprint.sections.length === 0) {
      fail('snapshot.pageBlueprints 缺少页面：' + pageId);
    }
    if (!blueprint.defaultTheme || typeof blueprint.defaultTheme !== 'object') {
      fail('页面蓝图缺默认主题：' + pageId);
    }
  }
}

/** 本地 fail-closed 自检：与 server schema.ts 的硬边界保持一致。 */
function validateSnapshotShape(snapshot) {
  if (snapshot.version !== FACTS_VERSION) fail('snapshot.version 非法');
  if (!Array.isArray(snapshot.pageIds) || snapshot.pageIds.length !== TARGET_PAGES.length) {
    fail('snapshot.pageIds 数量非法');
  }
  const componentIds = Object.keys(snapshot.components);
  if (componentIds.length === 0 || componentIds.length > MAX_FACTS_ENTRIES) fail('snapshot.components 数量非法');
  for (const componentId of componentIds) {
    assertPattern(componentId, LOWERCASE_ID_PATTERN, 'component key');
    const component = snapshot.components[componentId];
    for (const prop of component.props) assertPattern(prop, PROP_ID_PATTERN, 'prop');
    for (const event of component.events) assertPattern(event, EVENT_ID_PATTERN, 'event');
  }
  if (snapshot.slots.length > MAX_FACTS_ENTRIES) fail('snapshot.slots 超过上限');
  for (const slot of snapshot.slots) assertPattern(slot, LOWERCASE_ID_PATTERN, 'slot');
  if (snapshot.actions.length === 0 || snapshot.actions.length > MAX_FACTS_ENTRIES) fail('snapshot.actions 数量非法');
  for (const action of snapshot.actions) assertPattern(action, ACTION_PATTERN, 'action');
  if (snapshot.dataPaths.length === 0 || snapshot.dataPaths.length > MAX_FACTS_ENTRIES) fail('snapshot.dataPaths 数量非法');
  for (const dataPath of snapshot.dataPaths) assertPattern(dataPath, DATA_PATH_PATTERN, 'data path');
  if (snapshot.themeTokens.length !== THEME_TOKEN_KEYS.length) fail('snapshot.themeTokens 数量非法');
  if (snapshot.sizeKeys.length !== SIZE_KEYS.length) fail('snapshot.sizeKeys 数量非法');
  validateComponentLibraryShape(snapshot.componentLibrary);
  validateIntegrationFacts(snapshot);
  validateSnapshotKeyRegistry(snapshot);
}

function validatePageSnapshotShape(pageSnapshot) {
  if (pageSnapshot.version !== PAGE_FACTS_VERSION) fail('page snapshot.version 非法');
  const pageIds = Object.keys(pageSnapshot.pages || {});
  if (pageIds.join('|') !== [...TARGET_PAGES].join('|')) fail('page snapshot 页面集合非法');
  for (const pageId of pageIds) {
    const entry = pageSnapshot.pages[pageId];
    for (const componentId of entry.components) assertPattern(componentId, LOWERCASE_ID_PATTERN, 'page component');
    for (const slot of entry.slots) assertPattern(slot, LOWERCASE_ID_PATTERN, 'page slot');
    for (const dataPath of entry.dataPaths) assertPattern(dataPath, DATA_PATH_PATTERN, 'page data path');
  }
}

function renderJson(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function renderTs(jsonText) {
  return [
    '/**',
    ' * 由 scripts/frontend-capabilities.cjs 从 Base Manifest、Base 页面配置/控制器与 templates/catalog 生成。',
    ' * 请勿手改；更新：node scripts/frontend-capabilities.cjs；校验：node scripts/frontend-capabilities.cjs --check',
    ' */',
    'export const FRONTEND_CAPABILITIES_SNAPSHOT = ' + jsonText.trimEnd() + ' as const;',
    '',
    'export default FRONTEND_CAPABILITIES_SNAPSHOT;',
    '',
  ].join('\n');
}

function renderPageTs(jsonText) {
  return [
    '/**',
    ' * 页面级能力事实由 scripts/frontend-capabilities.cjs 从 Base 页面 usingComponents、',
    ' * 插槽声明与 WXML 数据绑定生成；与桌面 P2 loadPageFacts 同源。请勿手改。',
    ' */',
    'export const FRONTEND_PAGE_CAPABILITIES_SNAPSHOT = ' + jsonText.trimEnd() + ' as const;',
    '',
    'export default FRONTEND_PAGE_CAPABILITIES_SNAPSHOT;',
    '',
  ].join('\n');
}

function snapshotFiles() {
  return { json: SNAPSHOT_JSON, ts: SNAPSHOT_TS };
}

/** 文本快照比较：统一 CRLF/CR → LF，避免 Windows autocrlf 的干净检出误报。 */
function normalizeSnapshotText(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * 比较单个快照文件。
 * - 文本（.json/.ts）：LF 归一化后比较；
 * - 二进制：`{ binary: true }` 时按原始字节比较。
 */
function compareSnapshotFile(file, expected, options) {
  const opts = options || {};
  if (!fs.existsSync(file)) return { ok: false, error: 'missing' };
  const actual = fs.readFileSync(file);
  if (opts.binary === true) {
    const expectedBuffer = Buffer.isBuffer(expected) ? expected : Buffer.from(String(expected), 'utf8');
    return actual.equals(expectedBuffer) ? { ok: true } : { ok: false, error: 'binary-mismatch' };
  }
  const expectedText = Buffer.isBuffer(expected) ? expected.toString('utf8') : String(expected);
  return normalizeSnapshotText(actual.toString('utf8')) === normalizeSnapshotText(expectedText)
    ? { ok: true }
    : { ok: false, error: 'text-mismatch' };
}

/**
 * @param {{files?: {json:string, ts:string}}} [options]
 * @returns {{ok: boolean, errors: string[]}}
 */
function checkSnapshot(options) {
  const opts = options || {};
  const files = opts.files || snapshotFiles();
  const built = buildSnapshot();
  const expected = {
    json: renderJson(built),
    ts: renderTs(renderJson(built)),
  };
  const errors = [];
  for (const key of ['json', 'ts']) {
    const file = files[key];
    const result = compareSnapshotFile(file, expected[key]);
    if (!result.ok) {
      const label = result.error === 'missing' ? '缺少能力快照文件' : '能力快照与真源不一致';
      errors.push(label + '（' + key + '）：' + relative(file));
      if (result.error !== 'missing' && key === 'json') {
        // 字段级点名：组件增删 / props / properties 类型 / service 导出与 HTTP /
        // domain·state 导出 / 后端路由增删，逐项列出，让漂移定位到"哪个对象哪个字段"。
        const actualText = fs.readFileSync(file, 'utf8');
        for (const detail of describeSnapshotDrift(actualText, built)) {
          errors.push('  ↳ ' + detail);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function writeSnapshot() {
  const built = buildSnapshot();
  const jsonText = renderJson(built);
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  fs.writeFileSync(SNAPSHOT_JSON, jsonText, 'utf8');
  fs.writeFileSync(SNAPSHOT_TS, renderTs(jsonText), 'utf8');
  return {
    json: SNAPSHOT_JSON,
    ts: SNAPSHOT_TS,
    snapshot: built,
  };
}

function main(argv) {
  const args = new Set(argv);
  if (args.has('--check')) {
    const result = checkSnapshot();
    if (!result.ok) {
      result.errors.forEach((error) => console.error('  ✗ ' + error));
      console.error('能力快照校验失败：请运行 node scripts/frontend-capabilities.cjs 重新生成。');
      process.exitCode = 1;
      return;
    }
    const built = buildSnapshot();
    console.log(
      '能力快照校验通过：' +
        built.pageIds.length +
        ' 页、' +
        Object.keys(built.components).length +
        ' 页面组件、' +
        Object.keys(built.componentLibrary).length +
        ' 组件库、' +
        built.services.length +
        ' service 导出、' +
        built.domain.length +
        ' domain 模块、' +
        built.state.length +
        ' state 模块、' +
        built.backendRoutes.length +
        ' 后端路由、' +
        built.assets.length +
        ' 资源、' +
        built.actions.length +
        ' 动作、' +
        built.dataPaths.length +
        ' 数据路径、' +
        Object.keys(built.pageFacts).length +
        ' 页级事实、' +
        Object.keys(built.keyActions).length +
        ' 页关键动作',
    );
    return;
  }

  if (args.has('--print')) {
    process.stdout.write(renderJson(buildSnapshot()));
    return;
  }

  const written = writeSnapshot();
  console.log('能力快照已生成：' + relative(written.json) + '、' + relative(written.ts));
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = {
  TARGET_PAGES,
  THEME_TOKEN_KEYS,
  SIZE_KEYS,
  FACTS_VERSION,
  PAGE_FACTS_VERSION,
  COMPONENTS_SRC,
  ASSETS_SRC,
  FRONTEND_SNAPSHOT_FACT_KEYS,
  FRONTEND_SNAPSHOT_NON_FACTS_KEYS,
  buildSnapshot,
  buildPageFacts,
  buildComponentLibrary,
  buildServiceFacts,
  buildDomainFacts,
  buildStateFacts,
  buildBackendRoutes,
  buildAssetFacts,
  validateSnapshotKeyRegistry,
  readComponentSource,
  readExportNames,
  listComponentDirectories,
  describeSnapshotDrift,
  diffLists,
  validateComponentLibraryShape,
  checkSnapshot,
  compareSnapshotFile,
  normalizeSnapshotText,
  renderJson,
  renderTs,
  snapshotFiles,
  writeSnapshot,
};
