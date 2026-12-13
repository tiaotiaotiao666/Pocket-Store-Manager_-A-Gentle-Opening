import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_FILTER } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AdminModule } from '../src/admin/admin.module';
import { AdminAuditService } from '../src/admin/admin-audit.service';
import { parseAdminQuery } from '../src/admin/admin-query';
import { AllExceptionsFilter } from '../src/common/http/all-exceptions.filter';
import { PrismaService } from '../src/database/prisma.service';
import { ModelGateway } from '../src/model-gateway/model-gateway.service';
import { ModelProxyService, MODEL_PROXY_ERROR_CODES } from '../src/model-proxy/model-proxy.service';
import type { ConfigService } from '@nestjs/config';
import type { ModelCallLogRepository } from '../src/model-gateway/model-call-log.repository';
import type { ModelQuotaService } from '../src/model-gateway/model-quota.service';
import type { ModelCallLogEntry } from '../src/model-gateway/model-gateway.types';

/* ------------------------------------------------------------------ *
 * 管理端：真实 Nest 路由 + PlatformAdminGuard + 审计
 * ------------------------------------------------------------------ */

interface FakeOptions {
  session?: { id: string; userId: string; displayName: string } | null;
  adminFlag?: number | Error;
  /** 让包含该片段的查询抛错，用于验证失败路径的审计。 */
  failSqlIncludes?: string;
}

function createFakePrisma(options: FakeOptions) {
  const audits: Array<Record<string, unknown>> = [];
  const sqls: string[] = [];
  const prisma = {
    session: {
      findUnique: async () =>
        options.session
          ? {
              id: options.session.id,
              expiresAt: new Date(Date.now() + 60_000),
              user: { id: options.session.userId, displayName: options.session.displayName },
            }
          : null,
    },
    $queryRawUnsafe: async (sql: string) => {
      sqls.push(sql);
      if (options.failSqlIncludes && sql.includes(options.failSqlIncludes)) {
        throw new Error('simulated db failure');
      }
      if (sql.includes('is_platform_admin')) {
        if (options.adminFlag instanceof Error) throw options.adminFlag;
        return [{ flag: options.adminFlag ?? 0 }];
      }
      if (sql.includes('model_call_logs') || sql.includes('model_usage_counters') || sql.includes('admin_audit_logs')) {
        if (sql.includes('COUNT(*)')) return [{ total: 0 }];
        return [];
      }
      if (sql.includes('GROUP BY')) return [];
      if (sql.includes('SUM(')) return [{ total: 0, bytes: 0 }];
      if (sql.includes('COUNT(*)')) return [{ total: 0 }];
      return [];
    },
    $executeRawUnsafe: async (sql: string, ...params: unknown[]) => {
      if (sql.includes('admin_audit_logs')) {
        // AdminAuditService 的 INSERT 参数顺序：id, actorUserId, requestId, action,
        // targetType, targetId, outcome, route, createdAt
        audits.push({
          actorUserId: params[1],
          requestId: params[2],
          action: params[3],
          outcome: params[6],
          route: params[7],
        });
      }
      return 1;
    },
  };
  return { prisma, audits, sqls };
}

async function createAdminApp(options: FakeOptions): Promise<{
  app: INestApplication;
  audits: Array<Record<string, unknown>>;
  sqls: string[];
}> {
  const { prisma, audits, sqls } = createFakePrisma(options);
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), AdminModule],
    providers: [{ provide: APP_FILTER, useClass: AllExceptionsFilter }],
  })
    .overrideProvider(PrismaService)
    .useValue(prisma)
    .compile();

  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  await app.init();
  return { app, audits, sqls };
}

describe('PlatformAdminGuard（真实路由 /api/v1/admin/**）', () => {
  it('无 Session → 401，并写一条 denied 审计', async () => {
    const { app, audits } = await createAdminApp({ session: null });
    try {
      const response = await request(app.getHttpServer()).get('/api/v1/admin/overview');
      expect(response.status).toBe(401);
      expect(response.body.code).toBe('AUTH_REQUIRED');
      expect(audits.some((row) => row.action === 'admin.access.denied' && row.outcome === 'denied')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('普通用户 → 403 PLATFORM_ADMIN_REQUIRED', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-1', userId: 'user-1', displayName: '普通用户' },
      adminFlag: 0,
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/overview')
        .set('Authorization', 'Bearer token-abcdefghijklmnop');
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    } finally {
      await app.close();
    }
  });

  it('门店 Owner 但不是平台管理员 → 同样 403（门店身份不产生平台管理员权限）', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-owner', userId: 'user-owner', displayName: '店主' },
      adminFlag: 0,
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/jobs')
        .set('Authorization', 'Bearer token-abcdefghijklmnop');
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    } finally {
      await app.close();
    }
  });

  it('平台管理员 → 允许，并写一条 allowed 访问审计', async () => {
    const { app, audits } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/overview')
        .set('Authorization', 'Bearer token-abcdefghijklmnop');
      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('users');
      expect(response.body).toHaveProperty('modelCalls');
      expect(audits.some((row) => row.action === 'admin.overview.read' && row.outcome === 'allowed')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('分组别名必须加反引号（key 是 MySQL 保留字，真实库会 1064）', async () => {
    const { app, sqls } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
    });
    try {
      for (const route of ['overview', 'jobs', 'artifacts']) {
        const response = await request(app.getHttpServer())
          .get(`/api/v1/admin/${route}`)
          .set('Authorization', 'Bearer token-abcdefghijklmnop');
        expect(response.status).toBe(200);
      }
      const groupSql = sqls.filter((sql) => sql.includes('GROUP BY'));
      expect(groupSql.length).toBeGreaterThan(0);
      for (const sql of groupSql) {
        expect(sql).toContain('AS `key`');
        expect(sql).not.toMatch(/AS\s+key\b/i);
      }
    } finally {
      await app.close();
    }
  });

  it('管理查询失败 → 500，并写一条 outcome=error 审计（失败也要留痕）', async () => {
    const { app, audits } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
      failSqlIncludes: 'cloud_export_jobs',
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/jobs')
        .set('Authorization', 'Bearer token-abcdefghijklmnop');
      expect(response.status).toBe(500);
      expect(audits.some((row) => row.action === 'admin.jobs.read' && row.outcome === 'error')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('无法核实管理员身份 → 503 失败关闭（不放行）', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: new Error('db down'),
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/overview')
        .set('Authorization', 'Bearer token-abcdefghijklmnop');
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('PLATFORM_ADMIN_VERIFY_UNAVAILABLE');
    } finally {
      await app.close();
    }
  });

  it('分页与筛选参数越界 → 400 ADMIN_QUERY_INVALID', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
    });
    try {
      const auth = { Authorization: 'Bearer token-abcdefghijklmnop' };
      const tooLarge = await request(app.getHttpServer()).get('/api/v1/admin/model-calls?pageSize=101').set(auth);
      expect(tooLarge.status).toBe(400);
      expect(tooLarge.body.code).toBe('ADMIN_QUERY_INVALID');

      const pageTooLarge = await request(app.getHttpServer()).get('/api/v1/admin/model-calls?page=1001').set(auth);
      expect(pageTooLarge.status).toBe(400);

      const unknownKey = await request(app.getHttpServer()).get('/api/v1/admin/model-calls?where=1').set(auth);
      expect(unknownKey.status).toBe(400);

      const badStatus = await request(app.getHttpServer()).get('/api/v1/admin/model-calls?status=weird').set(auth);
      expect(badStatus.status).toBe(400);

      const ok = await request(app.getHttpServer())
        .get('/api/v1/admin/model-calls?page=1&pageSize=20&status=success&provider=deepseek')
        .set(auth);
      expect(ok.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('非管理员无法查询跨用户统计（jobs / artifacts / quotas 同样 403）', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-1', userId: 'user-1', displayName: '普通用户' },
      adminFlag: 0,
    });
    try {
      const auth = { Authorization: 'Bearer token-abcdefghijklmnop' };
      for (const path of ['jobs', 'artifacts', 'quotas', 'audit-logs', 'providers', 'model-calls']) {
        const response = await request(app.getHttpServer()).get(`/api/v1/admin/${path}`).set(auth);
        expect(response.status).toBe(403);
      }
    } finally {
      await app.close();
    }
  });
});

describe('parseAdminQuery 参数白名单', () => {
  it('未知参数、越界分页、非法枚举都被拒绝', () => {
    expect(() => parseAdminQuery({ sql: 'x' })).toThrowError();
    expect(() => parseAdminQuery({ pageSize: '101' })).toThrowError();
    expect(() => parseAdminQuery({ page: '0' })).toThrowError();
    expect(() => parseAdminQuery({ page: '1001' })).toThrowError();
    expect(() => parseAdminQuery({ status: 'weird' }, { filters: { status: { kind: 'enum', values: ['success'] } } })).toThrowError();
    expect(() => parseAdminQuery({ provider: 'bad value!' }, { filters: { provider: { kind: 'token' } } })).toThrowError();
    expect(parseAdminQuery({ page: '2', pageSize: '50' })).toEqual({ page: 2, pageSize: 50, values: {} });
  });
});

/* ------------------------------------------------------------------ *
 * 纯模型代理（model-proxy.v1）
 * ------------------------------------------------------------------ */

function createProxyHarness(rawFetch: (input: string, init?: RequestInit) => Promise<Response>) {
  const entries: ModelCallLogEntry[] = [];
  const quota = { reserve: vi.fn(async () => undefined), accumulateTokens: vi.fn(async () => undefined) };
  const gateway = new ModelGateway(
    { append: async (entry: ModelCallLogEntry) => void entries.push(entry) } as unknown as ModelCallLogRepository,
    quota as unknown as ModelQuotaService,
    rawFetch,
  );
  const values: Record<string, string> = {
    DEEPSEEK_API_KEY: 'sk-server-side-key',
    DEEPSEEK_API_BASE_URL: 'https://api.deepseek.com',
    DEEPSEEK_MODEL: 'deepseek-chat',
    DEEPSEEK_VISION_MODEL: 'deepseek-flash',
  };
  const config = { get: (key: string) => values[key] } as unknown as ConfigService;
  return { proxy: new ModelProxyService(config, gateway), entries, rawFetchValues: values };
}

function chatCompletion(extra: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      model: 'deepseek-chat',
      choices: [{ message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
      ...extra,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('纯模型代理 model-proxy.v1', () => {
  it('文本：返回稳定合同，并进入同一 Gateway / 台账', async () => {
    const rawFetch = vi.fn(async () => chatCompletion());
    const { proxy, entries } = createProxyHarness(rawFetch);

    const result = await proxy.chat({
      body: { messages: [{ role: 'user', content: '你好' }] },
      requestId: 'req-proxy-1',
    });

    expect(result.contractVersion).toBe('model-proxy.v1');
    expect(result.requestId).toBe('req-proxy-1');
    expect(result.message.content).toBe('你好');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ promptTokens: 5, completionTokens: 6, totalTokens: 11 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ operation: 'model-proxy-chat', provider: 'deepseek', status: 'success' });
  });

  it('多模态：内联 data URL 图片被接受，并切到服务端视觉模型', async () => {
    let sentBody = '';
    const rawFetch = vi.fn(async (_input: string, init?: RequestInit) => {
      sentBody = String(init?.body ?? '');
      return chatCompletion();
    });
    const { proxy, entries } = createProxyHarness(rawFetch);

    await proxy.chat({
      body: {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看图' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            ],
          },
        ],
      },
      requestId: 'req-proxy-2',
    });

    expect(JSON.parse(sentBody).model).toBe('deepseek-flash');
    expect(entries[0].imageCount).toBe(1);
  });

  it('tools：透传 tools/tool_choice，并解析 tool_calls', async () => {
    let sentBody = '';
    const rawFetch = vi.fn(async (_input: string, init?: RequestInit) => {
      sentBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
        { status: 200 },
      );
    });
    const { proxy } = createProxyHarness(rawFetch);

    const result = await proxy.chat({
      body: {
        messages: [{ role: 'user', content: '读文件' }],
        tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
        tool_choice: 'auto',
      },
      requestId: 'req-proxy-3',
    });

    const parsed = JSON.parse(sentBody);
    expect(parsed.tools).toHaveLength(1);
    expect(parsed.tool_choice).toBe('auto');
    expect(result.message.toolCalls).toEqual([
      { id: 'call_1', name: 'read_file', argumentsText: '{"path":"a"}' },
    ]);
    expect(result.finishReason).toBe('tool_calls');
  });

  it('多轮工具往返：assistant.tool_calls 与 tool.tool_call_id 原样透传给上游', async () => {
    let sentBody = '';
    const rawFetch = vi.fn(async (_input: string, init?: RequestInit) => {
      sentBody = String(init?.body ?? '');
      return chatCompletion();
    });
    const { proxy } = createProxyHarness(rawFetch);

    await proxy.chat({
      body: {
        messages: [
          { role: 'user', content: '读文件' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', name: 'read_file', content: 'file-content' },
        ],
        tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      },
      requestId: 'req-proxy-roundtrip',
    });

    const parsed = JSON.parse(sentBody);
    expect(parsed.messages[1].content).toBeNull();
    expect(parsed.messages[1].tool_calls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
    ]);
    expect(parsed.messages[2]).toEqual({
      role: 'tool',
      content: 'file-content',
      name: 'read_file',
      tool_call_id: 'call_1',
    });
  });

  it('消息结构校验：未知字段、缺 tool_call_id、角色错配都被拒绝', async () => {
    const rawFetch = vi.fn(async () => chatCompletion());
    const { proxy } = createProxyHarness(rawFetch);

    // 未知消息字段：不允许静默丢弃。
    await expect(
      proxy.chat({
        body: { messages: [{ role: 'user', content: 'x', foo: 'bar' }] },
        requestId: 'r',
      }),
    ).rejects.toMatchObject({ status: 400, code: MODEL_PROXY_ERROR_CODES.invalidRequest });

    // tool 消息必须带 tool_call_id。
    await expect(
      proxy.chat({ body: { messages: [{ role: 'tool', content: 'result' }] }, requestId: 'r' }),
    ).rejects.toMatchObject({ status: 400, code: MODEL_PROXY_ERROR_CODES.invalidRequest });

    // 非 assistant 消息不能带 tool_calls。
    await expect(
      proxy.chat({
        body: {
          messages: [
            {
              role: 'user',
              content: 'x',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
            },
          ],
        },
        requestId: 'r',
      }),
    ).rejects.toMatchObject({ status: 400, code: MODEL_PROXY_ERROR_CODES.invalidRequest });

    // content 为 null 但没有 tool_calls：非法。
    await expect(
      proxy.chat({ body: { messages: [{ role: 'assistant', content: null }] }, requestId: 'r' }),
    ).rejects.toMatchObject({ status: 400, code: MODEL_PROXY_ERROR_CODES.invalidRequest });

    expect(rawFetch).not.toHaveBeenCalled();
  });

  it('客户端传入 baseUrl / apiKey / provider / model 一律被拒绝', async () => {
    const rawFetch = vi.fn(async () => chatCompletion());
    const { proxy } = createProxyHarness(rawFetch);

    for (const field of ['baseUrl', 'apiKey', 'provider', 'model', 'endpoint', 'url', 'headers', 'authorization']) {
      await expect(
        proxy.chat({
          body: { messages: [{ role: 'user', content: 'x' }], [field]: 'https://evil.example.com' },
          requestId: 'req-proxy-forbidden',
        }),
      ).rejects.toMatchObject({ status: 400, code: MODEL_PROXY_ERROR_CODES.fieldForbidden });
    }
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it('未知字段、图片数量超限、请求体超限都被拒绝', async () => {
    const rawFetch = vi.fn(async () => chatCompletion());
    const { proxy } = createProxyHarness(rawFetch);

    await expect(
      proxy.chat({ body: { messages: [{ role: 'user', content: 'x' }], temperature: 1, top_p: 1 }, requestId: 'r' }),
    ).rejects.toMatchObject({ status: 400, code: MODEL_PROXY_ERROR_CODES.invalidRequest });

    const tooManyImages = Array.from({ length: 5 }, () => ({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,AAAA' },
    }));
    await expect(
      proxy.chat({
        body: { messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, ...tooManyImages] }] },
        requestId: 'r',
      }),
    ).rejects.toMatchObject({ status: 400, code: MODEL_PROXY_ERROR_CODES.invalidRequest });

    await expect(
      proxy.chat({
        body: { messages: [{ role: 'user', content: 'x' }] },
        requestId: 'r',
        contentLength: 9 * 1024 * 1024,
      }),
    ).rejects.toMatchObject({ status: 413, code: MODEL_PROXY_ERROR_CODES.payloadTooLarge });

    expect(rawFetch).not.toHaveBeenCalled();
  });

  it('上游失败只返回脱敏错误码，不回传上游响应正文，也没有本机 Key 回退', async () => {
    const rawFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'UPSTREAM_SECRET_BODY' } }), { status: 401 }),
    );
    const { proxy } = createProxyHarness(rawFetch);

    let caught: { status?: number; code?: string; message?: string } | null = null;
    try {
      await proxy.chat({ body: { messages: [{ role: 'user', content: 'x' }] }, requestId: 'r' });
    } catch (error) {
      caught = error as { status?: number; code?: string; message?: string };
    }
    expect(caught?.status).toBe(502);
    expect(caught?.code).toBe(MODEL_PROXY_ERROR_CODES.upstreamAuthFailed);
    expect(JSON.stringify(caught)).not.toContain('UPSTREAM_SECRET_BODY');
    // 只发了一次上游请求：没有第二次「回退到本机 Key」的尝试。
    expect(rawFetch).toHaveBeenCalledTimes(1);
  });

  it('网络失败：502 MODEL_PROXY_UPSTREAM_UNAVAILABLE，且只尝试一次', async () => {
    const rawFetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const { proxy } = createProxyHarness(rawFetch);

    await expect(
      proxy.chat({ body: { messages: [{ role: 'user', content: 'x' }] }, requestId: 'r' }),
    ).rejects.toMatchObject({ status: 502, code: MODEL_PROXY_ERROR_CODES.upstreamUnavailable });
    expect(rawFetch).toHaveBeenCalledTimes(1);
  });

  it('服务端未配置模型 Key → 503，不发任何请求', async () => {
    const rawFetch = vi.fn(async () => chatCompletion());
    const { proxy, rawFetchValues } = createProxyHarness(rawFetch);
    rawFetchValues.DEEPSEEK_API_KEY = '';
    // ModelProxyService 在 ConfigService 为空时会回落到 process.env，这里一并清空。
    vi.stubEnv('DEEPSEEK_API_KEY', '');
    try {
      await expect(
        proxy.chat({ body: { messages: [{ role: 'user', content: 'x' }] }, requestId: 'r' }),
      ).rejects.toMatchObject({ status: 503, code: MODEL_PROXY_ERROR_CODES.notConfigured });
      expect(rawFetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/* 审计服务本身：只写元数据 */
describe('AdminAuditService', () => {
  let prisma: { $executeRawUnsafe: ReturnType<typeof vi.fn>; $queryRawUnsafe: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    prisma = {
      $executeRawUnsafe: vi.fn(async () => 1),
      $queryRawUnsafe: vi.fn(async () => []),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('写入失败只告警，不把鉴权结论改成 500', async () => {
    prisma.$executeRawUnsafe = vi.fn(async () => {
      throw new Error('db down');
    });
    const audit = new AdminAuditService(prisma as unknown as PrismaService);
    await expect(
      audit.record({
        actorUserId: 'u1',
        requestId: 'r1',
        action: 'admin.overview.read',
        targetType: 'route',
        targetId: '/api/v1/admin/overview',
        outcome: 'allowed',
        route: '/api/v1/admin/overview',
      }),
    ).resolves.toBeUndefined();
  });
});
