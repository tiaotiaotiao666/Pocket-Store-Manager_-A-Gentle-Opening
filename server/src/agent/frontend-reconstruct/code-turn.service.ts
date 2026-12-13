/**
 * `POST /api/v1/agent/frontend-reconstruct/code-turn` 的业务编排（T1 + H3）。
 *
 * 边界（与 app-assistant.v1 同一架构）：
 * - 服务端只把模型输出整理成**有界 code-edit.v1 补丁提案**，返回 proposal；
 * - 服务端**不写磁盘、不编译、不调微信、不返回绝对路径、不返回 applied**；
 *   落盘/编译/微信真实验证/回滚全部在桌面主进程；
 * - 模型不可用 / 超时 / 截断 → 502，且**整步参数作废**（绝不部分应用）；
 * - 非法提案 → 422，code 直接取契约 issueCodes（CODE_EDIT_*）。
 *
 * H3：本文件**不再自写模型循环**。
 * 循环（含重试退避、并发工具执行、循环检测、空回复提示、墙钟中止）统一由
 * `runtime/agent-loop.ts#runAgent` 提供，本文件只做三件事：
 * 1. 组装输入（系统提示词 + 权威事实 + 7 个只读工具的注册表/白名单）；
 * 2. 用**单一预算源** `resolveTurnBudget()` 解析本轮预算（本文件零预算字面量）；
 * 3. 把 runAgent 的终端状态映射进**既有** wire 码（502/499/422），绝不新增状态码。
 *
 * 关于「预算耗尽」的语义（429 事故的教训）：
 * 旧 DSL 链路的 `errors.ts` 把 MODEL_CALL_LIMIT / TOOL_CALL_LIMIT 映射成 HTTP 429，
 * 于是「模型打转了 6 轮」在用户眼里变成「被限流了，明天再试」——排查方向直接错一轮。
 * 本链路**必须**把它报成 502 `CODE_TURN_MODEL_UNAVAILABLE` + 可区分 `details.reason`
 * （max_model_calls / max_tool_calls / loop_detected …），永不 429。
 */

import { HttpException, HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createAgentLogSink } from '../agent-runtime.logger';
import { AGENT_CHAT_MODEL } from '../agent.types';
import {
  AgentAbortedError,
  AgentConfigurationError,
  AgentLimitError,
  AgentModelError,
  assertWithinAgentRunLimitBounds,
  runAgent,
} from '../runtime';
import type { AgentLogEvent, AgentLogSink, AgentRunResult, ChatModel } from '../runtime';
import {
  CODE_TURN_RUN_BUDGET,
  CODE_TURN_REQUEST_LIMITS,
  CODE_TURN_OUTCOME_PROPOSAL,
  CODE_TURN_ERROR_CODES,
  CodeTurnError,
  assertCodeTurnResponseForWire,
  codeTurnError,
  normalizeCodeEditProposal,
  parseCodeTurnRequest,
  resolveCodeTurnRunBudget,
} from './code-edit-schema';
import type { CodeTurnResponse, ParsedCodeTurnRequest } from './code-edit-schema';
import { FRONTEND_CODE_EDIT_CONTRACT_VERSION } from './code-edit-contract.generated';
import { CODE_TURN_SYSTEM_PROMPT, buildCodeTurnUserContent, resolveCodeTurnFacts } from './code-turn-prompt';
import type { CodeTurnFacts } from './code-turn-prompt';
import { openCodeTurnCapture, resolveCodeTurnCaptureTarget } from './code-turn-capture';
import type { CodeTurnCapture, CodeTurnCaptureTarget } from './code-turn-capture';
import {
  CODE_TURN_TOOL_ALLOWLIST,
  createCodeTurnModel,
  createCodeTurnToolRegistry,
} from './code-turn.tools';

/**
 * 权威事实解析器注入点（可选）。
 *
 * 生产路径不注入：默认走 `resolveCodeTurnFacts()`（既有权威加载器）。
 * 只在测试里注入，用来验证「facts 缺失/为空 → fail-closed」这一条不能退化成空清单。
 */
export const CODE_TURN_FACTS_RESOLVER = Symbol('CODE_TURN_FACTS_RESOLVER');

export type CodeTurnFactsResolver = () => CodeTurnFacts;

/** code-edit.v1 单轮提案允许 49 KiB 补丁，预留推理与 JSON 的 32k token 预算。 */
export const CODE_TURN_MODEL_MAX_TOKENS = 32_000;

/** 默认墙钟上限；契约要求不得低于 90 秒（历史成功请求约 70 秒）。 */
export const CODE_TURN_DEFAULT_TIMEOUT_MS = 120_000;
export const CODE_TURN_MAX_TIMEOUT_MS = 180_000;
export const CODE_TURN_MIN_TIMEOUT_MS = 90_000;

/** 单步模型调用的尝试次数（含首次）：数值唯一来源是 `CODE_TURN_RUN_BUDGET`。 */
export const CODE_TURN_MODEL_ATTEMPTS = CODE_TURN_RUN_BUDGET.modelMaxAttempts;

/**
 * 模型不可用 reason → 端点语义（全部 502，按 turnOutcomes 归类）。
 *
 * 刻意不把 DEEPSEEK_NOT_CONFIGURED / AUTH_FAILED 映射成「模型可用」的假象：
 * 它们同样按 502 model_error 暴露，桌面端如实标 BLOCKED。
 */
const MODEL_ERROR_OUTCOME: Readonly<Record<string, 'timeLimit' | 'modelUnavailable'>> = Object.freeze({
  DEEPSEEK_TIMEOUT: 'timeLimit',
  DEEPSEEK_UNAVAILABLE: 'modelUnavailable',
  DEEPSEEK_NOT_CONFIGURED: 'modelUnavailable',
  DEEPSEEK_AUTH_FAILED: 'modelUnavailable',
  DEEPSEEK_RATE_LIMITED: 'modelUnavailable',
  DEEPSEEK_UPSTREAM_ERROR: 'modelUnavailable',
  DEEPSEEK_REQUEST_REJECTED: 'modelUnavailable',
  DEEPSEEK_RESPONSE_INVALID: 'modelUnavailable',
});

export interface CodeTurnContext {
  requestId: string;
  /** 客户端断开时由 Controller 触发；会贯穿到模型调用与工具执行。 */
  signal?: AbortSignal;
}

/** 去掉模型常见的 ```json 围栏；除此之外一律不改动模型输出（残片绝不修补）。 */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  const withoutOpen = trimmed.replace(/^```[A-Za-z]*[ \t]*\r?\n?/, '');
  return withoutOpen.replace(/\r?\n?```\s*$/, '').trim();
}

/**
 * 取最后一条「纯文本」assistant 消息。
 *
 * 为什么不直接用 `AgentRunResult.reply`：那里是按 `maxReplyCharacters` 截断过的副本，
 * 而 code-turn 的合法提案可以有 64 KiB 量级；用 `reply` 会把合法提案截成非法 JSON，
 * 让「超单轮总量」这类 422 语义退化成 SCHEMA_INVALID。`messages` 保留完整原文。
 */
function lastAssistantText(messages: readonly { role?: string; content?: unknown; toolCalls?: unknown }[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== 'assistant') continue;
    const hasCalls = Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
    if (hasCalls) continue;
    if (typeof message.content === 'string' && message.content.trim().length > 0) return message.content;
  }
  return '';
}

/** 一轮工具循环跑完后的可观测结果（只留 wire 用得到的字段）。 */
interface CodeTurnRunOutcome {
  stopReason: string;
  reply: string;
  finishReason: string;
  truncated: boolean;
  modelCalls: number;
  /** 单步最多重试次数 + 1（与旧实现的 trace.attempts 同义）。 */
  attempts: number;
  model: string;
}

/**
 * 终端状态 → 端点错误：**唯一映射点**（返回 null 表示可以继续解析提案）。
 *
 * 单独导出是为了让测试逐条断言「每种预算耗尽都落到既有 502 码 + 可区分 reason，
 * 且永远不是 429」。这张表取代了旧 DSL 链路 `errors.ts` 里那个把
 * MODEL_CALL_LIMIT/TOOL_CALL_LIMIT 映射成 429 的陷阱。
 */
export function mapRunStopReason(
  outcome: Pick<CodeTurnRunOutcome, 'stopReason' | 'truncated' | 'finishReason'>,
): CodeTurnError | null {
  if (outcome.stopReason === 'aborted') return codeTurnError('aborted');
  if (outcome.stopReason === 'time_limit') return codeTurnError('timeLimit', { reason: 'wall_clock' });
  if (outcome.truncated) {
    return codeTurnError('modelTruncated', {
      reason: 'truncated',
      finishReason: outcome.finishReason.length > 0 ? outcome.finishReason : 'unknown',
    });
  }
  if (outcome.stopReason === 'empty_reply') {
    return codeTurnError('modelUnavailable', { reason: 'empty_message' });
  }
  if (outcome.stopReason === 'final_answer') return null;
  // 预算耗尽 / 原地打转：可区分 reason，仍然走既有 502 码 —— 绝不退化成 429。
  return codeTurnError('modelUnavailable', { reason: outcome.stopReason });
}

@Injectable()
export class CodeTurnService {
  private readonly logger = new Logger('FrontendCodeTurn');
  private readonly logSink = createAgentLogSink(this.logger);
  /**
   * H11 诊断捕获目标：构造期解析一次。
   *
   * 没设 `FRONTEND_CODE_TURN_CAPTURE_DIR` → `null`（本服务全程零 fs 调用，安全性质不变）。
   * 设了但目录非法 → 这里直接抛错（服务起不来）：要了证据却没有证据，比启动失败更危险。
   */
  private readonly captureTarget: CodeTurnCaptureTarget | null;

  constructor(
    @Inject(AGENT_CHAT_MODEL) private readonly model: ChatModel,
    @Inject(ConfigService) private readonly config: ConfigService,
    @Optional() @Inject(CODE_TURN_FACTS_RESOLVER)
    private readonly factsResolver?: CodeTurnFactsResolver,
  ) {
    this.captureTarget = resolveCodeTurnCaptureTarget();
  }

  async run(raw: unknown, context: CodeTurnContext): Promise<CodeTurnResponse> {
    const startedAt = Date.now();
    try {
      return await this.execute(raw, context, startedAt);
    } catch (error) {
      throw this.toHttpException(error, context.requestId);
    }
  }

  private async execute(
    raw: unknown,
    context: CodeTurnContext,
    startedAt: number,
  ): Promise<CodeTurnResponse> {
    const request = parseCodeTurnRequest(raw);
    const timeoutMs = this.readTimeoutMs();

    // H11 诊断捕获：未启用时这里是 null，整条链路**一次 fs 调用都没有**。
    const capture = openCodeTurnCapture(this.captureTarget, {
      requestId: context.requestId,
      turn: request.turn,
    });
    if (capture !== null) {
      this.logger.log(`code turn capture enabled requestId=${context.requestId} file=${capture.filePath}`);
    }

    try {
      return await this.executeWithCapture(request, context, startedAt, timeoutMs, capture);
    } catch (error) {
      // 失败也要留证据：模型错误 / 契约拒绝 / 内部错误分别可辨。
      if (capture !== null) {
        capture.failure(
          error instanceof CodeTurnError ? error.code : ((error as { code?: string }).code ?? 'INTERNAL'),
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    } finally {
      if (capture !== null) {
        try {
          capture.flush();
        } catch (error) {
          // 诊断落盘失败绝不能盖掉主链路错误（目录可写在构造期已校验过，这里只做兜底记录）。
          this.logger.warn(
            `code turn capture flush failed requestId=${context.requestId}: ${(error as Error).message}`,
          );
        }
      }
    }
  }

  private async executeWithCapture(
    request: ParsedCodeTurnRequest,
    context: CodeTurnContext,
    startedAt: number,
    timeoutMs: number,
    capture: CodeTurnCapture | null,
  ): Promise<CodeTurnResponse> {
    // 「我们有什么」必须在调模型之前就绪：缺失/为空一律 fail-closed（502），
    // 绝不用空清单让模型瞎猜（这是上一轮连打 5 次同一处 issue 的直接原因）。
    const facts = (this.factsResolver ?? resolveCodeTurnFacts)();
    this.logger.log(
      `code turn facts requestId=${context.requestId} pages=${facts.pages.length} components=${facts.components.length} dataPaths=${facts.dataPaths.length} actions=${facts.actions.length}`,
    );

    // 工具循环整体委托给 runtime（本文件没有 while、没有预算字面量）。
    const outcome = await this.runToolLoop(request, facts, context, timeoutMs, capture);

    const finishReason = outcome.finishReason.length > 0 ? outcome.finishReason : 'unknown';

    // 终端状态 → 既有 499/502 码（唯一映射点见 mapRunStopReason，绝不 429）。
    const terminal = mapRunStopReason(outcome);
    if (terminal !== null) {
      if (outcome.stopReason !== 'aborted' && outcome.stopReason !== 'time_limit' && !outcome.truncated
        && outcome.stopReason !== 'empty_reply') {
        this.logger.warn(
          `code turn budget exhausted requestId=${context.requestId} stopReason=${outcome.stopReason} modelCalls=${outcome.modelCalls}`,
        );
      }
      throw terminal;
    }

    const text = stripCodeFence(outcome.reply);
    if (text.length === 0) {
      throw codeTurnError('modelUnavailable', { reason: 'empty_message' });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      // 非法 JSON 属模型输出问题：422 + 契约稳定码，不返回任何写入结果。
      throw new CodeTurnError(
        'CODE_EDIT_SCHEMA_INVALID',
        { httpStatus: 422, retryable: false, message: '模型返回的不是合法 JSON 提案，本轮补丁已整体丢弃。' },
        { reason: 'invalid_json' },
      );
    }

    const proposal = normalizeCodeEditProposal(parsed, {
      requestId: request.requestId,
      baseTurn: request.turn,
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const response: CodeTurnResponse = {
      contractVersion: FRONTEND_CODE_EDIT_CONTRACT_VERSION,
      outcome: CODE_TURN_OUTCOME_PROPOSAL,
      requestId: request.requestId,
      turn: request.turn,
      proposal,
      trace: {
        modelCalls: outcome.modelCalls,
        attempts: outcome.attempts,
        finishReason,
        truncated: false,
        degraded: false,
      },
      meta: {
        transport: 'http',
        provider: 'deepseek',
        mock: false,
        model: outcome.model.length > 0 ? outcome.model : this.model.name,
        latencyMs,
      },
    };

    // fail closed：组装有误也不把不合契约的响应发出去（服务端零写入，这里只是自查）。
    assertCodeTurnResponseForWire(response);

    const payloadBytes = proposal.operations.reduce((total, operation) => {
      if (operation.op === 'write') return total + Buffer.byteLength(operation.content, 'utf8');
      if (operation.op === 'patch') return total + Buffer.byteLength(operation.unifiedDiff, 'utf8');
      return total;
    }, 0);
    this.logger.log(
      `code turn requestId=${context.requestId} turn=${request.turn} outcome=proposal operations=${proposal.operations.length} payloadBytes=${payloadBytes} modelCalls=${outcome.modelCalls} latencyMs=${latencyMs} model=${response.meta.model}`,
    );
    // 诊断证据的最后一行：只记摘要（wire 正文不重复落盘）。
    capture?.wire({
      outcome: CODE_TURN_OUTCOME_PROPOSAL,
      operations: proposal.operations.length,
      payloadBytes,
      stopReason: outcome.stopReason,
      modelCalls: outcome.modelCalls,
      latencyMs,
    });
    return response;
  }

  /**
   * 跑一轮「查证 + 出提案」工具循环。
   *
   * 预算解析只有一个入口：`resolveCodeTurnRunBudget()` → `resolveTurnBudget()`
   * （runtime 单一预算源负责夹取与补全），解析完再自检是否落在允许区间内。
   * 循环本身、重试退避、工具并发、循环检测、空回复提示、墙钟中止全部在 runtime 里。
   */
  private async runToolLoop(
    request: ParsedCodeTurnRequest,
    facts: CodeTurnFacts,
    context: CodeTurnContext,
    timeoutMs: number,
    capture: CodeTurnCapture | null = null,
  ): Promise<CodeTurnRunOutcome> {
    const limits = resolveCodeTurnRunBudget(timeoutMs);
    // 越界即配置错误（不悄悄夹取）：本链路的 surface 预算必须落在 runtime 允许区间内。
    assertWithinAgentRunLimitBounds(limits);

    const retriesByStep = new Map<number, number>();
    const countingSink: AgentLogSink = {
      log: (event: AgentLogEvent) => {
        if (event.event === 'model_retry') {
          const step = event.step ?? 0;
          retriesByStep.set(step, (retriesByStep.get(step) ?? 0) + 1);
        }
        this.logSink.log(event);
      },
    };

    const maxTokens = this.readInt(
      'CODE_TURN_MAX_TOKENS',
      CODE_TURN_MODEL_MAX_TOKENS,
      100,
      CODE_TURN_MODEL_MAX_TOKENS,
    );

    const userContent = buildCodeTurnUserContent(request, facts);
    // 模型**输入**证据（系统提示指纹 + 用户正文 + 传回前的 issues 文案）；图片在捕获里只留指纹。
    capture?.start({
      request: {
        requestId: request.requestId,
        targetPages: request.targetPages,
        images: request.images,
        instructions: request.instructions,
        candidateFiles: request.candidateFiles,
      },
      systemPrompt: CODE_TURN_SYSTEM_PROMPT,
      userMessage: userContent,
      facts,
    });

    const result: AgentRunResult = await runAgent({
      // 模型仍按「只输出一个 JSON 对象」的既有约定调用（responseFormat 在这里补，wire 不变）。
      model: createCodeTurnModel(this.model),
      registry: createCodeTurnToolRegistry(),
      tools: CODE_TURN_TOOL_ALLOWLIST,
      systemPrompt: CODE_TURN_SYSTEM_PROMPT,
      userMessage: userContent,
      maxUserTextChars: CODE_TURN_REQUEST_LIMITS.maxUserTextChars,
      modelTimeoutMs: timeoutMs,
      limits,
      maxTokens,
      requestId: context.requestId,
      logger: countingSink,
      metadata: { surface: 'frontend-code-edit', step: 'code-turn' },
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });

    // 模型**输出**证据：每轮 {attempt,finishReason,truncated,degraded,usage,contentChars} +
    // assistant 完整原文 + toolCalls[{name,argsSha256,argsChars}]（「模型有没有先查证」只有这里能证明）。
    capture?.run(result, retriesByStep);

    let maxRetries = 0;
    for (const count of retriesByStep.values()) maxRetries = Math.max(maxRetries, count);
    const last = result.steps.length > 0 ? result.steps[result.steps.length - 1] : undefined;

    return {
      stopReason: result.stopReason,
      // 正文取 `messages` 里最后一条 assistant 消息（未截断的原文）。
      // `result.reply` 只是按 maxReplyCharacters 截断过的副本，用它会把一份合法的大提案
      // 无声截断成非法 JSON（契约允许 maxProposalBytes=65536 字节的提案）。
      reply: lastAssistantText(result.messages) || result.reply || '',
      finishReason: last?.finishReason ?? '',
      truncated: result.truncated === true,
      modelCalls: result.modelCalls,
      attempts: maxRetries + 1,
      model: result.model,
    };
  }

  /** 模型错误 → 端点错误：截断走 modelTruncated，超时走 timeLimit，其余走 modelUnavailable（全部 502）。 */
  private mapModelError(error: unknown): CodeTurnError {
    if (error instanceof CodeTurnError) return error;
    if (error instanceof AgentModelError) {
      const outcome = MODEL_ERROR_OUTCOME[error.code] ?? 'modelUnavailable';
      const mapped = outcome === 'timeLimit'
        ? codeTurnError('timeLimit', { reason: error.code })
        : codeTurnError('modelUnavailable', { reason: error.code });
      this.logger.warn(
        `code turn model error code=${error.code} mapped=${mapped.code} retryable=${error.retryable}`,
      );
      return mapped;
    }
    return codeTurnError('modelUnavailable', { reason: 'unknown' });
  }

  private readTimeoutMs(): number {
    return this.readInt(
      'CODE_TURN_TIMEOUT_MS',
      CODE_TURN_DEFAULT_TIMEOUT_MS,
      CODE_TURN_MIN_TIMEOUT_MS,
      CODE_TURN_MAX_TIMEOUT_MS,
    );
  }

  private readInt(key: string, fallback: number, min: number, max: number): number {
    const raw = this.config.get<unknown>(key);
    const value = Number(raw);
    return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
  }

  private toHttpException(error: unknown, requestId: string): HttpException {
    if (error instanceof HttpException) return error;
    if (error instanceof CodeTurnError) {
      // 只记录稳定 code 与结构化 details（path/reason），不记录源码/图片/prompt。
      this.logger.warn(
        `code turn rejected requestId=${requestId} code=${error.code} httpStatus=${error.httpStatus} details=${JSON.stringify(error.details ?? {})}`,
      );
      return error.toHttpException();
    }
    if (error instanceof AgentAbortedError) return codeTurnError('aborted').toHttpException();
    if (error instanceof AgentModelError) return this.mapModelError(error).toHttpException();
    if (error instanceof AgentLimitError) return codeTurnError('modelUnavailable', { reason: error.code }).toHttpException();
    if (error instanceof AgentConfigurationError) {
      this.logger.error(`code turn configuration error requestId=${requestId} code=${error.code}`);
      return codeTurnError('modelUnavailable', { reason: error.code }).toHttpException();
    }
    this.logger.error(
      `code turn internal error requestId=${requestId} name=${(error as Error)?.name ?? 'unknown'}`,
    );
    return new HttpException(
      {
        code: CODE_TURN_ERROR_CODES.responseInvalid,
        message: '服务端组装补丁响应失败，本轮整份作废。',
        requestId,
        retryable: false,
      },
      HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }
}
