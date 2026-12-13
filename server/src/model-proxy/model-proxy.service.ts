/**
 * 纯模型代理（供 C5-A2 Electron 云模式使用）。
 *
 * 严格边界：
 * - 只代理**一次** ChatCompletion；不执行本地文件工具、不运行 Composer、不复用
 *   WORKSPACE_RPC_UNAVAILABLE 的云端工具执行入口。
 * - Provider / baseUrl / 模型名 / Key 全部由服务端控制；客户端传入这些字段会被**拒绝**。
 * - 走同一个 ModelGateway、同一套配额与 ModelCallLog。
 * - 失败只返回失败：本接口不存在「回退到本机 Key」的服务端概念。
 * - 错误只返回脱敏稳定错误码，不回传上游响应正文。
 */

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppError } from '../common/http/app-error';
import { ModelGateway } from '../model-gateway/model-gateway.service';
import { MODEL_GATEWAY_ERROR_CODES, ModelGatewayError } from '../model-gateway/model-gateway.types';

export const MODEL_PROXY_CONTRACT_VERSION = 'model-proxy.v1';

export const MODEL_PROXY_ERROR_CODES = Object.freeze({
  invalidRequest: 'MODEL_PROXY_INVALID_REQUEST',
  fieldForbidden: 'MODEL_PROXY_FIELD_FORBIDDEN',
  payloadTooLarge: 'MODEL_PROXY_PAYLOAD_TOO_LARGE',
  notConfigured: 'MODEL_PROXY_NOT_CONFIGURED',
  quotaExceeded: 'MODEL_PROXY_QUOTA_EXCEEDED',
  quotaUnavailable: 'MODEL_PROXY_QUOTA_UNAVAILABLE',
  upstreamAuthFailed: 'MODEL_PROXY_UPSTREAM_AUTH_FAILED',
  upstreamRateLimited: 'MODEL_PROXY_UPSTREAM_RATE_LIMITED',
  upstreamError: 'MODEL_PROXY_UPSTREAM_ERROR',
  upstreamRejected: 'MODEL_PROXY_UPSTREAM_REJECTED',
  upstreamUnavailable: 'MODEL_PROXY_UPSTREAM_UNAVAILABLE',
  upstreamTimeout: 'MODEL_PROXY_UPSTREAM_TIMEOUT',
  responseInvalid: 'MODEL_PROXY_RESPONSE_INVALID',
});

export const MODEL_PROXY_LIMITS = Object.freeze({
  maxMessages: 64,
  maxImageParts: 4,
  maxImageDataUrlChars: 800_000,
  maxTextCharsPerMessage: 20_000,
  maxTextCharsTotal: 64_000,
  maxTools: 32,
  maxToolNameChars: 64,
  maxToolArgumentsChars: 20_000,
  maxTokens: 32_000,
});

/**
 * 消息级字段白名单。
 *
 * C5-A2 要跑多轮工具循环，就必须能把「上一轮 assistant 的 tool_calls」和
 * 「tool 结果消息的 tool_call_id」原样带回来；这些字段既不能丢，也不能让客户端
 * 借机塞任意字段。因此：白名单内的字段做结构校验后原样透传，白名单外一律 400。
 */
const ALLOWED_MESSAGE_FIELDS = Object.freeze(['role', 'content', 'name', 'tool_calls', 'tool_call_id']);

/** 客户端不允许出现的字段（服务端控制项）。 */
const FORBIDDEN_FIELDS = Object.freeze([
  'baseUrl',
  'base_url',
  'apiKey',
  'api_key',
  'key',
  'authorization',
  'Authorization',
  'provider',
  'model',
  'endpoint',
  'url',
  'headers',
]);

const ALLOWED_FIELDS = Object.freeze([
  'messages',
  'tools',
  'tool_choice',
  'response_format',
  'max_tokens',
  'temperature',
]);

const IMAGE_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export interface ModelProxyToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

export interface ModelProxyResponse {
  contractVersion: typeof MODEL_PROXY_CONTRACT_VERSION;
  requestId: string;
  provider: string;
  model: string;
  message: {
    role: 'assistant';
    content: string | null;
    toolCalls?: ModelProxyToolCall[];
  };
  finishReason: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
  truncated: boolean;
}

export interface ModelProxyInput {
  body: unknown;
  requestId: string;
  contentLength?: number;
}

interface NormalizedRequest {
  messages: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  toolChoice?: unknown;
  responseFormat?: { type: 'json_object' | 'text' };
  maxTokens?: number;
  temperature?: number;
  imageCount: number;
}

@Injectable()
export class ModelProxyService {
  constructor(
    private readonly config: ConfigService,
    private readonly gateway: ModelGateway,
  ) {}

  async chat(input: ModelProxyInput): Promise<ModelProxyResponse> {
    const normalized = this.normalize(input.body, input.contentLength);

    const apiKey = this.read('DEEPSEEK_API_KEY');
    if (!apiKey) {
      throw new AppError(503, MODEL_PROXY_ERROR_CODES.notConfigured, '服务端模型未配置。');
    }
    const baseUrl = (this.read('DEEPSEEK_API_BASE_URL') || 'https://api.deepseek.com').replace(/\/+$/, '');
    const model = normalized.imageCount > 0
      ? this.read('DEEPSEEK_VISION_MODEL') || 'deepseek-flash'
      : this.read('DEEPSEEK_MODEL') || 'deepseek-chat';
    const timeoutMs = clampInt(this.read('DEEPSEEK_TIMEOUT_MS'), 1000, 120_000, 30_000);
    const reasoningEffort = this.read('DEEPSEEK_REASONING_EFFORT');

    const upstreamBody: Record<string, unknown> = {
      model,
      messages: normalized.messages,
      temperature: normalized.temperature ?? 0.2,
      stream: false,
      ...(normalized.maxTokens === undefined ? {} : { max_tokens: normalized.maxTokens }),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      ...(normalized.tools && normalized.tools.length > 0
        ? { tools: normalized.tools, tool_choice: normalized.toolChoice ?? 'auto' }
        : {}),
      ...(normalized.responseFormat ? { response_format: { type: normalized.responseFormat.type } } : {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await this.gateway.request(
        `${baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(upstreamBody),
          signal: controller.signal,
        },
        {
          operation: 'model-proxy-chat',
          route: '/api/v1/model-proxy/chat',
          provider: 'deepseek',
          model,
          imageCount: normalized.imageCount,
        },
      );
    } catch (error) {
      if (error instanceof ModelGatewayError) {
        if (error.code === MODEL_GATEWAY_ERROR_CODES.quotaExceeded) {
          throw new AppError(429, MODEL_PROXY_ERROR_CODES.quotaExceeded, '模型调用次数已达上限，请稍后再试。');
        }
        throw new AppError(503, MODEL_PROXY_ERROR_CODES.quotaUnavailable, '模型配额暂时不可用，请稍后重试。');
      }
      const name = (error as { name?: string } | null)?.name ?? '';
      if (name === 'AbortError') {
        throw new AppError(504, MODEL_PROXY_ERROR_CODES.upstreamTimeout, '模型响应超时，请稍后重试。');
      }
      throw new AppError(502, MODEL_PROXY_ERROR_CODES.upstreamUnavailable, '模型暂时不可访问，请稍后重试。');
    } finally {
      clearTimeout(timer);
    }

    const status = Number(response.status ?? 0);
    const raw = await response.text();
    if (response.ok !== true) {
      throw mapUpstreamStatus(status);
    }

    const payload = safeJson(raw);
    const choice = firstChoice(payload);
    if (!choice) throw invalidResponse();
    const message = choice.message;
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw invalidResponse();

    const content = readContent((message as { content?: unknown }).content);
    const toolCalls = readToolCalls((message as { tool_calls?: unknown }).tool_calls);
    if (content.trim().length === 0 && toolCalls.length === 0) throw invalidResponse();

    const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : '';
    return {
      contractVersion: MODEL_PROXY_CONTRACT_VERSION,
      requestId: input.requestId,
      provider: 'deepseek',
      model: typeof payload?.model === 'string' ? payload.model : model,
      message: {
        role: 'assistant',
        content: content.length > 0 ? content : null,
        ...(toolCalls.length === 0 ? {} : { toolCalls }),
      },
      finishReason,
      usage: readUsage(payload),
      truncated: finishReason === 'length',
    };
  }

  private read(key: string): string {
    const value = this.config.get(key);
    const text = value === undefined || value === null ? '' : String(value).trim();
    return text || String(process.env[key] ?? '').trim();
  }

  private normalize(body: unknown, contentLength?: number): NormalizedRequest {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, '请求体必须是 JSON 对象。');
    }
    const record = body as Record<string, unknown>;

    for (const field of FORBIDDEN_FIELDS) {
      if (field in record) {
        throw new AppError(
          400,
          MODEL_PROXY_ERROR_CODES.fieldForbidden,
          `字段 ${field} 由服务端控制，客户端不得传入。`,
        );
      }
    }
    for (const key of Object.keys(record)) {
      if (!ALLOWED_FIELDS.includes(key)) {
        throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, `不支持的字段：${key}`);
      }
    }

    const serialized = JSON.stringify(record);
    const bytes = Math.max(contentLength ?? 0, Buffer.byteLength(serialized, 'utf8'));
    const maxBytes = readMaxBodyBytes();
    if (bytes > maxBytes) {
      throw new AppError(
        413,
        MODEL_PROXY_ERROR_CODES.payloadTooLarge,
        `请求体超过上限（${maxBytes} 字节）。`,
      );
    }

    const messages = record.messages;
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > MODEL_PROXY_LIMITS.maxMessages) {
      throw new AppError(
        400,
        MODEL_PROXY_ERROR_CODES.invalidRequest,
        `messages 必须是 1–${MODEL_PROXY_LIMITS.maxMessages} 条消息。`,
      );
    }

    let imageCount = 0;
    let totalTextChars = 0;
    const normalizedMessages: Array<Record<string, unknown>> = [];
    for (const message of messages) {
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'messages 元素必须是对象。');
      }
      const entry = message as Record<string, unknown>;
      for (const key of Object.keys(entry)) {
        if (!ALLOWED_MESSAGE_FIELDS.includes(key)) {
          throw new AppError(
            400,
            MODEL_PROXY_ERROR_CODES.invalidRequest,
            `messages 元素含不支持的字段：${key}`,
          );
        }
      }
      const role = entry.role;
      if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') {
        throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'messages.role 不在白名单内。');
      }

      // 多轮工具循环必须能原样带回：assistant.tool_calls 与 tool.tool_call_id。
      const name = entry.name === undefined ? null : normalizeOptionalName(entry.name);
      const toolCalls = entry.tool_calls === undefined ? null : normalizeAssistantToolCalls(entry.tool_calls);
      const toolCallId = entry.tool_call_id === undefined ? null : normalizeToolCallId(entry.tool_call_id);

      if (role === 'tool' && toolCallId === null) {
        throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tool 消息必须带 tool_call_id。');
      }
      if (role !== 'tool' && toolCallId !== null) {
        throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, '只有 tool 消息可以带 tool_call_id。');
      }
      if (role !== 'assistant' && toolCalls !== null) {
        throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, '只有 assistant 消息可以带 tool_calls。');
      }

      const content = entry.content;
      let normalizedContent: unknown;
      if (content === null) {
        if (toolCalls === null) {
          throw new AppError(
            400,
            MODEL_PROXY_ERROR_CODES.invalidRequest,
            'content 为 null 时必须带 tool_calls。',
          );
        }
        normalizedContent = null;
      } else if (typeof content === 'string') {
        const chars = Array.from(content).length;
        if (chars > MODEL_PROXY_LIMITS.maxTextCharsPerMessage || totalTextChars + chars > MODEL_PROXY_LIMITS.maxTextCharsTotal) {
          throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, '消息文本超过长度上限。');
        }
        totalTextChars += chars;
        normalizedContent = content;
      } else if (Array.isArray(content) && content.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        for (const part of content) {
          if (!part || typeof part !== 'object' || Array.isArray(part)) {
            throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'content 片段必须是对象。');
          }
          const typed = part as Record<string, unknown>;
          if (typed.type === 'text') {
            const text = typeof typed.text === 'string' ? typed.text : '';
            if (!text.trim()) {
              throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, '文本片段不能为空。');
            }
            const chars = Array.from(text).length;
            if (chars > MODEL_PROXY_LIMITS.maxTextCharsPerMessage || totalTextChars + chars > MODEL_PROXY_LIMITS.maxTextCharsTotal) {
              throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, '消息文本超过长度上限。');
            }
            totalTextChars += chars;
            parts.push({ type: 'text', text });
            continue;
          }
          if (typed.type === 'image_url') {
            const url = (typed.image_url as { url?: unknown } | undefined)?.url;
            if (typeof url !== 'string' || !IMAGE_DATA_URL_PATTERN.test(url)) {
              throw new AppError(
                400,
                MODEL_PROXY_ERROR_CODES.invalidRequest,
                '图片必须是 PNG/JPEG/WebP 的内联 data URL。',
              );
            }
            if (url.length > MODEL_PROXY_LIMITS.maxImageDataUrlChars) {
              throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, '图片 data URL 超过长度上限。');
            }
            imageCount += 1;
            if (imageCount > MODEL_PROXY_LIMITS.maxImageParts) {
              throw new AppError(
                400,
                MODEL_PROXY_ERROR_CODES.invalidRequest,
                `图片数量超过上限（${MODEL_PROXY_LIMITS.maxImageParts}）。`,
              );
            }
            parts.push({ type: 'image_url', image_url: { url } });
            continue;
          }
          throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'content 片段类型不支持。');
        }
        normalizedContent = parts;
      } else {
        throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'messages.content 必须是字符串或片段数组。');
      }

      normalizedMessages.push({
        role,
        content: normalizedContent,
        ...(name === null ? {} : { name }),
        ...(toolCalls === null ? {} : { tool_calls: toolCalls }),
        ...(toolCallId === null ? {} : { tool_call_id: toolCallId }),
      });
    }

    const result: NormalizedRequest = { messages: normalizedMessages, imageCount };

    if (record.tools !== undefined) {
      result.tools = normalizeTools(record.tools);
    }
    if (record.tool_choice !== undefined) {
      result.toolChoice = normalizeToolChoice(record.tool_choice);
    }
    if (record.response_format !== undefined) {
      result.responseFormat = normalizeResponseFormat(record.response_format);
    }
    if (record.max_tokens !== undefined) {
      const maxTokens = Number(record.max_tokens);
      if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > MODEL_PROXY_LIMITS.maxTokens) {
        throw new AppError(
          400,
          MODEL_PROXY_ERROR_CODES.invalidRequest,
          `max_tokens 必须是 1–${MODEL_PROXY_LIMITS.maxTokens} 的整数。`,
        );
      }
      result.maxTokens = maxTokens;
    }
    if (record.temperature !== undefined) {
      const temperature = Number(record.temperature);
      if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
        throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'temperature 必须是 0–2 的数值。');
      }
      result.temperature = temperature;
    }

    return result;
  }
}

export function readMaxBodyBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MODEL_PROXY_MAX_BODY_BYTES;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 65_536 || parsed > 8 * 1024 * 1024) return 2 * 1024 * 1024;
  return parsed;
}

function normalizeOptionalName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(value)) {
    throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'messages.name 格式非法。');
  }
  return value;
}

function normalizeToolCallId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(value)) {
    throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'messages.tool_call_id 格式非法。');
  }
  return value;
}

/**
 * assistant 消息里回传的 tool_calls（上一轮模型要求调用的工具）。
 * 结构与响应侧解析结果一致，只做结构校验，不改写参数内容。
 */
function normalizeAssistantToolCalls(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0 || value.length > MODEL_PROXY_LIMITS.maxTools) {
    throw new AppError(
      400,
      MODEL_PROXY_ERROR_CODES.invalidRequest,
      `tool_calls 必须是 1–${MODEL_PROXY_LIMITS.maxTools} 个调用。`,
    );
  }
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tool_calls 元素必须是对象。');
    }
    const entry = item as Record<string, unknown>;
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(id)) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tool_calls[].id 格式非法。');
    }
    if (entry.type !== undefined && entry.type !== 'function') {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tool_calls[].type 必须是 function。');
    }
    const fn = entry.function;
    if (!fn || typeof fn !== 'object' || Array.isArray(fn)) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tool_calls[].function 必须是对象。');
    }
    const record = fn as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tool_calls[].function.name 格式非法。');
    }
    const args = record.arguments;
    if (typeof args !== 'string') {
      throw new AppError(
        400,
        MODEL_PROXY_ERROR_CODES.invalidRequest,
        'tool_calls[].function.arguments 必须是字符串。',
      );
    }
    if (args.length > MODEL_PROXY_LIMITS.maxToolArgumentsChars) {
      throw new AppError(
        400,
        MODEL_PROXY_ERROR_CODES.invalidRequest,
        'tool_calls[].function.arguments 超过长度上限。',
      );
    }
    return { id, type: 'function', function: { name, arguments: args } };
  });
}

function normalizeTools(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0 || value.length > MODEL_PROXY_LIMITS.maxTools) {
    throw new AppError(
      400,
      MODEL_PROXY_ERROR_CODES.invalidRequest,
      `tools 必须是 1–${MODEL_PROXY_LIMITS.maxTools} 个工具。`,
    );
  }
  return value.map((tool) => {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tools 元素必须是对象。');
    }
    const entry = tool as Record<string, unknown>;
    if (entry.type !== 'function') {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tools[].type 必须是 function。');
    }
    const fn = entry.function;
    if (!fn || typeof fn !== 'object' || Array.isArray(fn)) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tools[].function 必须是对象。');
    }
    const record = fn as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tools[].function.name 格式非法。');
    }
    const parameters = record.parameters;
    if (parameters !== undefined && (!parameters || typeof parameters !== 'object' || Array.isArray(parameters))) {
      throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tools[].function.parameters 必须是对象。');
    }
    return {
      type: 'function',
      function: {
        name,
        ...(typeof record.description === 'string' ? { description: record.description.slice(0, 1024) } : {}),
        ...(parameters === undefined ? {} : { parameters }),
      },
    };
  });
}

function normalizeToolChoice(value: unknown): unknown {
  if (value === 'auto' || value === 'none' || value === 'required') return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entry = value as Record<string, unknown>;
    const fn = entry.function as { name?: unknown } | undefined;
    if (entry.type === 'function' && fn && typeof fn.name === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(fn.name)) {
      return { type: 'function', function: { name: fn.name } };
    }
  }
  throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'tool_choice 取值非法。');
}

function normalizeResponseFormat(value: unknown): { type: 'json_object' | 'text' } {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const type = (value as { type?: unknown }).type;
    if (type === 'json_object' || type === 'text') return { type };
  }
  throw new AppError(400, MODEL_PROXY_ERROR_CODES.invalidRequest, 'response_format 取值非法。');
}

function mapUpstreamStatus(status: number): AppError {
  if (status === 401 || status === 403) {
    return new AppError(502, MODEL_PROXY_ERROR_CODES.upstreamAuthFailed, '模型鉴权失败，请检查服务端模型配置。');
  }
  if (status === 429) {
    return new AppError(503, MODEL_PROXY_ERROR_CODES.upstreamRateLimited, '模型请求过于频繁，请稍后重试。');
  }
  if (status >= 500) {
    return new AppError(502, MODEL_PROXY_ERROR_CODES.upstreamError, '模型服务暂时不可用，请稍后重试。');
  }
  return new AppError(502, MODEL_PROXY_ERROR_CODES.upstreamRejected, '模型未接受这次请求，请稍后重试。');
}

function invalidResponse(): AppError {
  return new AppError(502, MODEL_PROXY_ERROR_CODES.responseInvalid, '模型返回内容无法识别，请稍后重试。');
}

function safeJson(text: string): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function firstChoice(payload: Record<string, unknown> | null): Record<string, unknown> | null {
  const choices = payload?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  return first && typeof first === 'object' && !Array.isArray(first) ? (first as Record<string, unknown>) : null;
}

function readContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((item) => (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
      ? (item as { text: string }).text
      : ''))
    .join('');
}

function readToolCalls(value: unknown): ModelProxyToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: ModelProxyToolCall[] = [];
  value.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const entry = item as Record<string, unknown>;
    const fn = entry.function;
    if (!fn || typeof fn !== 'object' || Array.isArray(fn)) return;
    const record = fn as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!name) return;
    let argumentsText = '{}';
    if (typeof record.arguments === 'string') argumentsText = record.arguments;
    else if (record.arguments && typeof record.arguments === 'object') {
      try {
        argumentsText = JSON.stringify(record.arguments);
      } catch {
        argumentsText = '{}';
      }
    }
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `call_${index + 1}`;
    calls.push({ id, name, argumentsText });
  });
  return calls;
}

function readUsage(payload: Record<string, unknown> | null): ModelProxyResponse['usage'] {
  const usage = payload?.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const record = usage as Record<string, unknown>;
  const promptTokens = nonNegativeInt(record.prompt_tokens);
  const completionTokens = nonNegativeInt(record.completion_tokens);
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

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}
