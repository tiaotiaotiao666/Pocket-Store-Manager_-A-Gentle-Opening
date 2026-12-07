/**
 * code-turn 的 7 个**只读契约工具**：让模型自己查「我们有什么」。
 *
 * 为什么需要（H3 的核心目标）：
 * - 提示词里的六段事实清单是「答案」，工具是「查证能力」。只有答案没有查证，
 *   模型遇到清单没覆盖的情况（某个 service 的 httpPath、某个 store 有哪些字段、
 *   某条后端路由是否存在）就只能盲改，盲改又被服务端拒收 —— 这正是 429 事故
 *   里「同一处连打 5 轮」的土壤。
 *
 * 硬纪律：
 * - **零 IO、零网络**：只读打包好的 `capabilities.snapshot`（`FRONTEND_CAPABILITIES_SNAPSHOT`，
 *   由 scripts/frontend-capabilities.cjs 从 Base 源机械生成，与 capabilities.ts 同一份）。
 *   本文件不 readFile / 不 fetch / 不 spawn，C16 的静态扫描会盯着这一点；
 * - **只读**：全部 `sideEffect: 'read'`，不产生任何可执行计划，也不返回候选源码；
 * - **非法入参不抛异常**：语义错误（未知组件 id / 未知 service）返回带中文 message 的
 *   结构化错误，走 runtime 的 `turn-issue` 归一器（与 code-turn 的其他失败回灌同一套
 *   投影/脱敏/期望实际口径），绝不新写第二套 message 拼装；
 * - **有界输出**：单次结果 ≤ `CODE_TURN_TOOL_MAX_RESULT_BYTES`，超限裁剪并显式说明已裁剪；
 * - **不接受自由文本入参**：所有参数都是可枚举的 id / 名称 / 过滤串（见各工具 schema，
 *   `additionalProperties: false`），模型无法把自己的话或源码塞进工具参数里带出去。
 */

import {
  ToolRegistry,
  defineTool,
  normalizeTurnIssue,
  type AgentTool,
  type ChatCompletionRequest,
  type ChatCompletionResult,
  type ChatModel,
  type ChatModelCallOptions,
  type JsonObject,
  type JsonValue,
  type TurnIssueInput,
} from '../runtime';
import { FRONTEND_CAPABILITIES_SNAPSHOT } from './capabilities.snapshot';
import { CODE_TURN_TOOL_MAX_RESULT_BYTES } from './code-edit-schema';

// ---------------------------------------------------------------------------
// 快照投影（只在这里做一次类型收窄；不复制任何事实，也不落任何清单）
// ---------------------------------------------------------------------------

interface SnapshotComponent {
  props?: readonly string[];
  events?: readonly string[];
}

interface SnapshotLibraryEntry {
  properties?: Readonly<Record<string, string>>;
  props?: readonly string[];
  events?: readonly string[];
  slot?: boolean;
  /** t28 起：一行可抄的 WXML 用法（字符串）。旧形态是 { wxmlExample: string }。 */
  usage?: string | { wxmlExample?: unknown };
}

interface SnapshotService {
  module: string;
  name: string;
  kind: string;
  /**
   * `null` 是**合法事实**，不是缺字段：快照里 `kind:'value'` 的导出（platform.storage /
   * platform.memoryStorage / session.STORAGE_KEY）根本不是函数，没有参数表。
   * 读它一律走 `readStringArray()`，绝不要直接 `[...]` 展开 —— 那会让工具必现 TypeError。
   */
  params: readonly string[] | null;
  httpMethod: string | null;
  httpPath: string | null;
  returns: string | null;
}

interface SnapshotState {
  module: string;
  fields: readonly string[] | null;
  actions: readonly string[] | null;
  exports: readonly string[] | null;
  purpose: string | null;
}

interface SnapshotRoute {
  method: string;
  path: string;
  controller: string;
  handler: string;
  purpose: string | null;
}

interface SnapshotShape {
  pageIds: readonly string[];
  components: Readonly<Record<string, SnapshotComponent>>;
  componentLibrary: Readonly<Record<string, SnapshotLibraryEntry>>;
  services: readonly SnapshotService[];
  state: readonly SnapshotState[];
  backendRoutes: readonly SnapshotRoute[];
  dataPaths: readonly string[];
  actions: readonly string[];
  slots: readonly string[];
  pageFacts: Readonly<Record<string, { dataPaths?: readonly string[]; components?: readonly string[] }>>;
}

const SNAPSHOT = FRONTEND_CAPABILITIES_SNAPSHOT as unknown as SnapshotShape;

/** 单个工具返回的列表条数上限（先按条数裁，再按字节兜底）。 */
const TOOL_ITEM_LIMIT = 40;

/** 工具名白名单：注册、运行白名单、测试三处共用同一份。 */
export const CODE_TURN_TOOL_NAMES = [
  'list_components',
  'get_component_contract',
  'list_services',
  'get_service_contract',
  'get_backend_routes',
  'get_store_shape',
  'list_data_paths',
] as const;

export type CodeTurnToolName = (typeof CODE_TURN_TOOL_NAMES)[number];

/** 语义错误的稳定码（工具级，不进 HTTP 响应，只回灌给模型）。 */
export const CODE_TURN_TOOL_ERROR_CODES = Object.freeze({
  argumentInvalid: 'CODE_TURN_TOOL_ARGUMENT_INVALID',
  notFound: 'CODE_TURN_TOOL_NOT_FOUND',
});

/**
 * 工具语义错误 → 与 code-turn 其他失败回灌**同一套**结构
 * （`{ok:false, error:{code, message, details:{issues}}}`，message 由 turn-issue 归一器产出）。
 *
 * 这里刻意复用 `normalizeTurnIssue`：中文、非空、脱敏、带「期望/实际」。
 * 新写一套拼装会立刻分叉出第二套口径（今晚刚统一完）。
 */
function toolFailure(
  code: string,
  issue: TurnIssueInput,
): JsonObject {
  const normalized = normalizeTurnIssue({ code, hint: null, severity: 'low', ...issue });
  return {
    ok: false,
    error: {
      code,
      message: normalized.message,
      details: {
        issues: [{ ...normalized }],
        ...(normalized.hint === undefined ? {} : { hint: normalized.hint }),
      },
    },
  };
}

/**
 * 输出有界化：先按 TOOL_ITEM_LIMIT 裁列表，再按字节兜底。
 * 超限时**明确说明已裁剪**（模型得知道自己的视野被截断了，否则会以为「就这些」）。
 */
export function clipCodeTurnToolPayload(payload: JsonObject): JsonValue {
  const serialized = JSON.stringify(payload);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= CODE_TURN_TOOL_MAX_RESULT_BYTES) return payload;

  const build = (keep: number): JsonObject => {
    let text = '';
    let used = 0;
    for (const char of serialized) {
      const charBytes = Buffer.byteLength(char, 'utf8');
      if (used + charBytes > keep) break;
      text += char;
      used += charBytes;
    }
    return {
      ok: true,
      truncated: true,
      note:
        '工具输出 ' + bytes + ' 字节超过上限 ' + CODE_TURN_TOOL_MAX_RESULT_BYTES
        + ' 字节，已裁剪；请用更精确的参数（指定 page / module / method / pathContains）缩小范围。',
      text,
    };
  };

  // 被截下来的原文是 JSON 片段，二次序列化时引号会转义膨胀，所以按实测字节收敛，
  // 保证**返回体自身**也落在上限内（模型不会因为工具输出撑爆上下文）。
  let keep = Math.max(0, CODE_TURN_TOOL_MAX_RESULT_BYTES - 400);
  let result = build(keep);
  while (keep > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > CODE_TURN_TOOL_MAX_RESULT_BYTES) {
    keep = Math.floor(keep * 0.75);
    result = build(keep);
  }
  return result;
}

const clipped = clipCodeTurnToolPayload;

/** 读取组件用法示例：字符串形式优先（t28 真实示例），兼容旧的 { wxmlExample } 对象形式。 */
function readUsage(id: string): string | null {
  const usage = SNAPSHOT.componentLibrary?.[id]?.usage;
  if (typeof usage === 'string' && usage.trim().length > 0) return usage.trim();
  if (usage !== null && typeof usage === 'object' && typeof usage.wxmlExample === 'string') {
    const example = usage.wxmlExample.trim();
    if (example.length > 0) return example;
  }
  return null;
}

function componentIdsForPage(page: string): readonly string[] {
  const fact = SNAPSHOT.pageFacts?.[page];
  if (fact !== undefined && Array.isArray(fact.components)) return fact.components;
  return Object.keys(SNAPSHOT.components ?? {});
}

function pagesUsingComponent(id: string): string[] {
  return (SNAPSHOT.pageIds ?? []).filter((page) => componentIdsForPage(page).includes(id));
}

function sampleOf(values: readonly string[], limit: number = TOOL_ITEM_LIMIT): string {
  const shown = values.slice(0, limit);
  return shown.join('、') + (values.length > shown.length ? ' …（共 ' + values.length + ' 项）' : '');
}

/**
 * 快照数组字段的唯一读法：`null` / 缺字段 / 非数组一律当空数组。
 *
 * 快照是生成物，字段形状随真实代码走：`params: null`（kind:'value' 的导出）曾经让
 * `list_services` 的默认调用直接 `TypeError: service.params is not iterable`，
 * runtime 把它兜成一条没有细节的 `TOOL_EXECUTION_FAILED` —— 模型拿不到任何可纠正的信息，
 * 等于 H3 的「模型能自查」在这条出口上失效。所以这类读取只能有一个安全入口。
 */
function readStringArray(value: readonly string[] | null | undefined): string[] {
  return Array.isArray(value) ? [...value] : [];
}

/**
 * `kind` 的语义说明：`value` 不是函数，`params` 为空是**正确事实**而不是参数丢了。
 * 不写清楚模型会以为工具漏了参数，然后去猜 / 去自造调用。
 */
const SERVICE_KIND_NOTES: Readonly<Record<string, string>> = Object.freeze({
  value: '一次性值（kind=value，不是函数）：不接收参数，直接引用即可；params 为空是正确事实。',
});

/** 把 `kind` 连同它的语义说明一起交给模型（只有需要解释的 kind 才带 note）。 */
function describeServiceKind(kind: string): JsonObject {
  const note = SERVICE_KIND_NOTES[kind];
  return note === undefined ? { kind } : { kind, kindNote: note };
}

function readOptionalString(args: JsonObject, key: string): string | null {
  const value = args[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * 参数校验失败的统一返回：不抛异常，给模型一句能照着改的话。
 */
function readRequiredString(
  args: JsonObject,
  key: string,
  what: string,
  allowed: readonly string[],
): { value: string } | { failure: JsonObject } {
  const value = readOptionalString(args, key);
  if (value === null) {
    return {
      failure: toolFailure(CODE_TURN_TOOL_ERROR_CODES.argumentInvalid, {
        path: '$.' + key,
        message: '缺少必填参数 ' + key + '（' + what + '）。',
        expected: '一个非空字符串，取值来自：' + sampleOf(allowed),
        actual: '该参数缺失或不是字符串',
      }),
    };
  }
  return { value };
}

// ---------------------------------------------------------------------------
// 7 个只读工具
//
// 每个工具都拆成「raw builder + clipped(execute)」两段：
//   build*(args) → **裁剪之前**的原始 payload；
//   execute     → clipped(build*(args))。
// 这样「余量」可以量在裁剪前的肉上（见 `buildRawToolPayload`），
// 而不是量裁剪后那张永远 ≤ 上限的皮 —— 否则「撑爆后退化成纯文本」会被误判为通过。
// ---------------------------------------------------------------------------

const listComponents = defineTool<JsonObject>({
  name: 'list_components',
  title: '列出可用组件',
  description:
    '列出候选工程里可用的页面组件（含真实 props / events / 插槽 / 用在哪些页）。'
    + '可选 page 参数只列该页 usingComponents 里已注册的组件。没有任何副作用。',
  sideEffect: 'read',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      page: { type: 'string', description: '可选：页面 id（如 home / menu），只看该页已注册组件。' },
    },
  },
  execute: (args) => clipped(buildListComponents(args)),
});

function buildListComponents(args: JsonObject): JsonObject {
  const page = readOptionalString(args, 'page');
  if (page !== null && !(SNAPSHOT.pageIds ?? []).includes(page)) {
    return toolFailure(CODE_TURN_TOOL_ERROR_CODES.notFound, {
      path: '$.page',
      message: '页面 id 不存在：' + page + '。',
      expected: '取值来自：' + sampleOf(SNAPSHOT.pageIds ?? []),
      actual: page,
    });
  }
  const ids = page === null ? Object.keys(SNAPSHOT.components ?? {}) : componentIdsForPage(page);
  return {
    ok: true,
    ...(page === null ? {} : { page }),
    count: ids.length,
    components: ids.slice(0, TOOL_ITEM_LIMIT).map((id) => {
      const entry = SNAPSHOT.components?.[id] ?? {};
      const library = SNAPSHOT.componentLibrary?.[id] ?? {};
      return {
        id,
        props: [...(entry.props ?? library.props ?? [])],
        events: [...(entry.events ?? library.events ?? [])],
        slot: library.slot === true,
        usedBy: pagesUsingComponent(id),
      };
    }),
    ...(ids.length > TOOL_ITEM_LIMIT ? { note: '组件共 ' + ids.length + ' 个，这里只列前 ' + TOOL_ITEM_LIMIT + ' 个' } : {}),
  };
}

const getComponentContract = defineTool<JsonObject>({
  name: 'get_component_contract',
  title: '查询单个组件契约',
  description:
    '查询某个组件的完整契约：属性名与类型（String/Number/Boolean/…）、props、events、是否有插槽、'
    + '一行可抄的 WXML 用法示例、以及哪些页面能直接用。写 wxml 前必须先用它核对属性名与类型。',
  sideEffect: 'read',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: {
      id: { type: 'string', description: '组件 id，例如 cart-bar。' },
    },
  },
  execute: (args) => clipped(buildGetComponentContract(args)),
});

function buildGetComponentContract(args: JsonObject): JsonObject {
  const ids = Object.keys(SNAPSHOT.componentLibrary ?? {});
  const read = readRequiredString(args, 'id', '组件 id', ids);
  if ('failure' in read) return read.failure;
  const id = read.value;
  const library = SNAPSHOT.componentLibrary?.[id];
  if (library === undefined) {
    return toolFailure(CODE_TURN_TOOL_ERROR_CODES.notFound, {
      path: '$.id',
      message: '组件 id 不存在：' + id + '。',
      expected: '取值来自：' + sampleOf(ids),
      actual: id,
    });
  }
  const entry = SNAPSHOT.components?.[id] ?? {};
  return {
    ok: true,
    id,
    properties: { ...(library.properties ?? {}) },
    props: [...(library.props ?? entry.props ?? [])],
    events: [...(library.events ?? entry.events ?? [])],
    slot: library.slot === true,
    usage: readUsage(id),
    usedBy: pagesUsingComponent(id),
    note: 'WXML 里属性名写 kebab-case（totalCents → total-cents）；Boolean 写 {{false}}，Number 写 {{0}}；不得自造 props。',
  };
}

/**
 * 模块索引里每个模块给几个示例名。
 *
 * 为什么是 1 而不是 3：8 个模块 × 3 = 24 个名字，会突破「默认输出不得把名字清单铺开」的反向守卫
 * （H8 验收 2：索引里出现的 service 名去重数 ≤ 15）。索引的职责是「告诉模型总共有哪几格、各多少条」，
 * 不是把 68 条换个形状重灌一遍 —— 那仍然是一次性全量灌注，只是换了个外壳。
 * 想要名字清单请下钻 module（该模块全量，见下），或用 query 按名字片段搜。
 * （H8 定稿：这个 1 是按更严口径批准的取值，不是漏改的占位；要改成 3，得同时把测试里的
 *   「索引名字去重数 ≤ 15」反向守卫放宽到 ≤ 24。）
 */
const SERVICE_INDEX_SAMPLE_SIZE = 1;

/** 模块内的 service 条目形状（索引与下钻共用，避免两处字段分叉）。 */
function serviceEntries(items: readonly SnapshotService[]): JsonObject[] {
  return items.slice(0, TOOL_ITEM_LIMIT).map((service) => ({
    name: service.name,
    ...describeServiceKind(service.kind),
    params: readStringArray(service.params),
    httpMethod: service.httpMethod,
    httpPath: service.httpPath,
  }));
}

/** 模块内 kind 分布（例如 {function: 15}），让模型一眼看出这格里有几个是一次性值。 */
function countServiceKinds(items: readonly SnapshotService[]): JsonObject {
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  return counts;
}

const listServices = defineTool<JsonObject>({
  name: 'list_services',
  title: '列出 service 导出（模块索引 + 下钻）',
  description:
    '分页查 service 层导出。**默认（无参）返回模块索引**：每个模块多少条、kind 分布、一个示例名，'
    + '外加 totalCount；给 module 才返回该模块的全部条目（含 kind / 参数名 / 后端方法与路径）。'
    + '可用 query（名字片段）/ kind（function|value）再收窄，可与 module 组合。',
  sideEffect: 'read',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      module: { type: 'string', description: '可选：模块名，例如 order / merchant / session。给了才返回该模块全部条目。' },
      query: { type: 'string', description: '可选：导出名片段，例如 order。' },
      kind: { type: 'string', description: '可选：function 或 value（value 是一次性值，不接收参数）。' },
    },
  },
  execute: (args) => clipped(buildListServices(args)),
});

function buildListServices(args: JsonObject): JsonObject {
  const services = SNAPSHOT.services ?? [];
  const modules = [...new Set(services.map((service) => service.module))];
  const kinds = [...new Set(services.map((service) => service.kind))];
  const module = readOptionalString(args, 'module');
  const query = readOptionalString(args, 'query');
  const kind = readOptionalString(args, 'kind');
  if (module !== null && !modules.includes(module)) {
    return toolFailure(CODE_TURN_TOOL_ERROR_CODES.notFound, {
      path: '$.module',
      message: 'service 模块不存在：' + module + '。',
      expected: '取值来自：' + sampleOf(modules),
      actual: module,
    });
  }
  if (kind !== null && !kinds.includes(kind)) {
    return toolFailure(CODE_TURN_TOOL_ERROR_CODES.notFound, {
      path: '$.kind',
      message: 'service kind 不存在：' + kind + '。',
      expected: '取值来自：' + sampleOf(kinds),
      actual: kind,
    });
  }

  const matches = (service: SnapshotService): boolean => {
    if (module !== null && service.module !== module) return false;
    if (kind !== null && service.kind !== kind) return false;
    if (query !== null && !service.name.toLowerCase().includes(query.toLowerCase())) return false;
    return true;
  };
  const matched = services.filter(matches);
  const applied = {
    ...(module === null ? {} : { module }),
    ...(query === null ? {} : { query }),
    ...(kind === null ? {} : { kind }),
  };

  // ① 下钻：给了 module → 该模块**全部**条目（可再叠加 query / kind 收窄）
  if (module !== null) {
    return {
      ok: true,
      ...applied,
      count: matched.length,
      moduleCount: services.filter((service) => service.module === module).length,
      services: serviceEntries(matched),
      note: 'backend 接口已由 base 接好：只能引用这些已存在的 service，禁止新增或修改网络请求。',
    };
  }

  // ② 默认：模块级索引。**不铺开全量**（H8：68 条全量会把输出顶到 8192B 上限、余量 0 字节）
  const narrowing = query !== null || kind !== null;
  return {
    ok: true,
    ...applied,
    count: matched.length,
    totalCount: services.length,
    moduleCount: modules.length,
    modules: modules
      .map((name) => {
        const inModule = services.filter((service) => service.module === name);
        const hits = inModule.filter(matches);
        return {
          module: name,
          count: inModule.length,
          ...(narrowing ? { matchedCount: hits.length } : {}),
          kinds: countServiceKinds(inModule),
          sample: hits.slice(0, SERVICE_INDEX_SAMPLE_SIZE).map((service) => service.name),
        };
      })
      .filter((entry) => (narrowing ? (entry.matchedCount ?? 0) > 0 : true)),
    note: 'backend 接口已由 base 接好：只能引用这些已存在的 service，禁止新增或修改网络请求。',
    nextStep:
      '这是模块索引（不铺开全量）。用 {"module":"order"} 取该模块全部条目；'
      + '可再叠加 query（名字片段）/ kind（' + kinds.join('|') + '）收窄。',
  };
}

const getServiceContract = defineTool<JsonObject>({
  name: 'get_service_contract',
  title: '查询单个 service 契约',
  description:
    '查询某个 service 导出的完整契约：参数名、kind、对应的后端方法与路径、返回值说明。'
    + 'name 用「模块.导出名」（如 order.createOrder），也可只给导出名。',
  sideEffect: 'read',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: { type: 'string', description: '「模块.导出名」，例如 order.createOrder。' },
    },
  },
  execute: (args) => clipped(buildGetServiceContract(args)),
});

function buildGetServiceContract(args: JsonObject): JsonObject {
  const services = SNAPSHOT.services ?? [];
  const labels = services.map((service) => service.module + '.' + service.name);
  const read = readRequiredString(args, 'name', 'service 名', labels);
  if ('failure' in read) return read.failure;
  const name = read.value;
  const exact = services.filter((service) => `${service.module}.${service.name}` === name);
  const matched = exact.length > 0 ? exact : services.filter((service) => service.name === name);
  if (matched.length === 0) {
    return toolFailure(CODE_TURN_TOOL_ERROR_CODES.notFound, {
      path: '$.name',
      message: 'service 不存在：' + name + '。',
      expected: '取值来自：' + sampleOf(labels),
      actual: name,
    });
  }
  return {
    ok: true,
    count: matched.length,
    services: matched.slice(0, TOOL_ITEM_LIMIT).map((service) => ({
      label: service.module + '.' + service.name,
      ...describeServiceKind(service.kind),
      params: readStringArray(service.params),
      httpMethod: service.httpMethod,
      httpPath: service.httpPath,
      returns: service.returns,
    })),
  };
}

const getBackendRoutes = defineTool<JsonObject>({
  name: 'get_backend_routes',
  title: '列出后端路由',
  description:
    '列出服务端已存在的后端路由（method + path + controller + handler）。'
    + '可用 method / pathContains 过滤。用于确认「这个接口到底存不存在」，不要凭猜。',
  sideEffect: 'read',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      method: { type: 'string', description: '可选：HTTP 方法，例如 POST / GET。' },
      pathContains: { type: 'string', description: '可选：路径片段，例如 /orders。' },
    },
  },
  execute: (args) => clipped(buildGetBackendRoutes(args)),
});

function buildGetBackendRoutes(args: JsonObject): JsonObject {
  const routes = SNAPSHOT.backendRoutes ?? [];
  const method = readOptionalString(args, 'method');
  const pathContains = readOptionalString(args, 'pathContains');
  const filtered = routes.filter((route) => {
    if (method !== null && route.method.toUpperCase() !== method.toUpperCase()) return false;
    if (pathContains !== null && !route.path.includes(pathContains)) return false;
    return true;
  });
  const payload: JsonObject = {
    ok: true,
    count: filtered.length,
    ...(method === null ? {} : { method: method.toUpperCase() }),
    ...(pathContains === null ? {} : { pathContains }),
    routes: filtered.slice(0, TOOL_ITEM_LIMIT).map((route) => ({
      method: route.method,
      path: route.path,
      controller: route.controller,
      handler: route.handler,
    })),
  };
  if (filtered.length === 0) {
    payload.note = '没有匹配的后端路由：说明这个接口不存在，不要新增或修改任何网络请求。';
  }
  return payload;
}

const getStoreShape = defineTool<JsonObject>({
  name: 'get_store_shape',
  title: '查询 store 结构',
  description:
    '查询候选工程 state/store 的结构：字段、可调用的写操作、导出与用途。'
    + '可用 module 只看某个 store（如 visit-store / cart-store）。',
  sideEffect: 'read',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      module: { type: 'string', description: '可选：store 模块名，例如 cart-store。' },
    },
  },
  execute: (args) => clipped(buildGetStoreShape(args)),
});

function buildGetStoreShape(args: JsonObject): JsonObject {
  const stores = SNAPSHOT.state ?? [];
  const modules = stores.map((store) => store.module);
  const module = readOptionalString(args, 'module');
  if (module !== null && !modules.includes(module)) {
    return toolFailure(CODE_TURN_TOOL_ERROR_CODES.notFound, {
      path: '$.module',
      message: 'store 模块不存在：' + module + '。',
      expected: '取值来自：' + sampleOf(modules),
      actual: module,
    });
  }
  const scoped = module === null ? stores : stores.filter((store) => store.module === module);
  return {
    ok: true,
    count: scoped.length,
    stores: scoped.slice(0, TOOL_ITEM_LIMIT).map((store) => ({
      module: store.module,
      fields: readStringArray(store.fields).slice(0, TOOL_ITEM_LIMIT),
      actions: readStringArray(store.actions).slice(0, TOOL_ITEM_LIMIT),
      purpose: store.purpose,
    })),
  };
}

const listDataPaths = defineTool<JsonObject>({
  name: 'list_data_paths',
  title: '列出可引用数据路径',
  description:
    '列出页面 data 里可引用的数据路径（只能引用这些，不能自造）。'
    + '可选 page 参数附带该页专属数据路径。',
  sideEffect: 'read',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      page: { type: 'string', description: '可选：页面 id（如 home / menu）。' },
    },
  },
  execute: (args) => clipped(buildListDataPaths(args)),
});

function buildListDataPaths(args: JsonObject): JsonObject {
  const page = readOptionalString(args, 'page');
  if (page !== null && !(SNAPSHOT.pageIds ?? []).includes(page)) {
    return toolFailure(CODE_TURN_TOOL_ERROR_CODES.notFound, {
      path: '$.page',
      message: '页面 id 不存在：' + page + '。',
      expected: '取值来自：' + sampleOf(SNAPSHOT.pageIds ?? []),
      actual: page,
    });
  }
  const global = SNAPSHOT.dataPaths ?? [];
  const scoped = page === null ? [] : [...(SNAPSHOT.pageFacts?.[page]?.dataPaths ?? [])];
  return {
    ok: true,
    count: global.length + scoped.length,
    dataPaths: global.slice(0, TOOL_ITEM_LIMIT),
    ...(page === null ? {} : { page, pageDataPaths: scoped.slice(0, TOOL_ITEM_LIMIT) }),
    note: '只能引用这里列出的路径；需要新数据时改由页面 data 传入，不要新增网络请求。',
  };
}

/** 全部 7 个工具（注册顺序即模型看到的白名单顺序）。 */
export const CODE_TURN_TOOLS: readonly AgentTool[] = Object.freeze([
  listComponents,
  getComponentContract,
  listServices,
  getServiceContract,
  getBackendRoutes,
  getStoreShape,
  listDataPaths,
]);

/**
 * 7 个工具的「裁剪之前」的原始 payload 构造器。
 *
 * 存在的唯一理由：**余量必须量在裁剪前的肉上**。
 * `execute()` 的返回值都经过 `clipCodeTurnToolPayload`，结构上永远 ≤ 上限，所以
 * 「execute 返回 ≤ 70%×上限」是一条恒真式 —— 真正要防的两种失败模式它都测不出来：
 *   - 撑爆：返回体被换成 `{ok,truncated,note,text}`，字节变小、结构化字段全丢，恒真式照样通过；
 *   - 余量萎缩：还没裁剪、但已经贴着上限（H8 事故：list_services 恰好 8192B，余量 0）。
 * 所以不变式断言量这里：`byteLength(JSON.stringify(buildRawToolPayload(name, args)))`。
 */
const RAW_PAYLOAD_BUILDERS: Readonly<Record<CodeTurnToolName, (args: JsonObject) => JsonObject>> = Object.freeze({
  list_components: buildListComponents,
  get_component_contract: buildGetComponentContract,
  list_services: buildListServices,
  get_service_contract: buildGetServiceContract,
  get_backend_routes: buildGetBackendRoutes,
  get_store_shape: buildGetStoreShape,
  list_data_paths: buildListDataPaths,
});

/**
 * 取某个工具在裁剪**之前**的原始 payload（测试用；生产链路只走 `execute`）。
 *
 * 与 `execute` 共用同一个 builder，所以「量到的」和「真正产出被裁剪的那份」是同一块肉 ——
 * 不会出现「测试量的是一套、线上跑的是另一套」的假绿。
 */
export function buildRawToolPayload(name: CodeTurnToolName, args: JsonObject = {}): JsonObject {
  const builder = RAW_PAYLOAD_BUILDERS[name];
  if (typeof builder !== 'function') throw new Error('未知工具，没有原始 payload 构造器：' + String(name));
  return builder(args);
}

/** 原始 payload 构造器的键集合（测试用它断言「7 个工具一个都不能漏」）。 */
export const CODE_TURN_RAW_PAYLOAD_NAMES: readonly string[] = Object.freeze(Object.keys(RAW_PAYLOAD_BUILDERS));

/**
 * 构建本轮的工具注册表。
 *
 * 每次请求新建一个实例：工具是无状态纯函数，但注册表是可变对象，
 * 新建可以避免跨请求共享（也让「本轮挂了哪些工具」这件事在 trace 里可复现）。
 */
export function createCodeTurnToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerAll(CODE_TURN_TOOLS);
  return registry;
}

/** 本轮允许模型使用的工具白名单（与注册表逐项一致，测试会交叉断言）。 */
export const CODE_TURN_TOOL_ALLOWLIST: readonly string[] = Object.freeze([...CODE_TURN_TOOL_NAMES]);

/**
 * 给模型套一层「JSON 输出」装饰器。
 *
 * runtime 的 `runAgent` 不直接设置 `responseFormat`；code-turn 的端点契约要求模型
 * 只输出一个 JSON 提案，所以在这里统一补上（对模型是唯一的行为差异，wire 不变）。
 */
export function createCodeTurnModel(model: ChatModel): ChatModel {
  return {
    name: model.name,
    complete: (
      request: ChatCompletionRequest,
      options?: ChatModelCallOptions,
    ): Promise<ChatCompletionResult> =>
      model.complete({ ...request, responseFormat: 'json_object' }, options),
  };
}

/** 供提示词与测试共用：把工具清单渲染成一行说明（不复制任何事实）。 */
export function describeCodeTurnTools(): string {
  return CODE_TURN_TOOLS.map((tool) => tool.name + '（' + (tool.title ?? tool.name) + '）').join('、');
}

/*
 * 两条刻意不做的事（复核观察 O2/O3，写在这里免得下一个人误会）：
 *
 * O2：工具**不接受自由文本入参**。7 个参数全是可枚举的 id / 模块名 / 过滤串，
 * 且 schema 都是 `additionalProperties: false` —— 模型没法把自己的话、候选源码或
 * prompt 塞进工具参数里再带出来（runtime 的 trace sink 按类别脱敏，它不认识"这是 prompt"，
 * 所以边界必须在这里收紧，而不是指望脱敏兜底）。
 *
 * O3：`TURN_ISSUE_LIMITS`（message ≤ 240 / 单次 ≤ 8 条）住在 runtime 本地、靠契约对齐
 * 测试守护，code-turn 侧**只消费不复制**。runtime 目录要保持零业务依赖，
 * 让 runtime 直接 import 业务契约会把编译耦合起来，所以这条取舍留在上游，这里不改。
 */
