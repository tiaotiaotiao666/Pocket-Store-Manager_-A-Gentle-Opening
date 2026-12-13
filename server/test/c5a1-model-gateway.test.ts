import { describe, expect, it, vi } from 'vitest';
import { ModelGateway, MODEL_UPSTREAM_ERROR_CODES } from '../src/model-gateway/model-gateway.service';
import { MODEL_GATEWAY_CONTEXT_KEY } from '../src/model-gateway/model-gateway.tokens';
import { withModelGatewayContext } from '../src/model-gateway/model-gateway.types';
import { runWithModelRequestContext } from '../src/model-gateway/model-request-context';
import type { ModelCallLogEntry } from '../src/model-gateway/model-gateway.types';
import type { ModelCallLogRepository } from '../src/model-gateway/model-call-log.repository';
import type { ModelQuotaService } from '../src/model-gateway/model-quota.service';

/**
 * C5-A1：ModelGateway 行为测试。
 *
 * 这里注入的是 **Gateway 的 raw fetch**（等价于生产里的 globalThis.fetch），
 * 也就是所有请求都真实经过 Gateway 的记账与配额逻辑；没有绕过 Gateway。
 */

type RawFetch = (input: string, init?: RequestInit) => Promise<Response>;

function createHarness(rawFetch: RawFetch) {
  const entries: ModelCallLogEntry[] = [];
  const reserve = vi.fn(async () => undefined);
  const accumulateTokens = vi.fn(async () => undefined);
  const callLogs = { append: async (entry: ModelCallLogEntry) => void entries.push(entry) };
  const quota = { reserve, accumulateTokens };
  const gateway = new ModelGateway(
    callLogs as unknown as ModelCallLogRepository,
    quota as unknown as ModelQuotaService,
    rawFetch,
  );
  return { gateway, entries, reserve, accumulateTokens };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function chatPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'deepseek-chat',
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    ...extra,
  };
}

describe('ModelGateway：文本 / 视觉 / 生图', () => {
  it('文本成功：写一条 success 台账，token 来自上游真实 usage', async () => {
    const rawFetch = vi.fn<RawFetch>(async () =>
      jsonResponse(chatPayload({ usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })),
    );
    const { gateway, entries, reserve, accumulateTokens } = createHarness(rawFetch);

    const response = await gateway.request(
      'https://api.deepseek.com/chat/completions',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer sk-secret-do-not-log' },
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: '隐私原文' }] }),
      },
      { operation: 'agent-chat', provider: 'deepseek' },
    );

    expect(response.ok).toBe(true);
    expect(await response.text()).toContain('choices');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      operation: 'agent-chat',
      provider: 'deepseek',
      model: 'deepseek-chat',
      status: 'success',
      promptTokens: 11,
      completionTokens: 7,
      totalTokens: 18,
      imageCount: 0,
      errorCode: null,
    });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(accumulateTokens).toHaveBeenCalledTimes(1);
  });

  it('视觉成功：imageCount 记录真实图片片段数', async () => {
    const rawFetch = vi.fn<RawFetch>(async () => jsonResponse(chatPayload()));
    const { gateway, entries } = createHarness(rawFetch);

    await gateway.request('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'deepseek-flash',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看图' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
            ],
          },
        ],
      }),
    });

    expect(entries).toHaveLength(1);
    expect(entries[0].imageCount).toBe(2);
    expect(entries[0].model).toBe('deepseek-flash');
  });

  it('生图成功：imageCount 取上游 data 条数', async () => {
    const rawFetch = vi.fn<RawFetch>(async () =>
      jsonResponse({ data: [{ b64_json: 'AAA' }, { b64_json: 'BBB' }] }),
    );
    const { gateway, entries } = createHarness(rawFetch);

    await gateway.request(
      'https://images.example.test/v1/images/generations',
      { method: 'POST', body: JSON.stringify({ model: 'gpt-image-2.6', prompt: '海报', n: 1 }) },
      { operation: 'poster-image', provider: 'test-poster-provider' },
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ operation: 'poster-image', status: 'success', imageCount: 2 });
  });

  it('上游没有返回 usage 时 token 保持 NULL（不估算）', async () => {
    const rawFetch = vi.fn<RawFetch>(async () => jsonResponse(chatPayload()));
    const { gateway, entries, accumulateTokens } = createHarness(rawFetch);

    await gateway.request('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    });

    expect(entries[0].promptTokens).toBeNull();
    expect(entries[0].completionTokens).toBeNull();
    expect(entries[0].totalTokens).toBeNull();
    expect(accumulateTokens).not.toHaveBeenCalled();
  });
});

describe('ModelGateway：失败与脱敏', () => {
  const cases: Array<{ status: number; code: string }> = [
    { status: 401, code: MODEL_UPSTREAM_ERROR_CODES.auth },
    { status: 403, code: MODEL_UPSTREAM_ERROR_CODES.auth },
    { status: 429, code: MODEL_UPSTREAM_ERROR_CODES.rateLimited },
    { status: 500, code: MODEL_UPSTREAM_ERROR_CODES.serverError },
    { status: 503, code: MODEL_UPSTREAM_ERROR_CODES.serverError },
  ];

  for (const item of cases) {
    it(`上游 ${item.status}：失败也落台账，错误码脱敏`, async () => {
      const rawFetch = vi.fn<RawFetch>(async () =>
        jsonResponse({ error: { message: 'upstream secret body' } }, item.status),
      );
      const { gateway, entries } = createHarness(rawFetch);

      const response = await gateway.request('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
      });

      expect(response.ok).toBe(false);
      expect(response.status).toBe(item.status);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ status: 'failed', upstreamStatus: item.status, errorCode: item.code });
      expect(JSON.stringify(entries[0])).not.toContain('upstream secret body');
    });
  }

  it('超时/取消：记 MODEL_REQUEST_ABORTED 并原样抛出（不改变既有错误语义）', async () => {
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const rawFetch = vi.fn<RawFetch>(async () => {
      throw abortError;
    });
    const { gateway, entries } = createHarness(rawFetch);

    await expect(
      gateway.request('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
      }),
    ).rejects.toBe(abortError);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: 'failed', errorCode: MODEL_UPSTREAM_ERROR_CODES.aborted });
  });

  it('网络错误：记 MODEL_UPSTREAM_NETWORK', async () => {
    const rawFetch = vi.fn<RawFetch>(async () => {
      throw new TypeError('fetch failed');
    });
    const { gateway, entries } = createHarness(rawFetch);

    await expect(
      gateway.request('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(entries[0].errorCode).toBe(MODEL_UPSTREAM_ERROR_CODES.network);
  });

  it('ok 但正文不是 JSON：记 MODEL_UPSTREAM_INVALID_RESPONSE', async () => {
    const rawFetch = vi.fn<RawFetch>(async () => new Response('<html>502</html>', { status: 200 }));
    const { gateway, entries } = createHarness(rawFetch);

    await gateway.request('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' });
    expect(entries[0]).toMatchObject({ status: 'failed', errorCode: MODEL_UPSTREAM_ERROR_CODES.invalidResponse });
  });

  it('台账不含 Key / Authorization / Prompt / base64 / 响应正文', async () => {
    const rawFetch = vi.fn<RawFetch>(async () => jsonResponse(chatPayload({ secret_echo: 'RESPONSE_BODY_MARKER' })));
    const { gateway, entries } = createHarness(rawFetch);

    await gateway.request(
      'https://api.deepseek.com/chat/completions',
      withModelGatewayContext(
        {
          method: 'POST',
          headers: { Authorization: 'Bearer sk-secret-do-not-log' },
          body: JSON.stringify({
            model: 'deepseek-chat',
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: 'PROMPT_MARKER 用户隐私原文' },
                  { type: 'image_url', image_url: { url: 'data:image/png;base64,BASE64_MARKER' } },
                ],
              },
            ],
          }),
        },
        { operation: 'agent-extract-vision', provider: 'deepseek', imageCount: 1 },
      ),
    );

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('sk-secret-do-not-log');
    expect(serialized).not.toContain('Authorization');
    expect(serialized).not.toContain('PROMPT_MARKER');
    expect(serialized).not.toContain('BASE64_MARKER');
    expect(serialized).not.toContain('RESPONSE_BODY_MARKER');
  });
});

describe('ModelGateway：计数口径', () => {
  it('单次上游请求只写一条台账、只预留一次配额', async () => {
    const rawFetch = vi.fn<RawFetch>(async () => jsonResponse(chatPayload()));
    const { gateway, entries, reserve } = createHarness(rawFetch);

    await gateway.createFetch({ provider: 'deepseek' })('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    });

    expect(rawFetch).toHaveBeenCalledTimes(1);
    expect(entries).toHaveLength(1);
    expect(reserve).toHaveBeenCalledTimes(1);
  });

  it('多轮工具循环的多次上游请求按实际次数分别计数', async () => {
    const rawFetch = vi.fn<RawFetch>(async () => jsonResponse(chatPayload()));
    const { gateway, entries, reserve } = createHarness(rawFetch);
    const fetchImpl = gateway.createFetch({ provider: 'deepseek', operation: 'workspace-agent' });

    for (let turn = 0; turn < 3; turn += 1) {
      await fetchImpl('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
      });
    }

    expect(rawFetch).toHaveBeenCalledTimes(3);
    expect(entries).toHaveLength(3);
    expect(reserve).toHaveBeenCalledTimes(3);
    expect(entries.every((entry) => entry.operation === 'workspace-agent')).toBe(true);
  });

  it('Provider 附加的上下文在发请求前被剥离，上游看不到内部标记', async () => {
    let seen: RequestInit | undefined;
    const rawFetch = vi.fn<RawFetch>(async (_input, init) => {
      seen = init;
      return jsonResponse(chatPayload());
    });
    const { gateway } = createHarness(rawFetch);

    await gateway.createFetch({ provider: 'deepseek' })(
      'https://api.deepseek.com/chat/completions',
      withModelGatewayContext(
        { method: 'POST', body: JSON.stringify({ model: 'deepseek-chat', messages: [] }) },
        { operation: 'template-revise', imageCount: 2 },
      ),
    );

    expect(seen).toBeDefined();
    expect(MODEL_GATEWAY_CONTEXT_KEY in (seen as unknown as Record<symbol, unknown>)).toBe(false);
  });

  it('请求上下文（requestId/userId/sessionId/route）进入台账；query 不进台账', async () => {
    const rawFetch = vi.fn<RawFetch>(async () => jsonResponse(chatPayload()));
    const { gateway, entries } = createHarness(rawFetch);

    await runWithModelRequestContext(
      {
        requestId: 'req-1',
        userId: 'user-1',
        sessionId: 'session-1',
        route: '/api/v1/agent/turn',
      },
      () =>
        gateway.request('https://api.deepseek.com/chat/completions', {
          method: 'POST',
          body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
        }),
    );

    expect(entries[0]).toMatchObject({
      requestId: 'req-1',
      userId: 'user-1',
      sessionId: 'session-1',
      route: '/api/v1/agent/turn',
    });
  });
});
