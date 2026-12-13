/**
 * ModelGateway 公共类型。
 *
 * 台账（ModelCallLog）只允许出现**可安全落库**的字段：
 * 没有 Prompt、没有 base64、没有 Authorization、没有上游响应正文、没有用户原文。
 */

import { MODEL_GATEWAY_CONTEXT_KEY } from './model-gateway.tokens';

/** 一次上游模型 HTTP 请求的调用上下文（由 Provider 附加）。 */
export interface ModelGatewayCallContext {
  /** 业务操作标签，例如 agent-extract / workspace-agent / poster-image。 */
  operation?: string;
  /** 触发本次调用的 HTTP 路由，例如 /api/v1/agent/turn。 */
  route?: string;
  /** Provider 名称（deepseek / image-api ...），缺省记为 unknown。 */
  provider?: string;
  /** 显式声明本次请求涉及的图片数量（缺省从请求体推断）。 */
  imageCount?: number;
  /** 显式声明模型名（缺省从请求体 model 字段读取）。 */
  model?: string;
}

/** 台账状态：只有真实发出的上游请求才会落库。 */
export type ModelCallStatus = 'success' | 'failed';

/** 落库前的调用记录（全部字段都是脱敏后的）。 */
export interface ModelCallLogEntry {
  id: string;
  requestId: string | null;
  userId: string | null;
  sessionId: string | null;
  operation: string;
  route: string;
  provider: string;
  model: string;
  status: ModelCallStatus;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  imageCount: number;
  upstreamStatus: number | null;
  errorCode: string | null;
  createdAt: Date;
}

/** 真实上游返回的 token 用量；上游没返回时必须是 null，不允许估算。 */
export interface ModelTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** Gateway 对外抛出的稳定错误码（只用于配额与网关自身失败）。 */
export const MODEL_GATEWAY_ERROR_CODES = Object.freeze({
  quotaExceeded: 'MODEL_QUOTA_EXCEEDED',
  quotaUnavailable: 'MODEL_QUOTA_UNAVAILABLE',
});

export class ModelGatewayError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ModelGatewayError';
    this.code = code;
    this.details = details;
  }
}

/** 附加调用上下文；不修改入参，返回新的 init。 */
export function withModelGatewayContext<T extends RequestInit>(
  init: T,
  context: ModelGatewayCallContext,
): T {
  const next = { ...init } as Record<PropertyKey, unknown>;
  next[MODEL_GATEWAY_CONTEXT_KEY] = context;
  return next as T;
}

/** 读取 init 上的上下文（没有则返回空对象）。 */
export function readModelGatewayContext(init: RequestInit | undefined): ModelGatewayCallContext {
  if (!init) return {};
  const raw = (init as Record<symbol, unknown>)[MODEL_GATEWAY_CONTEXT_KEY];
  if (!raw || typeof raw !== 'object') return {};
  return raw as ModelGatewayCallContext;
}

/** 发请求前剥离上下文键，保证上游与 stub 看到的 init 与原来一致。 */
export function stripModelGatewayContext(init: RequestInit | undefined): RequestInit | undefined {
  if (!init) return init;
  const record = init as Record<symbol, unknown>;
  if (!(MODEL_GATEWAY_CONTEXT_KEY in record)) return init;
  const next = { ...init } as RequestInit & Record<symbol, unknown>;
  delete next[MODEL_GATEWAY_CONTEXT_KEY];
  return next;
}
