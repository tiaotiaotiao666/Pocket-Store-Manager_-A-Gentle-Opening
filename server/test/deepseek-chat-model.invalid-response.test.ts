import { describe, expect, it } from 'vitest';

import {
  DeepseekChatModel,
  type DeepseekChatSettings,
  type DeepseekResponseInvalidReason,
} from '../src/agent/runtime/adapters/deepseek-chat-model';
import { AgentAbortedError, AgentModelError } from '../src/agent/runtime/runtime.errors';
import type { AgentLogEvent, ChatCompletionRequest, RuntimeFetch } from '../src/agent/runtime';
import { createModelCallScheduler } from '../src/agent/model-scheduler';

/**
 * 「模型响应不可用」失败分类与日志字段的定向测试。
 *
 * 目标：
 * - 6 类 reason 各自命中，且都抛既有的 DEEPSEEK_RESPONSE_INVALID（错误码/message 不变）；
 * - 每条日志都含实际使用的 model、HTTP status、responseBytes、白名单 reason；
 * - 结构允许时补记 finishReason 与 promptTokens/completionTokens；
 * - 日志只含白名单字段：不出现响应正文、base64、prompt、工具参数、异常堆栈。
 */

const SETTINGS: DeepseekChatSettings = {
  baseUrl: 'https://api.deepseek.test',
  apiKey: 'test-placeholder-key',
  model: 'deepseek-chat-test',
  visionModel: 'deepseek-vision-test',
  timeoutMs: 5_000,
  maxTokens: 1_200,
  temperature: 0.2,
  reasoningEffort: '',
};

const INVALID_MESSAGE = 'DeepSeek 返回内容无法识别，请稍后重试。';
const IMAGE_URL = 'data:image/png;base64,QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';

const TEXT_REQUEST: ChatCompletionRequest = {
  messages: [{ role: 'user', content: '把首页文案改短一点' }],
};

const IMAGE_REQUEST: ChatCompletionRequest = {
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: '按这张参考图重构首页' },
        { type: 'image_url', imageUrl: { url: IMAGE_URL } },
      ],
    },
  ],
};

/** 白名单之外的键一律视为泄漏（正文/base64/prompt/工具参数/堆栈）。 */
const ALLOWED_LOG_KEYS = [
  'event',
  'level',
  'model',
  'phase',
  'status',
  'responseBytes',
  'reason',
  'latencyMs',
  'finishReason',
  'promptTokens',
  'completionTokens',
];

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

interface StubOptions {
  status?: number;
  bodyText?: string;
  /** 模拟 response.text() 抛错（响应体读失败）。 */
  readError?: Error;
  bodyDelayMs?: number;
  /** 模拟 fetch 本身失败（网络/超时）。 */
  fetchError?: Error;
}

function stubFetch(options: StubOptions, captured?: CapturedRequest): RuntimeFetch {
  return async (input, init) => {
    if (captured) {
      captured.url = input;
      captured.body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    }
    if (options.fetchError) throw options.fetchError;
    const status = options.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => {
        if (options.bodyDelayMs !== undefined) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, options.bodyDelayMs);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new DOMException('cancelled', 'AbortError'));
            }, { once: true });
          });
        }
        if (options.readError) throw options.readError;
        return options.bodyText ?? '';
      },
    } as unknown as Response;
  };
}

function makeModel(fetchImpl: RuntimeFetch, logs: AgentLogEvent[]): DeepseekChatModel {
  return new DeepseekChatModel({
    fetch: fetchImpl,
    settings: SETTINGS,
    logger: { log: (event) => logs.push(event) },
    // 独立调度器：不碰进程级令牌目录，只验证适配器自身行为。
    scheduler: createModelCallScheduler({ maxConcurrent: 3, globalTokens: false }),
  });
}

async function runInvalidResponse(
  options: StubOptions,
  request: ChatCompletionRequest = TEXT_REQUEST,
): Promise<{ log: AgentLogEvent; captured: CapturedRequest; logs: AgentLogEvent[] }> {
  const logs: AgentLogEvent[] = [];
  const captured: CapturedRequest = { url: '', body: {} };
  const model = makeModel(stubFetch(options, captured), logs);

  let caught: unknown = null;
  try {
    await model.complete(request);
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(AgentModelError);
  const agentError = caught as AgentModelError;
  // 错误码集合与 message 保持原样。
  expect(agentError.code).toBe('DEEPSEEK_RESPONSE_INVALID');
  expect(agentError.message).toBe(INVALID_MESSAGE);
  expect(agentError.retryable).toBe(true);

  const invalidLogs = logs.filter((event) => event.event === 'deepseek_response_invalid');
  expect(invalidLogs).toHaveLength(1);
  expect(logs).toHaveLength(1);
  return { log: invalidLogs[0], captured, logs };
}

function bodyObject(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

describe('deepseek_response_invalid：6 类失败原因', () => {
  it('单次请求超时覆盖响应正文读取', async () => {
    const logs: AgentLogEvent[] = [];
    const model = makeModel(stubFetch({
      bodyDelayMs: 40,
      bodyText: bodyObject({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    }), logs);
    let caught: unknown;
    try {
      await model.complete(TEXT_REQUEST, { timeoutMs: 10 });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AgentModelError);
    expect((caught as AgentModelError).code).toBe('DEEPSEEK_TIMEOUT');
    expect(logs[0]).toMatchObject({
      event: 'deepseek_request_failed',
      cause: 'timeout',
      phase: 'response_body',
    });
  });

  it('模型默认超时由本次 code-turn 预算覆盖', async () => {
    const logs: AgentLogEvent[] = [];
    const model = makeModel(stubFetch({
      bodyDelayMs: 40,
      bodyText: bodyObject({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    }), logs);

    await expect(model.complete(TEXT_REQUEST, { timeoutMs: 120 })).resolves.toMatchObject({
      message: { content: 'ok' },
    });
  });

  it('调用方取消在读取响应正文期间仍能中止请求', async () => {
    const logs: AgentLogEvent[] = [];
    const model = makeModel(stubFetch({
      bodyDelayMs: 40,
      bodyText: bodyObject({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    }), logs);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);

    let caught: unknown;
    try {
      await model.complete(TEXT_REQUEST, { signal: controller.signal });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AgentAbortedError);
    expect(logs).toHaveLength(0);
  });

  it('body_read_failed：响应体读失败，responseBytes 记 0', async () => {
    const { log, captured } = await runInvalidResponse({
      readError: new Error('upstream socket hang up: private-body'),
    });

    expect(log).toMatchObject({
      event: 'deepseek_response_invalid',
      level: 'warn',
      model: 'deepseek-chat-test',
      status: 200,
      responseBytes: 0,
      reason: 'body_read_failed',
    });
    expect(typeof log.latencyMs).toBe('number');
    expect(log.latencyMs as number).toBeGreaterThanOrEqual(0);
    // 结构不可用时不补记 finishReason / usage。
    expect(log).not.toHaveProperty('finishReason');
    expect(log).not.toHaveProperty('promptTokens');
    expect(captured.body.model).toBe('deepseek-chat-test');
  });

  it.each(['', '   ', '\n\t '])('body_empty：响应体为空（%j）', async (bodyText) => {
    const { log } = await runInvalidResponse({ bodyText });

    expect(log).toMatchObject({
      model: 'deepseek-chat-test',
      status: 200,
      responseBytes: Buffer.byteLength(bodyText, 'utf8'),
      reason: 'body_empty',
    });
    expect(log).not.toHaveProperty('finishReason');
  });

  it('invalid_json：非法 JSON 按 invalid_json 记，responseBytes 为真实字节数', async () => {
    const bodyText = '<html>upstream-private-body 网关错误</html>';
    const { log } = await runInvalidResponse({ bodyText });

    expect(log).toMatchObject({
      model: 'deepseek-chat-test',
      status: 200,
      responseBytes: Buffer.byteLength(bodyText, 'utf8'),
      reason: 'invalid_json',
    });
    expect(log.responseBytes as number).toBeGreaterThan(0);
    expect(JSON.stringify(log)).not.toContain('upstream-private-body');
  });

  it('choices_missing：缺 choices 时仍按结构记 usage（无 finishReason）', async () => {
    const bodyText = bodyObject({
      model: 'deepseek-chat',
      usage: { prompt_tokens: 11, completion_tokens: 0, total_tokens: 11 },
    });
    const { log } = await runInvalidResponse({ bodyText });

    expect(log).toMatchObject({
      model: 'deepseek-chat-test',
      status: 200,
      responseBytes: Buffer.byteLength(bodyText, 'utf8'),
      reason: 'choices_missing',
      promptTokens: 11,
      completionTokens: 0,
    });
    expect(log).not.toHaveProperty('finishReason');
  });

  it('choices_missing：连 usage 都没有时只记基础字段', async () => {
    const bodyText = bodyObject({ model: 'deepseek-chat' });
    const { log } = await runInvalidResponse({ bodyText });

    expect(log).toMatchObject({ reason: 'choices_missing', responseBytes: Buffer.byteLength(bodyText, 'utf8') });
    expect(log).not.toHaveProperty('promptTokens');
    expect(log).not.toHaveProperty('finishReason');
  });

  it('message_missing：choice 存在但没有 message，记 finishReason 与 tokens', async () => {
    const bodyText = bodyObject({
      choices: [{ finish_reason: 'stop' }],
      usage: { prompt_tokens: 21, completion_tokens: 3, total_tokens: 24 },
    });
    const { log } = await runInvalidResponse({ bodyText });

    expect(log).toMatchObject({
      model: 'deepseek-chat-test',
      status: 200,
      responseBytes: Buffer.byteLength(bodyText, 'utf8'),
      reason: 'message_missing',
      finishReason: 'stop',
      promptTokens: 21,
      completionTokens: 3,
    });
  });

  it.each([
    { label: '空白 content', message: { content: '   ' } },
    { label: 'content 为 null 且无工具调用', message: { content: null } },
    { label: 'content 缺失', message: {} },
  ])('empty_message：$label', async ({ message }) => {
    const bodyText = bodyObject({
      choices: [{ message, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 },
    });
    const { log } = await runInvalidResponse({ bodyText });

    expect(log).toMatchObject({
      model: 'deepseek-chat-test',
      status: 200,
      responseBytes: Buffer.byteLength(bodyText, 'utf8'),
      reason: 'empty_message',
      finishReason: 'stop',
      promptTokens: 5,
      completionTokens: 0,
    });
  });

  it('reason 收敛为 6 个字面量：每次只出现一个白名单值', async () => {
    const expected: DeepseekResponseInvalidReason[] = [
      'body_read_failed',
      'body_empty',
      'invalid_json',
      'choices_missing',
      'message_missing',
      'empty_message',
    ];
    const cases: StubOptions[] = [
      { readError: new Error('boom') },
      { bodyText: '' },
      { bodyText: 'not-json' },
      { bodyText: bodyObject({}) },
      { bodyText: bodyObject({ choices: [{ finish_reason: 'stop' }] }) },
      { bodyText: bodyObject({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }) },
    ];

    const seen: string[] = [];
    for (const options of cases) {
      const { log } = await runInvalidResponse(options);
      seen.push(String(log.reason));
    }
    expect(seen).toEqual(expected);
  });
});

describe('deepseek_response_invalid：实际使用的 model', () => {
  it('有图请求记 visionModel（而不是 settings.model）', async () => {
    const { log, captured } = await runInvalidResponse({ bodyText: 'not-json' }, IMAGE_REQUEST);

    expect(captured.body.model).toBe('deepseek-vision-test');
    expect(log).toMatchObject({ model: 'deepseek-vision-test', reason: 'invalid_json' });
  });

  it('无图请求记 settings.model', async () => {
    const { log, captured } = await runInvalidResponse({ bodyText: 'not-json' }, TEXT_REQUEST);

    expect(captured.body.model).toBe('deepseek-chat-test');
    expect(log.model).toBe('deepseek-chat-test');
  });

  it('deepseek_upstream_error 也记实际 model（有图 = visionModel）', async () => {
    const logs: AgentLogEvent[] = [];
    const model = makeModel(stubFetch({ status: 503, bodyText: 'gateway down' }), logs);

    let caught: unknown = null;
    try {
      await model.complete(IMAGE_REQUEST);
    } catch (error) {
      caught = error;
    }

    expect((caught as AgentModelError).code).toBe('DEEPSEEK_UPSTREAM_ERROR');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: 'deepseek_upstream_error',
      level: 'warn',
      model: 'deepseek-vision-test',
      status: 503,
    });
  });

  it('deepseek_request_failed 也记实际 model（有图 = visionModel）', async () => {
    const logs: AgentLogEvent[] = [];
    const model = makeModel(stubFetch({ fetchError: new Error('ECONNRESET') }), logs);

    let caught: unknown = null;
    try {
      await model.complete(IMAGE_REQUEST);
    } catch (error) {
      caught = error;
    }

    expect((caught as AgentModelError).code).toBe('DEEPSEEK_UNAVAILABLE');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: 'deepseek_request_failed',
      level: 'warn',
      model: 'deepseek-vision-test',
      cause: 'network',
    });
  });
});

describe('deepseek_response_invalid：日志不含正文 / base64 / prompt / 工具参数 / 堆栈', () => {
  const SECRET_TEXT = 'upstream-secret-answer-that-must-not-be-logged';
  const SECRET_PROMPT = '门店内部促销底价 39.9 元';
  const SECRET_TOOL_ARGS = '{"storeId":"secret-store-id"}';

  it.each([
    {
      label: '非法 JSON 里的正文',
      options: { bodyText: bodyObject({ echo: SECRET_TEXT, trace: 'at private/stack.ts:9:9' }) },
    },
    {
      label: '缺 choices 的正文',
      options: { bodyText: bodyObject({ echo: SECRET_TEXT }) },
    },
    {
      label: '有 message 但内容为空',
      options: {
        bodyText: bodyObject({ choices: [{ message: { content: '', echo: SECRET_TEXT }, finish_reason: 'stop' }] }),
      },
    },
    {
      label: '响应体读失败',
      options: { readError: new Error(SECRET_TEXT) },
    },
  ])('$label 的日志只含白名单字段', async ({ options }) => {
    const request: ChatCompletionRequest = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: SECRET_PROMPT },
            { type: 'image_url', imageUrl: { url: IMAGE_URL } },
          ],
        },
        {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'call_1', name: 'get_store_draft', argumentsText: SECRET_TOOL_ARGS }],
        },
        { role: 'tool', toolCallId: 'call_1', content: '{"ok":true}' },
      ],
      tools: [
        {
          name: 'get_store_draft',
          description: '读取门店草稿',
          parameters: { type: 'object', properties: {} },
        },
      ],
    };

    const { logs } = await runInvalidResponse(options, request);
    const serialized = JSON.stringify(logs);

    for (const key of Object.keys(logs[0])) {
      expect(ALLOWED_LOG_KEYS).toContain(key);
    }
    expect(serialized).not.toContain(SECRET_TEXT);
    expect(serialized).not.toContain(SECRET_PROMPT);
    expect(serialized).not.toContain(SECRET_TOOL_ARGS);
    expect(serialized).not.toContain('QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=');
    expect(serialized).not.toContain('base64,');
    expect(serialized).not.toContain('stack');
    expect(serialized).not.toContain('test-placeholder-key');
  });
});

describe('回归：成功路径与截断语义不变', () => {
  it('正常响应仍只记 deepseek_chat_ok，且不产生 deepseek_response_invalid', async () => {
    const logs: AgentLogEvent[] = [];
    const model = makeModel(
      stubFetch({
        bodyText: bodyObject({
          model: 'deepseek-chat',
          choices: [{ message: { content: '好的。' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        }),
      }),
      logs,
    );

    const result = await model.complete(TEXT_REQUEST);

    expect(result).toMatchObject({ finishReason: 'stop', truncated: false, latencyMs: expect.any(Number) });
    expect(result.message.content).toBe('好的。');
    expect(result.usage).toEqual({ promptTokens: 7, completionTokens: 2, totalTokens: 9 });
    expect(logs.map((event) => event.event)).toEqual(['deepseek_chat_ok']);
  });

  it('只有 tool_calls、content 为 null 的响应仍算成功', async () => {
    const logs: AgentLogEvent[] = [];
    const model = makeModel(
      stubFetch({
        bodyText: bodyObject({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_store_draft', arguments: '{}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
      }),
      logs,
    );

    const result = await model.complete(TEXT_REQUEST);

    expect(result.message.content).toBeNull();
    expect(result.message.toolCalls).toHaveLength(1);
    expect(result.truncated).toBe(false);
    expect(logs.map((event) => event.event)).toEqual(['deepseek_chat_ok']);
  });

  it('finish_reason=length 仍标记 truncated，不解析残片', async () => {
    const logs: AgentLogEvent[] = [];
    const model = makeModel(
      stubFetch({
        bodyText: bodyObject({ choices: [{ message: { content: '{"pages": [' }, finish_reason: 'length' }] }),
      }),
      logs,
    );

    const result = await model.complete(TEXT_REQUEST);

    expect(result.finishReason).toBe('length');
    expect(result.truncated).toBe(true);
    expect(result.message.content).toBe('{"pages": [');
  });
});
