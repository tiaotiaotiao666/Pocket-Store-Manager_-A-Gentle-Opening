/**
 * `code-turn` 的系统提示词、权威事实注入与 user 消息构造（T6：看图复刻模式）。
 *
 * 纪律（与 frontend-reconstruct.v1 的 prompt.ts 一致，且更严格）：
 * - 提示词只写任务与边界，不含任何密钥、绝对路径、候选源码或图片 base64；
 * - 所有硬数字都从 `code-edit-contract.generated.ts` 插值，避免提示词与契约漂移；
 * - 「我们有什么」**只能**来自既有权威加载器：
 *   `loadFrontendFacts()`（全局能力事实）、`loadFrontendPageFacts()`（页面级事实）、
 *   `FRONTEND_CAPABILITIES_SNAPSHOT.pageBlueprints`（页面区块骨架，与 capabilities.ts 读
 *   `requiredActions` 同一份打包快照）。本文件**不写第二份组件/数据/动作清单**——
 *   两份清单必然漂移，这类漂移就是上一次线上 429 事故的同类来源；
 * - 事实缺失/为空/结构非法一律 fail-closed（502，`CODE_TURN_RESPONSE_INVALID`），
 *   绝不用空清单糊弄模型继续跑；
 * - 模型只能输出一个 code-edit.v1 补丁提案 JSON，不得输出解释性长文。
 */

import type { ChatContentPart, TurnIssueInput } from '../runtime';
import { normalizeTurnIssues } from '../runtime';
import type { FrontendFacts } from './types';
import { loadFrontendFacts } from './capabilities';
import { FRONTEND_CAPABILITIES_SNAPSHOT } from './capabilities.snapshot';
import { loadFrontendPageFacts } from './page-facts';
import type { FrontendPageFactsMap } from './page-facts';
import {
  FRONTEND_CODE_EDIT_FORBIDDEN_ABSOLUTE_PATHS,
  FRONTEND_CODE_EDIT_FORBIDDEN_PATH_PREFIXES,
  FRONTEND_CODE_EDIT_LIMITS as L,
  FRONTEND_CODE_EDIT_OPERATIONS,
  FRONTEND_CODE_EDIT_WRITE_SCOPE_ROOTS,
} from './code-edit-contract.generated';
import { CODE_TURN_REQUEST_LIMITS, CODE_TURN_RUN_BUDGET, codeTurnError } from './code-edit-schema';
import type { CodeTurnIssue, ParsedCodeTurnRequest } from './code-edit-schema';
import { CODE_TURN_TOOL_NAMES, describeCodeTurnTools } from './code-turn.tools';

const OPERATIONS = FRONTEND_CODE_EDIT_OPERATIONS.join(' / ');
const WRITE_SCOPE_TEXT = FRONTEND_CODE_EDIT_WRITE_SCOPE_ROOTS.map((root) => root + '**').join(' 与 ');
const FORBIDDEN_CONTRACT_FILES = FRONTEND_CODE_EDIT_FORBIDDEN_ABSOLUTE_PATHS.join(' / ');
const FORBIDDEN_PREFIXES = FRONTEND_CODE_EDIT_FORBIDDEN_PATH_PREFIXES.join('、');
/** 工具名清单文本（唯一来自 code-turn.tools 的白名单，提示词里不手抄第二份）。 */
const CODE_TURN_TOOL_NAMES_TEXT = CODE_TURN_TOOL_NAMES.join(' / ');

/** 提示词里每类清单的行数上限（防止单类清单把 20k 预算吃光）。 */
const SECTION_LIST_LIMIT = 24;
const COMPONENT_LIST_LIMIT = 32;
const DATA_PATH_LIMIT = 64;
const ACTION_LIST_LIMIT = 48;
const ASSET_LIST_LIMIT = 32;
/** 可作为「项目内静态资源」的图片扩展名（只能引用已有文件，禁止新增素材）。 */
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|webp|gif|svg)$/i;

/**
 * 每类 issue 的「期望」对照（只用于**把回灌写清楚**，不做裁决）。
 *
 * 背景（429 事故根因）：宿主只回灌 `{path, code}` 时，模型看到的是一行
 * `[CODE_EDIT_FORBIDDEN_CONTENT] src/pages/home/index.wxss`——没有一句话说明错在哪，
 * 于是它只能猜着改，猜错再被拒，连打 5 轮同一处。这里给每类码补一句「期望什么」，
 * 由 runtime 的 turn-issue 归一器折进中文 message（**不新写第二套 message 拼装**）。
 */
const ISSUE_EXPECTATIONS: Readonly<Record<string, string>> = Object.freeze({
  CODE_EDIT_SCHEMA_INVALID: '只输出一个 JSON 对象，顶层键仅 operations（可选 summary / expectedChecks）',
  CODE_EDIT_OPERATION_UNKNOWN: 'op 只能是 ' + OPERATIONS,
  CODE_EDIT_OPERATION_FIELDS_INVALID: 'write 只有 content、patch 只有 unifiedDiff、delete 两者都不能有',
  CODE_EDIT_PATH_ABSOLUTE: '路径必须是候选工程内的相对 POSIX 路径',
  CODE_EDIT_PATH_TRAVERSAL: '路径里不能出现 `.` 或 `..` 段',
  CODE_EDIT_PATH_BACKSLASH: '路径分隔符只能是 `/`，不能有反斜杠',
  CODE_EDIT_PATH_OUT_OF_SCOPE: '只能改 ' + WRITE_SCOPE_TEXT + ' 下的文件',
  CODE_EDIT_PATH_FORBIDDEN: '不能改 ' + FORBIDDEN_CONTRACT_FILES + '，也不能碰 ' + FORBIDDEN_PREFIXES,
  CODE_EDIT_EXTENSION_UNSUPPORTED: '扩展名只能是 .wxml / .wxss / .js / .json / .wxs',
  CODE_EDIT_TOO_MANY_OPERATIONS: '单轮最多 ' + L.maxOperationsPerTurn + ' 个操作，大改动拆到下一轮',
  CODE_EDIT_CONTENT_TOO_LARGE: '单文件正文 ≤ ' + L.maxContentBytesPerFile + ' 字节',
  CODE_EDIT_TURN_BUDGET_EXCEEDED: '单轮全部正文合计 ≤ ' + L.maxTotalContentBytesPerTurn + ' 字节',
  CODE_EDIT_DIFF_TOO_LARGE: '单个 unifiedDiff ≤ ' + L.maxUnifiedDiffLinesPerFile + ' 行',
  CODE_EDIT_DIFF_MALFORMED: '首行必须是 hunk 头 `@@ -a,b +c,d @@`，正文行以 +、-、空格开头，不写 ---/+++ 文件头',
  CODE_EDIT_FORBIDDEN_CONTENT: '正文里不出现外链 URL、base64 dataURL、eval/new Function、第三方库 require、支付/登录/用户信息 API',
  CODE_EDIT_SUMMARY_TOO_LONG: 'summary ≤ ' + L.maxSummaryChars + ' 字符，且不贴源码',
  CODE_EDIT_ENCODING_INVALID: '正文必须是合法 UTF-8 文本，不含控制字符',
});

/**
 * 把宿主回灌的一条 issue 投影成 turn-issue 归一器的入参。
 *
 * `message` 可能为 null（事故现场就是这样），归一器会补成「错在哪 + 期望/实际」的中文句子，
 * 保证模型读到的每一条都非空、且不含绝对路径/盘符（归一器统一脱敏）。
 */
function toTurnIssueInput(issue: CodeTurnIssue): TurnIssueInput {
  return {
    code: issue.code,
    path: issue.path,
    message: issue.message,
    expected: ISSUE_EXPECTATIONS[issue.code] ?? null,
  };
}

// ---------------------------------------------------------------------------
// 权威事实
// ---------------------------------------------------------------------------

export interface CodeTurnFactsComponent {
  id: string;
  props: readonly string[];
  events: readonly string[];
  /**
   * 每个 prop 的**真实类型**（来自 `componentLibrary[id].properties`，例如 `String`/`Number`/`Boolean`）。
   *
   * 为什么必须带类型：只给属性名，模型会把布尔当字符串写（`submitting="{{false}}"` 之外
   * 还写成 `submitting="{{isSubmitting}}"` 或 `submitting="false"`），一编译就报错；
   * 类型是契约的一部分，且已经在打包快照里，没有任何理由丢掉。
   */
  properties: readonly CodeTurnFactsProperty[];
  /** 哪些目标页的 usingComponents 里真的能用它。 */
  pages: readonly string[];
  /**
   * 可直接抄进 wxml 的用法片段。
   *
   * 优先取快照 `componentLibrary[id].usage`（t28 起是**一行真实 WXML 字符串**）；
   * 兼容旧形态 `usage.wxmlExample`（对象）；都没有时按真实 props 机械生成占位绑定
   * `{{…}}`——只暴露真实属性名，不发明任何数据绑定。
   */
  usage: string;
}

export interface CodeTurnFactsProperty {
  name: string;
  /** 快照里声明的类型名（String/Number/Boolean/Object/Array/…）；缺失时为空串。 */
  type: string;
}

export interface CodeTurnFactsPageSection {
  order: number;
  role: string;
  /** component / slot / action 三者之一的具体 id（role 决定用哪个）。 */
  ref: string;
  /** 来自 Base 页面骨架的事实性提示（区域名 / 文案 / 绑定）。 */
  hint: string;
  required: boolean;
}

export interface CodeTurnFactsPage {
  pageId: string;
  archetype: string;
  components: readonly string[];
  slots: readonly string[];
  dataPaths: readonly string[];
  sections: readonly CodeTurnFactsPageSection[];
}

/** 注入模型用的「我们有什么」：全部从既有权威加载器投影而来。 */
export interface CodeTurnFacts {
  pageIds: readonly string[];
  components: readonly CodeTurnFactsComponent[];
  dataPaths: readonly string[];
  actions: readonly string[];
  themeTokens: readonly string[];
  sizeKeys: readonly string[];
  pages: readonly CodeTurnFactsPage[];
}

/** 只用于测试替换（生产路径不注入）；所有 loader 缺省即既有权威加载器。 */
export interface CodeTurnFactLoaders {
  loadFacts?: () => FrontendFacts;
  loadPageFacts?: () => FrontendPageFactsMap;
  readBlueprints?: () => unknown;
}

function factsFail(reason: string): never {
  // 502 + 契约稳定码：服务端无法组装出可信的一轮输入，本轮绝不产出补丁。
  // 这里刻意不新增端点码（端点码必须全部来自契约 turnErrorCodes）。
  throw codeTurnError('responseInvalid', { reason });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return null;
    out.push(item);
  }
  return out;
}

/** 读取页面区块骨架（与 capabilities.ts 读 requiredActions 同一份打包快照）。 */
function readBlueprintSections(
  raw: unknown,
  pageId: string,
): CodeTurnFactsPageSection[] {
  if (!isPlainObject(raw)) factsFail('blueprints_unavailable');
  const sections = raw.sections;
  if (!Array.isArray(sections) || sections.length === 0) factsFail('blueprints_empty');
  const out: CodeTurnFactsPageSection[] = [];
  for (const entry of sections) {
    if (!isPlainObject(entry)) factsFail('blueprints_invalid');
    const role = typeof entry.role === 'string' ? entry.role : '';
    const ref = typeof entry.component === 'string'
      ? entry.component
      : typeof entry.slot === 'string'
        ? entry.slot
        : typeof entry.action === 'string'
          ? entry.action
          : '';
    if (role.length === 0 || ref.length === 0) factsFail('blueprints_invalid');
    out.push({
      order: Number.isInteger(entry.order) ? Number(entry.order) : out.length + 1,
      role,
      ref,
      hint: typeof entry.hint === 'string' ? entry.hint : ref,
      required: entry.required === true,
    });
  }
  return out;
}

/** WXML 属性名用 kebab-case：totalCents → total-cents（纯机械转换，不改语义）。 */
function toKebabCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/**
 * 一行可抄的用法片段。
 *
 * 读取顺序（**只读已有快照，绝不写回组件条目**）：
 * 1. `componentLibrary[id].usage` 是字符串 → 直接用（t28 生成的真实 WXML 示例）；
 * 2. `componentLibrary[id].usage.wxmlExample` / `components[id].usage.wxmlExample`
 *    → 兼容旧的对象形态；
 * 3. 都没有 → 按快照里的真实 props 机械生成占位绑定 `{{…}}`。
 *
 * 注意：`components[id]` 只允许 `{props, events}`（契约 `FrontendFacts` 严格校验多余键），
 * 所以这里**不会**把 usage 写进 `components` 条目，只从 `componentLibrary` 读。
 */
function readUsageExample(id: string, props: readonly string[]): string {
  const snapshot = FRONTEND_CAPABILITIES_SNAPSHOT as unknown as {
    components?: Record<string, { usage?: { wxmlExample?: unknown } }>;
    componentLibrary?: Record<string, { usage?: unknown }>;
  };
  const libraryUsage = snapshot.componentLibrary?.[id]?.usage;
  if (typeof libraryUsage === 'string' && libraryUsage.trim().length > 0) return libraryUsage.trim();
  const candidates = [
    (libraryUsage as { wxmlExample?: unknown } | undefined)?.wxmlExample,
    snapshot.components?.[id]?.usage?.wxmlExample,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  const attrs = props.map((prop) => toKebabCase(prop) + '="{{…}}"').join(' ');
  return '<' + id + (attrs.length > 0 ? ' ' + attrs : '') + ' />';
}

/**
 * 读取组件的属性类型表：`componentLibrary[id].properties`（`{ name: 'String' }`）。
 *
 * 顺序以 `props` 为准（与快照里的 props 逐字对应），`properties` 里多出来的键补在后面，
 * 都取不到类型时留空串（不猜类型）。
 */
function readComponentProperties(
  id: string,
  props: readonly string[],
): CodeTurnFactsProperty[] {
  const snapshot = FRONTEND_CAPABILITIES_SNAPSHOT as unknown as {
    componentLibrary?: Record<string, { properties?: unknown }>;
  };
  const raw = snapshot.componentLibrary?.[id]?.properties;
  if (!isPlainObject(raw)) return props.map((name) => ({ name, type: '' }));
  const typed = raw as Record<string, unknown>;
  const names = [...props];
  for (const name of Object.keys(typed)) {
    if (!names.includes(name)) names.push(name);
  }
  return names.map((name) => ({
    name,
    type: typeof typed[name] === 'string' ? (typed[name] as string) : '',
  }));
}

/** 把属性渲染成 `name(Type)`；没有类型时只写名字（绝不编造类型）。 */
function renderProperty(property: CodeTurnFactsProperty): string {
  return property.type.length > 0 ? property.name + '(' + property.type + ')' : property.name;
}

/**
 * 加载「我们有什么」。任何一环缺失/为空/非法都 fail-closed（502），
 * 绝不返回空清单让模型瞎猜。
 */
export function resolveCodeTurnFacts(loaders: CodeTurnFactLoaders = {}): CodeTurnFacts {
  const loadFacts = loaders.loadFacts ?? loadFrontendFacts;
  const loadPageFacts = loaders.loadPageFacts ?? loadFrontendPageFacts;
  const readBlueprints = loaders.readBlueprints
    ?? (() => (FRONTEND_CAPABILITIES_SNAPSHOT as unknown as Record<string, unknown>).pageBlueprints);

  let facts: FrontendFacts;
  try {
    facts = loadFacts();
  } catch {
    factsFail('facts_unavailable');
  }
  let pageFacts: FrontendPageFactsMap;
  try {
    pageFacts = loadPageFacts();
  } catch {
    factsFail('page_facts_unavailable');
  }

  const componentIds = Object.keys(facts.components ?? {});
  if (componentIds.length === 0) factsFail('facts_empty');
  if (facts.dataPaths.length === 0) factsFail('facts_empty');
  if (facts.actions.length === 0) factsFail('facts_empty');

  const pageIds = [...facts.pageIds];
  if (pageIds.length === 0) factsFail('facts_empty');

  const blueprints = readBlueprints();
  if (!isPlainObject(blueprints)) factsFail('blueprints_unavailable');

  const pages: CodeTurnFactsPage[] = [];
  for (const pageId of pageIds) {
    const page = pageFacts[pageId];
    if (page === undefined || !isPlainObject(page)) factsFail('page_facts_missing');
    if (page.components.length === 0 || page.dataPaths.length === 0) factsFail('page_facts_empty');
    const blueprint = blueprints[pageId];
    const archetype = isPlainObject(blueprint) && typeof blueprint.archetype === 'string'
      ? blueprint.archetype
      : 'Base 页面骨架';
    pages.push({
      pageId,
      archetype,
      components: [...page.components],
      slots: [...page.slots],
      dataPaths: [...page.dataPaths],
      sections: readBlueprintSections(blueprint, pageId),
    });
  }

  const components: CodeTurnFactsComponent[] = componentIds.map((id) => {
    const entry = (facts.components as Record<string, { props?: unknown; events?: unknown }>)[id];
    const props = readStringArray(entry?.props) ?? [];
    const events = readStringArray(entry?.events) ?? [];
    const usedBy = pages.filter((page) => page.components.includes(id)).map((page) => page.pageId);
    return {
      id,
      props,
      events,
      properties: readComponentProperties(id, props),
      pages: usedBy,
      usage: readUsageExample(id, props),
    };
  });

  return {
    pageIds,
    components,
    dataPaths: [...facts.dataPaths],
    actions: [...facts.actions],
    themeTokens: [...facts.themeTokens],
    sizeKeys: [...facts.sizeKeys],
    pages,
  };
}

/** 即使调用方直接塞一个空 facts，也不许继续跑（双重 fail-closed）。 */
function assertFactsUsable(facts: CodeTurnFacts): void {
  if (!isPlainObject(facts)) factsFail('facts_empty');
  if (facts.pages.length === 0) factsFail('facts_empty');
  if (facts.components.length === 0) factsFail('facts_empty');
  if (facts.dataPaths.length === 0) factsFail('facts_empty');
  if (facts.actions.length === 0) factsFail('facts_empty');
  for (const page of facts.pages) {
    if (page.sections.length === 0 || page.dataPaths.length === 0) factsFail('facts_empty');
  }
}

// ---------------------------------------------------------------------------
// 系统提示词
// ---------------------------------------------------------------------------

export const CODE_TURN_SYSTEM_PROMPT = [
  '你是微信小程序候选工程的「看图复刻编辑器」。用户给一张参考图，你要把真实前端代码改成**尽可能像参考图**的样子。',
  '你只输出一份有界的 code-edit.v1 补丁提案 JSON；落盘与候选更新由宿主完成，最终效果由用户验收。',
  '',
  '输出格式（严格）：只输出一个 JSON 对象，顶层键只允许 operations，可选 summary 与 expectedChecks：',
  '{"operations":[{"op":"write","path":"pages/home/index.wxml","content":"<view class=\\"hero\\">…</view>"},',
  ' {"op":"patch","path":"pages/home/index.wxss","unifiedDiff":"@@ -1,3 +1,4 @@\\n .hero {\\n-  background: #fff;\\n+  background: linear-gradient(180deg,#d21 0%,#810 100%);\\n }"},',
  ' {"op":"delete","path":"pages/home/unused.json"}],"summary":"hero 改竖向渐变","expectedChecks":["home.heroGradient"]}',
  // 2026-12-07 真实事故：这里原本写 src/pages/...，但候选目录里没有 src/ 这一层
  // （真源的 src 只是仓库目录名，小程序约定是 app.json 与 pages/ 同在工程根）。
  // 模型照旧示例写出 src/pages/home/index.wxml → 沙箱在候选里找不到 → 整轮零写入，
  // 用户只看到「本轮未通过」。路径前缀必须与契约 policies.writeScopeRoots 同源，
  // 且与「当前候选文件清单」里给出的真实相对路径一致 —— 清单才是权威，示例只是格式演示。
  '- path 必须是**当前候选文件清单里出现过的相对路径**（原样照抄，不要自己加 src/ 之类的目录前缀，也不要改成绝对路径）。',
  '- 不要输出 contractVersion / requestId / baseTurn，由服务端填写；不要输出解释、注释、Markdown 代码块或前后缀文字。',
  '- summary 用一句简体中文说明这次改了什么（≤ ' + L.maxSummaryChars + ' 字符），不要贴源码。',
  '- expectedChecks 只登记可观察项 id（形如 home.heroGradient），最多 ' + L.maxExpectedChecks + ' 条，可省略。',
  '',
  '操作语义：',
  '- op 只能是 ' + OPERATIONS + '。',
  '- write：{op,path,content}，content 是**整个文件**的最终正文（不是片段、不是补丁）。',
  '- patch：{op,path,unifiedDiff}，unified diff 首行必须是 hunk 头 `@@ -a,b +c,d @@`，正文行以 `+`、`-`、空格开头；不要写 `---`/`+++` 文件头。',
  '- delete：{op,path}，不得带 content 或 unifiedDiff。',
  '',
  '硬边界（越界即整份提案被服务端拒收，不会部分采用）：',
  '- 最小补丁：一次只改一个区域（一个页面的一小块），不要顺手重构、不要重排无关代码。',
  '- 单轮最多 ' + L.maxOperationsPerTurn + ' 个操作；单文件正文 ≤ ' + L.maxContentBytesPerFile + ' 字节；单轮全部正文合计 ≤ '
    + L.maxTotalContentBytesPerTurn + ' 字节；单个 unifiedDiff ≤ ' + L.maxUnifiedDiffLinesPerFile + ' 行。',
  '- 改动大就拆分多轮：本轮只提交最关键的一两处修改，其余留到下一轮；不要每轮重复提交没变过的整份文件。',
  '- path 必须是候选工程内的相对 POSIX 路径，只允许 `' + WRITE_SCOPE_TEXT + '`，扩展名只允许 .wxml/.wxss/.js/.json/.wxs。',
  '- 禁止绝对路径、盘符、反斜杠、`.`/`..` 路径段；禁止改 ' + FORBIDDEN_CONTRACT_FILES + '；禁止碰 ' + FORBIDDEN_PREFIXES + '。',
  '- AppID 由宿主固定，任何提案都不得包含或修改 AppID；不得写明文密钥、口令、token 或 .env。',
  '',
  '代码红线（命中即整份提案被拒）：',
  '- 不得引入第三方库：不写 require("包名")、不新增依赖；只能 require 候选工程内的相对路径模块。',
  '- 禁止 eval / new Function / Function(；禁止 child_process、exec 等系统命令；不得读取或写入任意文件路径。',
  '- 禁止调用 wx.requestPayment / wx.login / wx.getUserProfile；支付、登录、用户信息一律走宿主既有能力。',
  '- 网络：后端接口已由 base 页面接好，**不得新增或修改任何网络请求**；若宿主给了域名白名单，也只能请求白名单域名。',
  '- 图片：只能用候选工程内已有资源路径，或纯色/渐变占位；禁止外链（http(s)://）与 base64 dataURL。',
  '',
  '看图复刻的做法（按此顺序思考，不要输出思考过程）：',
  '1. 先在参考图里识别区块（页头、主视觉、入口、列表、底部栏…）、每个区块的视觉特征与层级。',
  '2. 再看用户消息里的「我们有什么」：现有区块结构、可用组件、可引用的数据路径与动作、可用图片。',
  '3. 我们有的组件/插槽/数据路径优先复用；目标是让页面像参考图，不是让组件清单保持原样。'
    + '你可以修改 Base 已有组件、也可以新建组件，但**不许留下两套同职责实现**（旧的没人用了就删掉，别并排放着）。',
  '4. 参考图与现有结构不一致时，**允许直接重写目标页面的 WXML/WXSS**（下面给了当前源码，照着改或整页重写都行）。'
    + '判断标准只有一个：改完页面要像参考图，并且还能编译、还能从首页进菜单页。',
  '5. 用 Base 已有组件时不得自造 props（属性名只能是组件清单里的真实 props，WXML 里写 kebab-case）；'
    + '你自己新建的组件由你自己定义 props，但要在页面 json 的 usingComponents 里注册，并在 WXML 里成对使用。',
  '6. 一轮可以做完一个页面的完整视觉（含它自己的新组件）；跨多个页面时按页拆到下一轮。改完立刻输出 JSON；宿主不做实时微信验收。',
  '7. 只输出 JSON；如果信息不足、无法给出安全补丁，就只输出 {"operations":[],"summary":"信息不足"}（服务端按失败处理，不会写入任何文件）。',
  '8. 不要输出任何命令、安装步骤或对源码的长篇解释。',
  '',
  // 2026-12-07 真实事故：用户参考图是宣传页（只有徽章/标题/三张卡片，没有点餐入口），
  // AI 忠实照图复刻后，首页**没有任何进入菜单页的入口** —— 微信真实运行时
  // 「首页选桌 → 开始点餐 → 进入菜单」这条必查交互因此 BLOCKED（17/18 通过）。
  // 这不是验收标准过时：那条交互问的是「用户能不能从首页走到菜单页」，
  // 是业务主链路；首页变成死页面就是真问题，不能靠「没入口就不查」放过去。
  // 这里给 AI 的是**业务不变量**，不是形式要求：入口长什么样由它自己决定。
  '业务不变量（照图复刻不得破坏，否则页面好看但不可用）：',
  '- 首页必须保留**至少一个能进入菜单页（pages/menu/index）的可用入口**。形式由你决定：按钮、卡片、',
  '  底部栏、图标都可以，文案也由你写；不要求叫「开始点餐」，也不要求用任何特定 class 或 data-action。',
  '- 参考图里没有这种入口时（宣传页/落地页常见），你要在照图复刻的同时**自己补一个**：',
  '  例如把某张卡片做成入口、或在主视觉下方加一个入口条，而不是让首页变成无法进入菜单的死页面。',
  '- 用户要求「删除没有的功能」时，删的是参考图上不存在、且不影响这条主链路的元素；',
  '  **不要把「进入菜单页」这条主链路一起删掉**。',
  '- 其它页面同理：不要让任何页面失去它原有的核心跳转能力（菜单页要能进结算、订单页要能看详情）。',
  '',
  '工具自查（只读工具，不落盘、不编译、不消耗验证轮次）：',
  '- 你可以调用：' + describeCodeTurnTools() + '。',
  '- 用途：核对「我们有什么」里没写全的部分——某组件的属性类型/插槽/真实用法示例、某 service 的真实签名与对应 httpPath、某后端路由到底存不存在、某 store 有哪些字段。',
  '- 规则：同一工具同一参数**不要重复查**（同一调用重复到第 3 次会被判定为原地打转，本轮直接中止）；查完立刻输出 JSON。',
  '- 工具只返回事实，不返回候选文件正文；目标页的当前正文已直接放在下面的「目标页面当前源码」一节。',
  '- 工具结果的信封是 {"ok":true,"result":…}（执行器统一包裹）；这次查询成不成功看 `result.ok`，失败时 `result.error.message` 会说明原因与可选值。',
  '- 本轮预算：最多 ' + CODE_TURN_RUN_BUDGET.maxModelCalls + ' 次模型调用 / '
    + CODE_TURN_RUN_BUDGET.maxToolCalls + ' 次工具调用；预算耗尽按失败处理（整轮作废，见不到任何写入），所以先查最关键的一处。',
].join('\n');

// ---------------------------------------------------------------------------
// user 消息
// ---------------------------------------------------------------------------

function clipChars(value: string, maxChars: number): string {
  const characters = Array.from(value.trim());
  return characters.length <= maxChars ? value.trim() : characters.slice(0, maxChars).join('').trim();
}

function pushList(
  lines: string[],
  items: readonly string[],
  limit: number,
  kind: string,
): void {
  const shown = items.slice(0, limit);
  for (const item of shown) lines.push(item);
  if (items.length > shown.length) {
    lines.push('- …（' + kind + '共 ' + items.length + ' 项，这里只列前 ' + shown.length + ' 项）');
  }
}

function renderPageSections(lines: string[], page: CodeTurnFactsPage): void {
  lines.push('【' + page.pageId + '】' + page.archetype + '（' + page.sections.length + ' 个区块，按 Base 顺序）');
  const sectionLines: string[] = [];
  for (const section of page.sections) {
    const required = section.required ? '｜必留' : '';
    sectionLines.push('- ' + section.order + '. [' + section.role + '] ' + section.ref + '｜' + section.hint + required);
  }
  pushList(lines, sectionLines, SECTION_LIST_LIMIT, '本页区块');
  lines.push('- 本页可用的已注册组件：' + (page.components.join('、') || '（无）'));
  lines.push('- 本页可用插槽：' + (page.slots.join('、') || '（无）'));
  lines.push('- 本页可引用的数据路径：' + page.dataPaths.join('、'));
}

/**
 * user 消息文本部分：看图复刻任务 + 我们有什么（权威事实）+ 硬规则 + issues + 用户要求。
 *
 * 所有清单来自 `facts`（由 `resolveCodeTurnFacts` 从既有权威加载器投影）；
 * 图片资源清单来自宿主随请求提供的候选文件清单（唯一的真实候选库存来源）。
 */
export function buildCodeTurnUserText(
  request: ParsedCodeTurnRequest,
  facts: CodeTurnFacts,
): string {
  assertFactsUsable(facts);

  const lines: string[] = [];
  lines.push('任务：看图复刻。把下面目标页面的真实前端代码改得尽可能像参考图；本轮只改一个区域。');
  lines.push('目标页面：' + request.targetPages.join('、') + '（只能改这些页面，不得新增页面）');
  lines.push('当前轮次：第 ' + request.turn + ' 轮（最多 ' + L.roundsLimit + ' 轮）。');
  if (request.images.length === 0) {
    lines.push('本轮没有参考图：只按下面的 issues 与用户要求做最小修改。');
  } else {
    lines.push('参考图见本条消息附带的图片（图片来源已由宿主校验，不会给你任何路径）。');
  }

  const known = new Set(facts.pageIds);
  const unknownPages = request.targetPages.filter((pageId) => !known.has(pageId));
  if (unknownPages.length > 0) {
    lines.push('注意：以下目标页不在 Base 权威事实中，本轮**不要改**它们：' + unknownPages.join('、'));
  }

  lines.push('');
  lines.push('===== 我们有什么（全部来自服务端权威事实，不是猜测） =====');

  lines.push('');
  lines.push('一、目标页面现有区块结构（role/ref｜用途提示）：');
  for (const pageId of request.targetPages) {
    const page = facts.pages.find((item) => item.pageId === pageId);
    if (page !== undefined) {
      renderPageSections(lines, page);
      continue;
    }
    const fallback = facts.pages.find((item) => item.pageId === facts.pageIds[0]);
    if (fallback !== undefined) renderPageSections(lines, fallback);
  }

  lines.push('');
  lines.push('二、可用组件清单（一行一个，可照抄；属性名、类型与工程真实 props 逐字一致）：');
  const componentLines = facts.components.map((component) => {
    const props = component.props.length > 0
      ? component.properties.map(renderProperty).join('/')
      : '无';
    const events = component.events.length > 0
      ? component.events.join('/') + '（用 bind:' + component.events[0] + ' 绑上面动作清单里的方法）'
      : '无';
    const pages = component.pages.length > 0 ? component.pages.join('/') : '当前页未注册';
    return '- ' + component.id + '：props ' + props + '；events ' + events
      + '；用于 ' + pages + '；用法 ' + component.usage;
  });
  pushList(lines, componentLines, COMPONENT_LIST_LIMIT, '组件');
  lines.push('  ⚠ 不得自造 props：上面才是真实属性与类型（括号里是类型：String/Number/Boolean…）；');
  lines.push('    类型不对同样编译不过。可以新建组件（components/<名字>/index.{js,json,wxml,wxss} 四件套齐全，'
    + '并在目标页 index.json 的 usingComponents 里注册）；但不要留下两套同职责实现——不用的旧组件请删掉。');
  lines.push('    想核对某个组件的完整契约（插槽、用法示例、哪些页能用），调 get_component_contract。');

  lines.push('');
  lines.push('三、可引用的数据路径（只能引用这些，不能自造；页面 data 里已有这些字段）：');
  pushList(lines, facts.dataPaths.map((dataPath) => '- ' + dataPath), DATA_PATH_LIMIT, '数据路径');

  lines.push('');
  lines.push('四、可引用的动作（只能绑定这些事件处理函数名，不能自造）：');
  pushList(lines, facts.actions.map((action) => '- ' + action), ACTION_LIST_LIMIT, '动作');

  lines.push('');
  lines.push('五、项目内可用静态资源（图片只能用下面这些相对路径，或纯色/渐变占位）：');
  const assetPaths = request.candidateFiles
    .map((file) => file.path)
    .filter((path) => IMAGE_EXTENSION_PATTERN.test(path));
  if (assetPaths.length === 0) {
    lines.push('- （本次没有收到任何可用图片路径 → 一律用纯色/渐变占位，禁止外链与 base64）');
  } else {
    pushList(lines, assetPaths.slice(0, ASSET_LIST_LIMIT).map((path) => '- ' + path), ASSET_LIST_LIMIT, '图片');
  }

  lines.push('');
  lines.push('六、后端接口：已在 base 页面里接好（数据由页面 data 传入），**禁止新增或修改任何网络请求**；');
  lines.push('    你只负责视图与本地交互，需要真实经营数据时引用上面列出的 dataPath。');
  lines.push('    主题变量（可直接用于 wxss 变量）：' + facts.themeTokens.join('、'));

  lines.push('');
  lines.push('七、你还可以自己查（只读工具，不落盘）：' + CODE_TURN_TOOL_NAMES_TEXT + '。');
  lines.push('    上面没写全的（组件属性类型/插槽/用法示例、service 签名与 httpPath、后端路由是否存在、store 字段）');
  lines.push('    先用工具核实再动手；同一工具同一参数只查一次，查完立刻出 JSON。');

  lines.push('');
  lines.push('===== 硬规则（逐条遵守，越界整份提案被拒收） =====');
  lines.push('- 只改 ' + WRITE_SCOPE_TEXT + '；不得新增页面，不得改 ' + FORBIDDEN_CONTRACT_FILES + '；');
  lines.push('  不得碰 ' + FORBIDDEN_PREFIXES + '。');
  lines.push('- 不得新增后端请求（wx.request / wx.uploadFile / 云函数）：接口已由 base 接好，改了就是违规。');
  lines.push('- 图片只能用项目内已有资源路径或纯色/渐变占位，禁止外链、禁止 base64 dataURL。');
  lines.push('- 单文件 ≤ ' + L.maxContentBytesPerFile + ' 字节、单轮 ≤ ' + L.maxOperationsPerTurn + ' op、单个 diff ≤ '
    + L.maxUnifiedDiffLinesPerFile + ' 行；超出请拆到下一轮。');
  lines.push('- 目标页面可以整页重写（write 提交完整文件）——但只动本轮目标页与它自己的组件，不要顺手重排无关页面；');
  lines.push('  与目标无关的文件不要每轮重复提交；不要输出解释性长文。');
  lines.push('- 不得自造 props / events：用 Base 已有组件时，属性名只能来自上面组件清单里真实存在的 props（WXML 里写 kebab-case），'
    + '事件只能来自上面动作清单；你自己新建的组件不受此限，但要自己定义并在页面 json 注册。');
  lines.push('- 可以新建组件、可以重写目标页面的 WXML/WXSS/JSON/JS；不得新增页面（app.json 的 pages 不许改）。');
  lines.push('- 不要留下没人引用的孤儿文件：重写后不再使用的旧组件文件请用 delete 删掉（被页面引用还删就会编译失败）。');
  lines.push('- 不得引入第三方库；不得 eval / child_process；不得改 AppID；不得写明文密钥。');

  lines.push('');
  if (request.issues.length === 0) {
    lines.push('上一轮 issues：无（本轮是首次生成）。');
  } else {
    lines.push('上一轮 issues（只修这些，不要扩散）：');
    for (const issue of normalizeTurnIssues(request.issues.map(toTurnIssueInput))) {
      const hint = issue.hint === undefined ? '' : '｜正确写法：' + issue.hint;
      lines.push('- [' + issue.code + '] ' + issue.path + '：' + issue.message + hint);
    }
    lines.push('  每条 issue 都必须被真正修掉：消息里给了「期望/实际」的对照，照着改，不要换个写法再犯同一处。');
  }

  // 尾部（指令 + 输出要求）先固定下来参与预算：宁可裁剪候选清单，也不能把用户要求裁掉。
  const tail: string[] = [
    '',
    '用户补充要求：' + (request.instructions.length > 0 ? request.instructions : '无，只按参考图与 issues 处理。'),
    '',
    '现在只输出本轮补丁提案 JSON：照着参考图把目标页面做到位（允许整页重写与新建组件），不要解释性长文。',
  ];

  // 目标页面正文（2026-12-14 起）：宿主对目标页文件随请求下发 content，这里完整贴出来，
  // 让「按参考图重做页面」变成基于原文的真实修改，而不是盲写。先占预算：
  // 宁可裁掉候选清单，也不能裁掉要改的源码。
  const sourceFiles = request.candidateFiles.filter((file) => typeof file.content === 'string' && file.content.length > 0);
  if (sourceFiles.length > 0) {
    const blocks: string[] = [
      '',
      '目标页面当前源码（要改的就是这些；整页重写用 write 提交完整文件，局部改动用 patch 的 unifiedDiff）：',
    ];
    let left = CODE_TURN_REQUEST_LIMITS.maxTotalFileContentChars;
    for (const file of sourceFiles) {
      if (left <= 0) break;
      const header = '===== ' + file.path + (file.bytes !== null ? '（' + file.bytes + 'B）' : '') + ' =====';
      const text = clipChars(file.content as string, left);
      blocks.push(header, text, '===== 文件结束 =====');
      left -= Array.from(text).length + header.length + 16;
    }
    if (left <= 0) {
      blocks.push('（源码总量已达上限：没贴出的文件请用 patch 局部修改，不要整份猜写）');
    }
    lines.push(...blocks);
  }

  const fixedChars = Array.from(lines.join('\n')).length + Array.from(tail.join('\n')).length;
  let budget = CODE_TURN_REQUEST_LIMITS.maxUserTextChars - fixedChars - 120;

  lines.push('');
  lines.push('当前候选文件清单（其余文件只有路径与有界摘要；上面已贴出正文的目标页文件不必再猜）：');
  if (request.candidateFiles.length === 0) {
    lines.push('- （宿主未提供文件清单，请只在 ' + WRITE_SCOPE_TEXT + ' 下最小新增）');
  } else {
    let trimmed = false;
    let listed = 0;
    for (const file of request.candidateFiles) {
      const meta: string[] = [];
      if (file.bytes !== null) meta.push(file.bytes + 'B');
      if (file.digest !== null) meta.push(file.digest);
      const head = '- ' + file.path + (meta.length === 0 ? '' : '（' + meta.join('，') + '）');
      const extra: string[] = [];
      if (file.summary !== null && file.summary.length > 0) {
        extra.push('  摘要：' + clipChars(file.summary, CODE_TURN_REQUEST_LIMITS.maxFileSummaryChars));
      }
      if (file.excerpt !== null && file.excerpt.length > 0) {
        extra.push('  摘录（有界，可能不完整）：' + clipChars(file.excerpt, CODE_TURN_REQUEST_LIMITS.maxExcerptChars));
      }
      const full = [head, ...extra].join('\n').length + 1;
      if (budget - full >= 0) {
        lines.push(head, ...extra);
        budget -= full;
        listed += 1;
        continue;
      }
      trimmed = true;
      if (budget - (head.length + 1) >= 0) {
        // 预算不够放摘录：只留路径，模型至少知道文件名。
        lines.push(head);
        budget -= head.length + 1;
        listed += 1;
      }
    }
    if (trimmed) {
      lines.push('- …（候选清单已按提示词上限裁剪：只列了 ' + listed + '/' + request.candidateFiles.length
        + ' 个文件，未列出的请用上面的摘要与 issues 判断）');
    }
  }

  lines.push(...tail);
  return clipChars(lines.join('\n'), CODE_TURN_REQUEST_LIMITS.maxUserTextChars);
}

/**
 * user 内容：text + 可选单张 image_url（内联 data URL）。
 *
 * 图片正文只出现在这条消息里，不写日志、不落盘、不进响应。
 */
export function buildCodeTurnUserContent(
  request: ParsedCodeTurnRequest,
  facts: CodeTurnFacts,
): ChatContentPart[] {
  const parts: ChatContentPart[] = [{ type: 'text', text: buildCodeTurnUserText(request, facts) }];
  const image = request.images[0];
  if (image !== undefined) {
    parts.push({
      type: 'image_url',
      imageUrl: { url: `data:${image.mediaType};base64,${image.dataBase64}` },
    });
  }
  return parts;
}
