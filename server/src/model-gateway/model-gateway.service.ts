/**
 * 服务端统一模型出口（ModelGateway）。
 *
 * 职责：
 * 1. **唯一出口**：所有真实上游模型 HTTP 请求（/chat/completions、/images/generations、
 *    /images/edits）都从这里发出；Provider 只保留自己的解析与业务逻辑。
 * 2. **一次上游请求一条台账**：多轮工具循环产生几次上游请求就记几条，
 *    不会把多次合并成一条；嵌套调用（已在 Gateway 内）自动透传，不重复计数。
 * 3. **配额原子预检**：超限时在发请求之前失败，不产生上游调用。
 * 4. **脱敏**：台账与日志只写 operation/route/provider/model/status/latency/token 计数/
 *    imageCount/上游 HTTP 状态/脱敏错误码；Prompt、base64、Key、Authorization、
 *    上游响应正文、用户原文一律不落库、不进日志、不回传。
 *
 * 不改变既有行为：调度器、超时、取消、多模态、tool_calls、finish_reason、
 * max_tokens/reasoning_effort 与各 Provider 的业务错误码语义都原样保留 ——
 * Gateway 只替换「发 HTTP 的那一层」。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { createId } from '../common/ids';
import { ModelCallLogRepository } from './model-call-log.repository';
import { ModelQuotaService } from './model-quota.service';
import {
  MODEL_GATEWAY_CONTEXT_KEY,
  MODEL_GATEWAY_RAW_FETCH,
  type GatewayFetch,
} from './model-gateway.tokens';
import {
  readModelGatewayContext,
  stripModelGatewayContext,
  type ModelCallLogEntry,
  type ModelGatewayCallContext,
  type ModelTokenUsage,
} from './model-gateway.types';
import { currentModelRequestContext, resolveQuotaSubjectKey } from './model-request-context';

type EndpointKind = 'chat' | 'image_generation' | 'image_edit' | 'other';

interface EndpointInfo {
  kind: EndpointKind;
  operation: string;
}

interface RequestBodyInfo {
  model: string | null;
  imageCount: number;
}

/** 脱敏后的上游错误码（稳定集合，不含上游正文）。 */
export const MODEL_UPSTREAM_ERROR_CODES = Object.freeze({
  auth: 'MODEL_UPSTREAM_AUTH_FAILED',
  rateLimited: 'MODEL_UPSTREAM_RATE_LIMITED',
  serverError: 'MODEL_UPSTREAM_5XX',
  rejected: 'MODEL_UPSTREAM_REJECTED',
  invalidResponse: 'MODEL_UPSTREAM_INVALID_RESPONSE',
  aborted: 'MODEL_REQUEST_ABORTED',
  network: 'MODEL_UPSTREAM_NETWORK',
});

@Injectable()
export class ModelGateway {
  private readonly logger = new Logger('ModelGateway');

  /** 防止 Provider 嵌套包装 / 全局 fetch guard 造成的重复计数。 */
  private readonly insideGateway = new AsyncLocalStorage<true>();

  constructor(
    private readonly callLogs: ModelCallLogRepository,
    private readonly quota: ModelQuotaService,
    @Inject(MODEL_GATEWAY_RAW_FETCH) private readonly rawFetch: GatewayFetch,
  ) {}

  /**
   * 生成一个「已绑定 Gateway」的 fetch，供各 Provider 作为 fetchImpl 使用。
   * Provider 仍然只调用 `fetchImpl(url, init)`，不需要知道 Gateway 的存在。
   */
  createFetch(base: ModelGatewayCallContext = {}): GatewayFetch {
    return (input: string, init?: RequestInit) => this.request(input, init, base);
  }

  /** 统一入口：真实上游请求只会从这里发出。 */
  async request(
    input: string,
    init: RequestInit | undefined,
    base: ModelGatewayCallContext = {},
  ): Promise<Response> {
    const cleanInit = stripModelGatewayContext(init);
    if (this.insideGateway.getStore() === true) {
      // 已经在一次 Gateway 调用内部（嵌套包装）：直接透传，不重复记账、不重复扣配额。
      return this.rawFetch(input, cleanInit);
    }
    const callContext = mergeContext(base, readModelGatewayContext(init));
    return this.insideGateway.run(true, () => this.execute(input, cleanInit, callContext));
  }

  private async execute(
    url: string,
    init: RequestInit | undefined,
    context: ModelGatewayCallContext,
  ): Promise<Response> {
    const requestContext = currentModelRequestContext();
    const endpoint = classifyEndpoint(url);
    const bodyInfo = inspectRequestBody(init?.body);
    const subjectKey = resolveQuotaSubjectKey(requestContext);
    const operation = normalizeText(context.operation) ?? endpoint.operation;
    const route = normalizeText(context.route) ?? requestContext?.route ?? '';
    const provider = normalizeText(context.provider) ?? 'unknown';
    const model = normalizeText(context.model) ?? bodyInfo.model ?? '';
    const requestedImages = Math.max(0, Math.floor(context.imageCount ?? bodyInfo.imageCount));

    // 1) 配额原子预检/预留：超限在这里失败，**不会发出上游请求**。
    await this.quota.reserve({ subjectKey, requests: 1, images: requestedImages });

    const startedAt = Date.now();
    let response: Response;
    try {
      response = await this.rawFetch(url, init);
    } catch (error) {
      const errorCode = classifyFetchError(error, init?.signal);
      await this.record({
        operation,
        route,
        provider,
        model,
        status: 'failed',
        latencyMs: Date.now() - startedAt,
        upstreamStatus: null,
        errorCode,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        imageCount: requestedImages,
      });
      // 原样抛出：各 Provider 现有的超时/取消/网络错误语义保持不变。
      throw error;
    }

    let bodyText = '';
    let bodyReadFailed = false;
    try {
      bodyText = typeof response?.text === 'function' ? await response.text() : '';
      if (typeof response?.text !== 'function') bodyReadFailed = true;
    } catch {
      bodyReadFailed = true;
    }

    const status = Number(response?.status ?? 0);
    const ok = response?.ok === true;
    const payload = safeJson(bodyText);
    const usage = ok ? extractUsage(payload) : null;
    const imageCount = resolveImageCount(endpoint.kind, payload, requestedImages);
    let errorCode: string | null = null;
    if (!ok) errorCode = classifyStatus(status);
    else if (bodyReadFailed || payload === null) errorCode = MODEL_UPSTREAM_ERROR_CODES.invalidResponse;

    await this.record({
      operation,
      route,
      provider,
      model,
      status: errorCode === null ? 'success' : 'failed',
      latencyMs: Date.now() - startedAt,
      upstreamStatus: Number.isFinite(status) && status > 0 ? status : null,
      errorCode,
      promptTokens: usage?.promptTokens ?? null,
      completionTokens: usage?.completionTokens ?? null,
      totalTokens: usage?.totalTokens ?? null,
      imageCount,
    });

    if (usage) await this.quota.accumulateTokens({ subjectKey, usage });

    return createResponseLike(
      ok,
      status,
      bodyText,
      response?.headers instanceof Headers ? response.headers : undefined,
    );
  }

  /** 写台账；写失败只告警，不影响已经拿到的模型结果。 */
  private async record(fields: {
    operation: string;
    route: string;
    provider: string;
    model: string;
    status: 'success' | 'failed';
    latencyMs: number;
    upstreamStatus: number | null;
    errorCode: string | null;
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    imageCount: number;
  }): Promise<void> {
    const requestContext = currentModelRequestContext();
    const entry: ModelCallLogEntry = {
      id: createId('mcl'),
      requestId: requestContext?.requestId ?? null,
      userId: requestContext?.userId ?? null,
      sessionId: requestContext?.sessionId ?? null,
      operation: fields.operation.slice(0, 64),
      route: fields.route.slice(0, 128),
      provider: fields.provider.slice(0, 48),
      model: fields.model.slice(0, 64),
      status: fields.status,
      latencyMs: Math.max(0, Math.floor(fields.latencyMs)),
      promptTokens: fields.promptTokens,
      completionTokens: fields.completionTokens,
      totalTokens: fields.totalTokens,
      imageCount: Math.max(0, Math.floor(fields.imageCount)),
      upstreamStatus: fields.upstreamStatus,
      errorCode: fields.errorCode,
      createdAt: new Date(),
    };
    try {
      await this.callLogs.append(entry);
    } catch (error) {
      this.logger.warn(
        `model call log append failed: ${describe(error)} operation=${entry.operation} status=${entry.status}`,
      );
    }
  }
}

function mergeContext(
  base: ModelGatewayCallContext,
  override: ModelGatewayCallContext,
): ModelGatewayCallContext {
  return {
    operation: override.operation ?? base.operation,
    route: override.route ?? base.route,
    provider: override.provider ?? base.provider,
    imageCount: override.imageCount ?? base.imageCount,
    model: override.model ?? base.model,
  };
}

export function classifyEndpoint(url: string): EndpointInfo {
  const path = safePath(url);
  if (path.endsWith('/chat/completions')) return { kind: 'chat', operation: 'chat-completion' };
  if (path.endsWith('/images/generations')) return { kind: 'image_generation', operation: 'image-generation' };
  if (path.endsWith('/images/edits')) return { kind: 'image_edit', operation: 'image-edit' };
  return { kind: 'other', operation: 'model-request' };
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return String(url).split('?')[0].toLowerCase();
  }
}

/** 只读请求体里的 model / 图片数量；绝不保存或打印请求体本身。 */
function inspectRequestBody(body: unknown): RequestBodyInfo {
  if (typeof body === 'string') {
    const payload = safeJson(body);
    if (!payload) return { model: null, imageCount: 0 };
    const model = typeof payload.model === 'string' ? payload.model.trim() : null;
    return { model: model && model.length > 0 ? model : null, imageCount: countRequestImages(payload) };
  }
  if (body && typeof body === 'object' && typeof (body as FormData).get === 'function') {
    const form = body as FormData;
    const rawModel = form.get('model');
    const model = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : null;
    let imageCount = 0;
    try {
      imageCount = form.getAll('image[]').length;
    } catch {
      imageCount = 0;
    }
    return { model, imageCount };
  }
  return { model: null, imageCount: 0 };
}

function countRequestImages(payload: Record<string, unknown>): number {
  const messages = payload.messages;
  if (!Array.isArray(messages)) {
    const n = payload.n;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  let count = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'image_url') count += 1;
    }
  }
  return count;
}

function resolveImageCount(kind: EndpointKind, payload: Record<string, unknown> | null, requested: number): number {
  if (kind === 'chat' || kind === 'other') return requested;
  const data = payload?.data;
  if (Array.isArray(data)) return data.length;
  return requested;
}

/** Token 用量必须来自真实上游响应；没返回就保持 null。 */
function extractUsage(payload: Record<string, unknown> | null): ModelTokenUsage | null {
  const usage = payload?.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const record = usage as Record<string, unknown>;
  const promptTokens = nonNegativeInt(record.prompt_tokens ?? record.input_tokens);
  const completionTokens = nonNegativeInt(record.completion_tokens ?? record.output_tokens);
  const totalTokens = nonNegativeInt(record.total_tokens);
  if (promptTokens === null && completionTokens === null && totalTokens === null) return null;
  const prompt = promptTokens ?? 0;
  const completion = completionTokens ?? 0;
  return { promptTokens: prompt, completionTokens: completion, totalTokens: totalTokens ?? prompt + completion };
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function classifyStatus(status: number): string {
  if (status === 401 || status === 403) return MODEL_UPSTREAM_ERROR_CODES.auth;
  if (status === 429) return MODEL_UPSTREAM_ERROR_CODES.rateLimited;
  if (status >= 500) return MODEL_UPSTREAM_ERROR_CODES.serverError;
  return MODEL_UPSTREAM_ERROR_CODES.rejected;
}

function classifyFetchError(error: unknown, signal: AbortSignal | null | undefined): string {
  const name = (error as { name?: string } | null)?.name ?? '';
  if (name === 'AbortError' || signal?.aborted === true) return MODEL_UPSTREAM_ERROR_CODES.aborted;
  return MODEL_UPSTREAM_ERROR_CODES.network;
}

function safeJson(text: string): Record<string, unknown> | null {
  if (!text || text.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 返回与上游响应形状兼容的对象。
 *
 * 响应体已被 Gateway 读过（为了取 usage / data 数量），这里把同一份文本重新包成
 * 真实 `Response`：ok / status / headers / text() / json() / arrayBuffer() 语义都与原来一致，
 * Provider 侧的解析逻辑不需要任何改动。
 */
function createResponseLike(ok: boolean, status: number, bodyText: string, headers?: Headers): Response {
  if (status >= 200 && status <= 599 && status !== 204 && status !== 205 && status !== 304) {
    try {
      return new Response(bodyText, {
        status,
        ...(headers ? { headers } : {}),
      });
    } catch {
      // 落到下面的最小形状。
    }
  }
  const like = {
    ok,
    status,
    statusText: '',
    headers: new Map<string, string>(),
    bodyUsed: true,
    text: async (): Promise<string> => bodyText,
    json: async (): Promise<unknown> => JSON.parse(bodyText) as unknown,
  };
  return like as unknown as Response;
}

function describe(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? 'Error';
  const message = String((error as { message?: string } | null)?.message ?? '').split('\n')[0] ?? '';
  return `${name}: ${message.slice(0, 120)}`;
}

/** 供测试与自检使用：导出上下文键，避免各处重复 Symbol.for。 */
export { MODEL_GATEWAY_CONTEXT_KEY };
