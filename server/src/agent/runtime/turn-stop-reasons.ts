/**
 * 统一的 stopReason 词汇表。
 *
 * 事实源仍是 `agent-loop.ts` 的 `AgentStopReason` 联合类型（8 个值）；
 * 本文件把它落成运行时元组，供「响应白名单 / trace / 失败码映射」共用，
 * 避免每条链路各写一份字符串数组（今天已有 `APP_ASSISTANT_STOP_REASONS`
 * 与契约里的 `FRONTEND_STOP_REASONS` 两份拷贝，H3 收敛时都用这里的子集断言）。
 *
 * 词汇表**不可随意扩张**：任何链路新增的业务终止值必须先在 `AgentStopReason`
 * 里登记，否则只能作为该链路的响应枚举存在，不能进 runtime 词汇。
 *
 * H3 待办（队长 H2 口径，这里先落成判断函数，避免 H3 再发明一套）：
 * 预算耗尽必须是**可区分的失败原因**——`max_model_calls` / `max_tool_calls` /
 * `time_limit` 要映射到明确的 5xx 码 + 一句人话，不能像 2026-12-06 那次一样
 * 把「模型原地打转」表现成 HTTP 429。
 */

import type { AgentStopReason } from './agent-loop';
import { AgentConfigurationError } from './runtime.errors';

export const TURN_STOP_REASONS = [
  'final_answer',
  'empty_reply',
  'model_error',
  'max_model_calls',
  'max_tool_calls',
  'loop_detected',
  'time_limit',
  'aborted',
] as const;

export type TurnStopReason = (typeof TURN_STOP_REASONS)[number];

type MissingRuntimeStopReason = Exclude<AgentStopReason, TurnStopReason>;

/**
 * 编译期断言：`AgentStopReason` 的每个值都必须在 `TURN_STOP_REASONS` 里。
 * 少一个值时这个类型会变成元组，下面的赋值就会编译失败（tsc --noEmit 拦住）。
 */
export type TurnStopReasonsCoverRuntime = MissingRuntimeStopReason extends never
  ? true
  : ['missing_runtime_stop_reason', MissingRuntimeStopReason];

export const TURN_STOP_REASONS_COVER_RUNTIME: TurnStopReasonsCoverRuntime = true;

export function isTurnStopReason(value: unknown): value is TurnStopReason {
  return typeof value === 'string' && (TURN_STOP_REASONS as readonly string[]).includes(value);
}

/** 非词汇值一律抛配置错误：宁可启动期炸掉，也不要悄悄放过自造码。 */
export function assertTurnStopReason(value: string): TurnStopReason {
  if (!isTurnStopReason(value)) {
    throw new AgentConfigurationError(`未知 stopReason：${String(value)}。`);
  }
  return value;
}

/** 是否属于「预算/时间耗尽」类终止（H3 用它映射成可区分的失败码）。 */
export function isBudgetStopReason(reason: TurnStopReason): boolean {
  return reason === 'max_model_calls' || reason === 'max_tool_calls' || reason === 'time_limit';
}

/** 是否属于「本轮没有可用产出」类终止（调用方需要兜底文案）。 */
export function isDegradedStopReason(reason: TurnStopReason): boolean {
  return reason !== 'final_answer';
}
