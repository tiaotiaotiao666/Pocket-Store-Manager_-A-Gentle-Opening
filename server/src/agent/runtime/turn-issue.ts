/**
 * 失败反馈归一器：把内部错误归一成「给模型看」的 issue。
 *
 * 事故背景（H1 文档引子）：DSL 门禁过去只回 `{path, code}`，模型看不到「错在哪、
 * 要怎么改」，于是在同一处连续打转 5 轮，把预算烧光后对外变成 HTTP 429。
 * 本模块是这条链路的修复基座：
 *
 * 1. `message` 是**中文 + 给模型读 + 怎么改**，不是给开发者看的堆栈；
 * 2. 归一化时**主动剔除**绝对路径 / file:// / UNC / 密钥 / base64 / 完整源码片段，
 *    剔除后绝不允许回退成空 message（空 message 等于又回到了事故现场）；
 * 3. 同一 `code + path` 连续重复时，message 必须带「第 N 次」并要求换一种做法
 *    —— 只告诉模型「错了」而不告诉它「你已经在重复」，是止不住循环的。
 *
 * 复用面：H3 的 code-turn（走 `runAgent` 工具循环）直接复用 `normalizeTurnIssues` +
 * `formatTurnIssuesForModel`，不需要再写第二套投影/脱敏。
 */

import { AgentConfigurationError } from './runtime.errors';

/** issue 严重度（沿用 workspace RpcFailure issues 的取值，避免第三种叫法）。 */
export type TurnIssueSeverity = 'low' | 'medium' | 'high';

export interface TurnIssue {
  /** 定位：JSON Pointer（`$.draft...`）或工程相对 POSIX 路径（`src/pages/home/index.wxml`）。 */
  readonly path: string;
  /** 契约稳定码，`^[A-Z][A-Z0-9_]{2,63}$`。 */
  readonly code: string;
  /** 给模型看的中文一句话：错在哪 + 怎么改。**永远非空**。 */
  readonly message: string;
  /** 可选：一行「正确写法」示例（短片段，不含整份源码）。 */
  readonly hint?: string;
  readonly severity?: TurnIssueSeverity;
}

/** 归一器入参：允许任何内部错误/门禁结果，字段可以缺、可以为 null。 */
export interface TurnIssueInput {
  readonly path?: string | null;
  readonly code?: string | null;
  readonly message?: string | null;
  readonly hint?: string | null;
  readonly severity?: string | null;
  /** 期望什么（会折进 message，不单独出现在输出结构里）。 */
  readonly expected?: string | null;
  /** 实际是什么（会折进 message）。 */
  readonly actual?: string | null;
}

export interface NormalizeTurnIssueOptions {
  /** 上一轮已经回灌过的 issue，用于「第 N 次」计数。 */
  readonly previousIssues?: readonly TurnIssue[];
  /** 更精确的计数（`"path\u0000code" → 已回灌次数`），优先于 `previousIssues` 的长度统计。 */
  readonly previousCounts?: Readonly<Record<string, number>>;
  /** 一次回灌的条数上限；缺省用 `TURN_ISSUE_LIMITS.maxIssues`。 */
  readonly maxIssues?: number;
}

/**
 * issue 文本上限。
 *
 * 数值与契约对齐，**由测试守护**（`agent-runtime.turn-issue.test.ts` 直接 import
 * 契约生成物断言相等）：`code-edit` 契约 `requestLimits.maxIssueMessageChars=240`、
 * `frontend-reconstruct` 契约 `limits.maxRepairIssues=8`。本模块刻意不 import
 * 业务契约，保持 `runtime/` 目录零业务依赖；契约一改，测试立刻变红。
 */
export const TURN_ISSUE_LIMITS = Object.freeze({
  maxIssues: 8,
  maxMessageChars: 240,
  maxHintChars: 120,
  maxPathChars: 200,
  maxCodeChars: 64,
  /** 单行超过这个长度且带代码特征，视为源码片段剔除。 */
  maxInlineCodeChars: 120,
});

/** 空的/非法的 path 兜底；必须是模型能理解的位置标识，不能是绝对路径。 */
export const TURN_ISSUE_FALLBACK_PATH = '$.turn';

/** 非法/缺失 code 的兜底（本身合法：大写 + 下划线）。 */
export const TURN_ISSUE_FALLBACK_CODE = 'TURN_ISSUE_UNSPECIFIED';

/**
 * 兜底 message 也必须交代「期望 / 实际」：
 * 只说「不符合契约」等于让模型自己猜，事故里它就是这么连猜 5 轮的。
 */
export const TURN_ISSUE_FALLBACK_EXPECTED = '内容符合契约字段与候选清单的要求';
export const TURN_ISSUE_FALLBACK_ACTUAL = '当前内容不满足上述要求（内部未提供更多细节）';

/** 「第 N 次重复」的前缀/后缀文案（模型最容易理解的说法）。 */
export function repeatPrefix(times: number): string {
  return `第 ${times} 次：`;
}

export function repeatSuffix(times: number): string {
  return `（同一处已连续 ${times} 次报同一个问题：请换一种做法，不要重复提交相同改动；若判断此路不通，请说明原因并停下。）`;
}

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

/** 代码特征：命中即认为这一行是源码而不是人话。 */
const CODE_SIGNAL =
  /(?:<\w+[\s/>])|(?:<\/\w+>)|(?:\bfunction\s)|(?:=>)|(?:\bconst\s)|(?:\blet\s)|(?:\bimport\s)|(?:\brequire\()|(?:\bwx\.)|(?:\{\{)|(?:\bexport\s)/;

interface RedactionRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

/**
 * 禁止内容剔除规则。顺序有意义：先剔数据 URL / 协议 / UNC，
 * 再剔盘符与 POSIX 绝对路径，最后剔密钥与长随机串。
 */
const REDACTION_RULES: readonly RedactionRule[] = [
  { pattern: /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*/gi, replacement: '<图片数据已剔除>' },
  { pattern: /file:\/\/[^\s"'`）)，。;]*/gi, replacement: '<路径>' },
  // 2026-12-07（t29 复核 O1）：注释一直声称剔除「内部 URL」，但此前没有这条规则 ——
  // 实测 http(s) 地址会原样回灌给模型。这里补上，让注释与实现一致：
  // 内网/localhost/第三方域名一律不暴露给模型。
  { pattern: /https?:\/\/[^\s"'`）)，。;]*/gi, replacement: '<内部地址已剔除>' },
  // 协议相对地址（//cdn.example.com/a.js）：既没有 scheme 也不以 / 起始的"路径"，
  // 上一条和下面的绝对路径规则都捞不到，必须单独一条，否则会被完整放行。
  { pattern: /\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}[^\s"'`）)，。;]*/g, replacement: '<内部地址已剔除>' },
  { pattern: /\\\\[A-Za-z0-9._$-]+(?:\\[^\s"'`）)，。;]*)+/g, replacement: '<路径>' },
  { pattern: /\b[A-Za-z]:[\\/][^\s"'`）)，。;]*/g, replacement: '<路径>' },
  // POSIX 绝对路径：**只认真正的系统/用户目录根**。
  //
  // 2026-12-07（t39 预检）修正：此前的通用规则 `\/(?:seg\/)+…` 会把相对路由整段吃掉
  // （`GET /api/v1/orders` → `GET <路径>`），而模型恰恰需要看到相对路由。
  // 两者语法上无法区分，只能按"首段是不是系统目录"判：本机路径泄露的风险点是用户名
  // （/Users/xxx、/home/xxx），而 /api 之类首段是业务路由。宁可漏掉自定义根，也不能
  // 把模型需要的路由削掉——这条注释与实现必须始终一致。
  {
    pattern:
      /(^|[\s（(、,，])\/(?:Users|home|root|var|tmp|etc|opt|mnt|media|private|srv|usr|bin|sbin|lib|lib64|proc|sys|dev|data|storage|sdcard|Applications|Library|System)(?:\/[^\s"'`）)，。;]*)+/g,
    replacement: '$1<路径>',
  },
  { pattern: /\bsk-[A-Za-z0-9_-]{6,}/g, replacement: '<已脱敏>' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: '<已脱敏>' },
  {
    pattern:
      /\b(?:api[-_]?key|x-api-key|apikey|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret|password|passwd|authorization)\b\s*[:=]\s*[^\s,;"'`）)]+/gi,
    replacement: '<已脱敏>',
  },
  { pattern: /\b[A-Za-z0-9+/]{40,}={0,2}/g, replacement: '<已脱敏>' },
  { pattern: /\b[A-Fa-f0-9]{64,}\b/g, replacement: '<已脱敏>' },
];

const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;

function charLength(text: string): number {
  return Array.from(text).length;
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function stripControlChars(text: string): string {
  // 保留 \n\n 之外的换行由后续折叠处理；这里去掉 C0 控制符
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function redactCodeFragments(text: string): string {
  const withoutFences = text.replace(FENCED_CODE, '<代码片段已剔除>');
  return withoutFences
    .split(/\r?\n/)
    .map((line) => {
      if (charLength(line) > TURN_ISSUE_LIMITS.maxInlineCodeChars && CODE_SIGNAL.test(line)) {
        return '<代码片段已剔除>';
      }
      return line;
    })
    .join('\n');
}

/**
 * 剔除 5 类禁止内容（Windows 绝对路径 / file:// / UNC / 密钥 / base64 长串），
 * 以及完整源码片段与内部 URL。返回的文本可能为空，调用方必须再兜底（见 normalize）。
 */
export function sanitizeTurnIssueText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = stripControlChars(text);
  out = redactCodeFragments(out);
  for (const rule of REDACTION_RULES) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  return out.replace(/[ \t\u00A0]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
}

/** 把「期望 / 实际」折进一句话，保证截断时先删正文而不是删对照信息。 */
export function composeTurnIssueMessage(
  problem: string,
  expected: string,
  actual: string,
): string {
  return `${problem}（期望：${expected}；实际：${actual}）`;
}

/** 归一化 message：脱敏 → 补齐「期望/实际」→ 兜底 → 截断。**永不返回空串，也不返回只剩脱敏占位符的废话。** */
export function normalizeTurnIssueMessage(
  raw: string | null | undefined,
  code: string,
  maxChars: number = TURN_ISSUE_LIMITS.maxMessageChars,
  expectations: { readonly expected?: string | null; readonly actual?: string | null } = {},
): string {
  const sanitized = sanitizeTurnIssueText(typeof raw === 'string' ? raw : '');
  // 只剩 `<路径>` / `<已脱敏>` 这类占位符时对模型毫无信息量，
  // 等同于空 message（事故现场就是这么开始的），必须换成带 code 的兜底文案。
  const meaningful = sanitized.replace(/<[^>]{1,32}>/g, '').trim();
  const expected = sanitizeTurnIssueText(typeof expectations.expected === 'string' ? expectations.expected : '');
  const actual = sanitizeTurnIssueText(typeof expectations.actual === 'string' ? expectations.actual : '');
  const expectedText = expected.length > 0 ? expected : TURN_ISSUE_FALLBACK_EXPECTED;
  const actualText = actual.length > 0 ? actual : TURN_ISSUE_FALLBACK_ACTUAL;
  const contrastTail = composeTurnIssueMessage('', expectedText, actualText);
  const contrastLength = charLength(contrastTail);
  const withContrast = (problem: string): string =>
    `${truncateChars(problem, Math.max(0, maxChars - contrastLength))}${contrastTail}`;
  if (meaningful.length > 0) {
    // 正文过长时先砍正文，保留「期望/实际」这一段。
    return contrastLength >= maxChars
      ? truncateChars(composeTurnIssueMessage(sanitized, expectedText, actualText), maxChars)
      : withContrast(sanitized);
  }
  const fallback = `该位置不符合契约（${code}），请按字段名与候选清单自查后重新提交；不要重复提交相同改动。`;
  return contrastLength >= maxChars
    ? truncateChars(fallback, maxChars)
    : withContrast(fallback);
}

/** 归一化 path：绝对路径/UNC/file:// 一律丢弃并退回位置标识，绝不进 issue。 */
export function normalizeTurnIssuePath(raw: string | null | undefined): string {
  const text = typeof raw === 'string' ? stripControlChars(raw).trim() : '';
  if (text.length === 0) return TURN_ISSUE_FALLBACK_PATH;
  if (/^[A-Za-z]:[\\/]/.test(text)) return TURN_ISSUE_FALLBACK_PATH;
  if (/^\\\\/.test(text)) return TURN_ISSUE_FALLBACK_PATH;
  if (/^file:/i.test(text)) return TURN_ISSUE_FALLBACK_PATH;
  if (text.startsWith('/')) return TURN_ISSUE_FALLBACK_PATH;
  const unified = text.replace(/\\/g, '/');
  const segments: string[] = [];
  for (const segment of unified.split('/')) {
    if (segment.length === 0 || segment === '.') continue;
    if (segment === '..') continue;
    segments.push(segment);
  }
  if (segments.length === 0) return TURN_ISSUE_FALLBACK_PATH;
  return truncateChars(segments.join('/'), TURN_ISSUE_LIMITS.maxPathChars);
}

function normalizeCode(raw: string | null | undefined): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!CODE_PATTERN.test(text)) return TURN_ISSUE_FALLBACK_CODE;
  return truncateChars(text, TURN_ISSUE_LIMITS.maxCodeChars);
}

function normalizeSeverity(raw: string | null | undefined): TurnIssueSeverity | undefined {
  if (raw === 'low' || raw === 'medium' || raw === 'high') return raw;
  return undefined;
}

function issueKey(issue: { readonly path: string; readonly code: string }): string {
  return `${issue.path}\u0000${issue.code}`;
}

/**
 * 单条 issue 归一化。
 *
 * @param options.previousIssues 上一轮回灌过的 issue；同一 `code+path` 会带上「第 N 次」。
 */
export function normalizeTurnIssue(
  input: TurnIssueInput,
  options: NormalizeTurnIssueOptions = {},
): TurnIssue {
  const code = normalizeCode(input.code);
  const path = normalizeTurnIssuePath(input.path);
  const previousIssues = options.previousIssues ?? [];
  const fromList = previousIssues.filter((entry) => entry.path === path && entry.code === code).length;
  const fromCounts = options.previousCounts?.[`${path}\u0000${code}`] ?? 0;
  const times = Math.max(fromList, fromCounts) + 1;
  const maxChars = TURN_ISSUE_LIMITS.maxMessageChars;

  const base = normalizeTurnIssueMessage(input.message, code, maxChars, {
    expected: input.expected ?? null,
    actual: input.actual ?? null,
  });
  let message: string;
  if (times >= 2) {
    const prefix = repeatPrefix(times);
    const suffix = repeatSuffix(times);
    const reserved = charLength(prefix) + charLength(suffix);
    if (reserved >= maxChars) {
      message = truncateChars(suffix, maxChars);
    } else {
      message = `${prefix}${truncateChars(base, maxChars - reserved)}${suffix}`;
    }
  } else {
    message = base;
  }

  const hintText = sanitizeTurnIssueText(typeof input.hint === 'string' ? input.hint : '');
  const severity = normalizeSeverity(input.severity);
  const issue: TurnIssue = {
    path,
    code,
    message,
  };
  if (hintText.length > 0) {
    return {
      ...issue,
      hint: truncateChars(hintText, TURN_ISSUE_LIMITS.maxHintChars),
      ...(severity === undefined ? {} : { severity }),
    };
  }
  return severity === undefined ? issue : { ...issue, severity };
}

/**
 * 批量归一化：去重（同 `code+path` 只留一条）、按优先级排序、条数封顶。
 *
 * 排序规则：high → medium → low → 未标注，同档保持原顺序，保证最要紧的 issue
 * 不会因为条数上限被挤掉。
 */
export function normalizeTurnIssues(
  inputs: readonly TurnIssueInput[],
  options: NormalizeTurnIssueOptions = {},
): TurnIssue[] {
  const maxIssues = options.maxIssues ?? TURN_ISSUE_LIMITS.maxIssues;
  if (!Number.isInteger(maxIssues) || maxIssues <= 0) {
    throw new AgentConfigurationError('maxIssues 必须是正整数。');
  }
  const seen = new Set<string>();
  const normalized: TurnIssue[] = [];
  for (const input of inputs ?? []) {
    const issue = normalizeTurnIssue(input, options);
    const key = issueKey(issue);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(issue);
  }
  const rank = (severity: TurnIssueSeverity | undefined): number => {
    if (severity === 'high') return 0;
    if (severity === 'medium') return 1;
    if (severity === 'low') return 2;
    return 3;
  };
  // 稳定排序：同档保持输入顺序（V8 的 Array#sort 已是稳定排序）。
  normalized.sort((left, right) => rank(left.severity) - rank(right.severity));
  return normalized.slice(0, maxIssues);
}

/**
 * 跨轮次记账器：H3 的 code-turn（`runAgent` 循环，每轮一个 run）与桌面 code-loop 复用同一种记账方式，
 * 「第 N 次」才能跨轮累加（这是止住原地打转的关键信息）。
 */
export interface TurnIssueTracker {
  normalize(inputs: readonly TurnIssueInput[], options?: { readonly maxIssues?: number }): TurnIssue[];
  /** 到目前为止回灌过的全部 issue（去重后按 key 保留最新 message）。 */
  seen(): readonly TurnIssue[];
  reset(): void;
}

export function createTurnIssueTracker(seed: readonly TurnIssue[] = []): TurnIssueTracker {
  let history: TurnIssue[] = [...seed];
  const counts = new Map<string, number>();
  for (const entry of seed) {
    const key = issueKey(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const countsSnapshot = (): Record<string, number> => Object.fromEntries(counts);
  return {
    normalize(inputs, options = {}) {
      const issues = normalizeTurnIssues(inputs, {
        previousIssues: history,
        previousCounts: countsSnapshot(),
        ...(options.maxIssues === undefined ? {} : { maxIssues: options.maxIssues }),
      });
      const merged = new Map<string, TurnIssue>();
      for (const entry of history) merged.set(issueKey(entry), entry);
      for (const entry of issues) {
        const key = issueKey(entry);
        merged.set(key, entry);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      history = [...merged.values()];
      return issues;
    },
    seen() {
      return history;
    },
    reset() {
      history = [];
      counts.clear();
    },
  };
}

/**
 * 回灌载荷：与 `tool-executor` 的错误序列化同形
 * （`{ok:false, error:{code, message, details:{issues}}}`），
 * 避免模型在不同链路看到两种错误格式。
 */
export function formatTurnIssuesForModel(
  issues: readonly TurnIssue[],
  options: { readonly code?: string; readonly message?: string } = {},
): string {
  const code = options.code ?? 'TURN_OUTPUT_INVALID';
  const message =
    options.message ??
    (issues.length === 0
      ? '本轮输出未通过校验，请按候选清单重新生成。'
      : normalizeTurnIssueMessage('本轮输出未通过校验，请按 issues 逐条修正后重试。', code));
  return JSON.stringify({
    ok: false,
    error: {
      code,
      message,
      details: { issues: issues.map((issue) => ({ ...issue })) },
    },
  });
}
