/**
 * 预算的**唯一访问点**：runtime 的硬上限、默认值、clamp 区间只在这里取。
 *
 * 设计约束（H1 文档 §3.2 + 队长 H2 复核口径）：
 * - 本文件**不新增任何数字字面量**：默认值与 clamp 区间的事实源仍然只有
 *   `agent-loop.ts` 的 `DEFAULT_AGENT_RUN_LIMITS` / `resolveAgentRunLimits`；
 *   本文件只做「引用 + 有界性探测 + 断言」，避免出现第二份 6 / 12 / 60_000。
 * - 新代码（H3 的 code-turn 直接复用 `runAgent`）**不得**自己把预算写成字面量
 *   （比如把模型调用次数硬编码成某个数字），只能调 `resolveTurnBudget()` /
 * - clamp 区间不靠手抄：用极端值探测单源实现得到（见 `agentRunLimitBounds()`），
 *   单源实现改了区间，这里的探测值自动跟着变，不需要同步第二份数字。
 */

import {
  DEFAULT_AGENT_RUN_LIMITS,
  resolveAgentRunLimits,
  type AgentRunLimits,
} from './agent-loop';
import { AgentConfigurationError } from './runtime.errors';

export { DEFAULT_AGENT_RUN_LIMITS, resolveAgentRunLimits };
export type { AgentRunLimits };

/** `AgentRunLimits` 的字段名（顺序等于默认值对象的键序，不另抄一份清单）。 */
export type AgentRunLimitKey = keyof AgentRunLimits;

export const AGENT_RUN_LIMIT_KEYS: readonly AgentRunLimitKey[] = Object.freeze(
  Object.keys(DEFAULT_AGENT_RUN_LIMITS) as AgentRunLimitKey[],
);

/** 单个预算项的允许区间（闭区间，整数）。 */
export interface AgentRunLimitBound {
  readonly min: number;
  readonly max: number;
}

export type AgentRunLimitBounds = Readonly<Record<AgentRunLimitKey, AgentRunLimitBound>>;

let cachedBounds: AgentRunLimitBounds | undefined;

/**
 * 用单源实现自身探测 clamp 区间：
 * - 传 `Number.MIN_SAFE_INTEGER` → 被夹到 min；
 * - 传 `Number.MAX_SAFE_INTEGER` → 被夹到 max。
 *
 * 这样「区间」只有一处定义（`resolveAgentRunLimits`），本函数是派生的，
 * 不属于第二份事实源。
 */
export function agentRunLimitBounds(): AgentRunLimitBounds {
  if (cachedBounds !== undefined) return cachedBounds;
  const underflow: Partial<Record<AgentRunLimitKey, number>> = {};
  const overflow: Partial<Record<AgentRunLimitKey, number>> = {};
  for (const key of AGENT_RUN_LIMIT_KEYS) {
    underflow[key] = Number.MIN_SAFE_INTEGER;
    overflow[key] = Number.MAX_SAFE_INTEGER;
  }
  const lowest = resolveAgentRunLimits(underflow);
  const highest = resolveAgentRunLimits(overflow);
  const bounds: Partial<Record<AgentRunLimitKey, AgentRunLimitBound>> = {};
  for (const key of AGENT_RUN_LIMIT_KEYS) {
    bounds[key] = Object.freeze({ min: lowest[key], max: highest[key] });
  }
  cachedBounds = Object.freeze(bounds) as AgentRunLimitBounds;
  return cachedBounds;
}

/**
 * 解析一轮 turn 的预算：**唯一**合法入口。
 *
 * 语义与 `resolveAgentRunLimits` 完全一致（它就是唯一出口），
 * 这里只是把「新代码请走这里」这件事变成可读的 API，方便 grep 守卫。
 */
export function resolveTurnBudget(overrides: Partial<AgentRunLimits> = {}): AgentRunLimits {
  return resolveAgentRunLimits(overrides);
}

/** 预算项是否落在允许区间内（用于调用方自检，例如从 env 读到的值）。 */
export function isWithinAgentRunLimitBounds(key: AgentRunLimitKey, value: number): boolean {
  const bound = agentRunLimitBounds()[key];
  return Number.isInteger(value) && value >= bound.min && value <= bound.max;
}

/**
 * 越界即抛配置错误（而不是悄悄夹取），用于「已经是最终值」的场景：
 * 例如宿主配置写错时应当立刻暴露，而不是把 8 悄悄变成 12。
 */
export function assertWithinAgentRunLimitBounds(limits: Partial<AgentRunLimits>): void {
  const bounds = agentRunLimitBounds();
  for (const key of AGENT_RUN_LIMIT_KEYS) {
    const value = limits[key];
    if (value === undefined) continue;
    const bound = bounds[key];
    if (!Number.isInteger(value) || value < bound.min || value > bound.max) {
      throw new AgentConfigurationError(
        `预算项 ${key}=${String(value)} 超出允许区间 [${bound.min}, ${bound.max}]。`,
      );
    }
  }
}

// 2026-12-07（H7 后续清理）：`remainingWallClockMs` / `wallClockDeadline` 两个纯函数原本只服务
// 单轮执行骨架 turn-runner（已于 H7 删除），删除后仅剩 barrel 导出与测试在引用 —— 与那份骨架同类孤儿，
// 故一并删除。墙钟截止点的计算由 agent-loop 自己按 `maxWallClockMs` 完成，这里不再保留第二份。
// （守卫测试禁止在 src 内出现那个已删符号的字面量，包括注释里，所以这里只描述不点名。）
