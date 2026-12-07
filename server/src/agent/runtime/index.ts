/**
 * Agent Runtime 公共出口。
 *
 * 该目录刻意不依赖 Nest：可以单独在脚本、测试或其它进程里复用。
 * 业务侧（store-setup）只从这里取 runtime 能力。
 */

export * from './json-schema';
export * from './runtime.errors';
export * from './runtime.types';
export * from './json-utils';

export {
  MAX_REGISTERED_TOOLS,
  MAX_TOOL_ATTEMPTS,
  MAX_TOOL_BACKOFF_MS,
  MAX_TOOL_PARAMETERS_BYTES,
  MAX_TOOL_TIMEOUT_MS,
  MIN_TOOL_BACKOFF_MS,
  MIN_TOOL_TIMEOUT_MS,
  TOOL_DESCRIPTION_MAX_LENGTH,
  TOOL_DESCRIPTION_MIN_LENGTH,
  TOOL_NAME_MAX_LENGTH,
  TOOL_TITLE_MAX_LENGTH,
  defineTool,
  isValidToolName,
  ToolRegistry,
} from './tool-registry';
export type {
  AgentTool,
  AgentToolApprovalHook,
  AgentToolApprovalRequest,
  AgentToolContext,
  AgentToolDefinition,
  AgentToolRetryPolicy,
} from './tool-registry';

export {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  DEFAULT_MAX_TOOL_RESULT_BYTES,
  DEFAULT_TOOL_TIMEOUT_MS,
  MAX_TOOL_ARGUMENT_BYTES,
  ToolExecutor,
} from './tool-executor';
export type {
  AgentToolBatchContext,
  AgentToolCallOutcome,
  AgentToolCallRequest,
  AgentToolCallTrace,
  ToolExecutorOptions,
} from './tool-executor';

export {
  DEFAULT_AGENT_RUN_LIMITS,
  EMPTY_REPLY_NUDGE,
  resolveAgentRunLimits,
  runAgent,
} from './agent-loop';
export type {
  AgentRunLimits,
  AgentRunOptions,
  AgentRunResult,
  AgentRunStatus,
  AgentStepTrace,
  AgentStopReason,
} from './agent-loop';

// ── 统一 runtime 零件（H2 落地的三个单点实现）：预算 / 词汇表 / 失败反馈 / trace ──
// 注意：H2 还曾产出一个「单轮执行骨架」文件，它零生产调用者，已于 H7 删除
// （H3 实际走的是 agent-loop 的 runAgent 工具循环，那份骨架是重复语义）。不要把它加回来；
// 删除理由与抢救过程见 docs/agent-runtime-turn-runner.md §3。
export {
  AGENT_RUN_LIMIT_KEYS,
  agentRunLimitBounds,
  assertWithinAgentRunLimitBounds,
  isWithinAgentRunLimitBounds,
  resolveTurnBudget,
} from './turn-budget';
export type {
  AgentRunLimitBound,
  AgentRunLimitBounds,
  AgentRunLimitKey,
} from './turn-budget';

export {
  TURN_STOP_REASONS,
  TURN_STOP_REASONS_COVER_RUNTIME,
  assertTurnStopReason,
  isBudgetStopReason,
  isDegradedStopReason,
  isTurnStopReason,
} from './turn-stop-reasons';
export type { TurnStopReason } from './turn-stop-reasons';

export {
  TURN_ISSUE_FALLBACK_ACTUAL,
  TURN_ISSUE_FALLBACK_CODE,
  TURN_ISSUE_FALLBACK_EXPECTED,
  TURN_ISSUE_FALLBACK_PATH,
  TURN_ISSUE_LIMITS,
  composeTurnIssueMessage,
  createTurnIssueTracker,
  formatTurnIssuesForModel,
  normalizeTurnIssue,
  normalizeTurnIssueMessage,
  normalizeTurnIssuePath,
  normalizeTurnIssues,
  repeatPrefix,
  repeatSuffix,
  sanitizeTurnIssueText,
} from './turn-issue';
export type {
  NormalizeTurnIssueOptions,
  TurnIssue,
  TurnIssueInput,
  TurnIssueSeverity,
  TurnIssueTracker,
} from './turn-issue';

export {
  DEFAULT_TRACE_MAX_BYTES_PER_RUN,
  MAX_TRACE_TEXT_CHARS,
  TURN_TRACE_KEYS,
  createCompositeTraceSink,
  createFileTraceSink,
  createMemoryTraceSink,
  createNestTraceSink,
  projectTurnTraceEvent,
  sanitizeTraceRunId,
  sanitizeTraceText,
  traceSinkToAgentLogSink,
} from './trace-sink';
export type {
  FileTraceSink,
  FileTraceSinkOptions,
  MemoryTraceSink,
  TurnTraceEvent,
  TurnTraceEventName,
  TurnTraceSink,
} from './trace-sink';

export { DeepseekChatModel, readDeepseekChatSettings } from './adapters/deepseek-chat-model';
export type {
  ConfigReader,
  DeepseekChatModelOptions,
  DeepseekChatSettings,
  DeepseekResponseInvalidReason,
  RuntimeFetch,
} from './adapters/deepseek-chat-model';
