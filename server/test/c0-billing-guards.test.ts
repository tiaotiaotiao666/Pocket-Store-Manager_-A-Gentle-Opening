/**
 * C0-A：公开访问前的安全阻断回归。
 *
 * 断言四件事（对应派工单 §二.4）：
 * 1. 匿名请求在**发起任何上游调用之前**被拒绝（401），且上游调用次数为 0；
 * 2. 旧计费路由 icons / recommend-style / images 默认下线（410），
 *    只有显式开关 + 真实调用者凭证才会转发到上游；
 * 3. 本地 profile 与云 profile 的桌面申领/回环匿名行为明确隔离；
 * 4. 经同机反向代理进来的请求（回环 socket + 转发头）拿不到桌面会话，也拿不到匿名身份。
 */
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentAuthGuard } from '../src/agent/agent-auth.guard';
import {
  AgentConcurrencyInterceptor,
  AgentRateLimitGuard,
  AgentRailsStore,
  BILLING_ROUTE_PREFIXES,
  isBillingRoute,
} from '../src/agent/agent-guard-rails';
import { SessionAuthGuard } from '../src/common/auth/session-auth.guard';
import { validateEnv } from '../src/common/config/env.validation';
import {
  allowsLocalDesktopClaim,
  isCloudProfile,
  normalizeServerProfile,
  resolveServerProfile,
} from '../src/common/config/server-profile';
import { AllExceptionsFilter } from '../src/common/http/all-exceptions.filter';
import { DesktopSessionController } from '../src/desktop/desktop-session.controller';
import { DesktopSessionService } from '../src/desktop/desktop-session.service';
import { resetSharedDesktopStore } from '../src/desktop/desktop-session.store';
import { detectProxyHeaders, inspectProxyOrigin, isLoopbackHostHeader } from '../src/desktop/proxy-detection';
import { PrismaService } from '../src/database/prisma.service';
import { GenerationController } from '../src/generation/generation.controller';
import { ModelProviderService } from '../src/generation/model-provider.service';
import { PosterGenerationService } from '../src/generation/poster-generation.service';

// ---------------------------------------------------------------------------
// 上游计数：只有真的进 handler 才会 +1，用来证明「拒绝发生在上游之前」。
// ---------------------------------------------------------------------------

const upstream = { poster: 0, icon: 0, style: 0, image: 0, agent: 0 };

const posterResult = {
  mimeType: 'image/png' as const,
  base64: 'iVBORw0KGgo=',
  bytes: 8,
  width: 1,
  height: 1,
  sha256: 'f'.repeat(64),
  provider: 'stub',
  model: 'stub-model',
  latencyMs: 1,
  requestedSize: '1024x1024',
  usage: null,
};

const modelProviderStub = {
  status: () => ({ provider: 'stub', configured: false, imageModel: false, visionModel: false, disclaimer: 'stub' }),
  generateIcon: async () => {
    upstream.icon += 1;
    return { dataUrl: 'data:image/png;base64,AA==', provider: 'stub', disclaimer: 'stub' };
  },
  recommendStyle: async () => {
    upstream.style += 1;
    return { templateId: 'stub', reason: 'stub', disclaimer: 'stub' };
  },
  generateImage: async () => {
    upstream.image += 1;
    return { dataUrl: 'data:image/png;base64,AA==', provider: 'stub', disclaimer: 'stub' };
  },
};

const posterServiceStub = {
  status: () => ({ configured: false, provider: 'stub', model: 'stub', disclaimer: 'stub' }),
  generate: async () => {
    upstream.poster += 1;
    return posterResult;
  },
};

class FakeAgentController {
  turn(): { ok: true } {
    upstream.agent += 1;
    return { ok: true };
  }
}
Reflect.defineMetadata(PATH_METADATA, 'agent', FakeAgentController);
Reflect.defineMetadata(METHOD_METADATA, RequestMethod.POST, FakeAgentController.prototype.turn);
Reflect.defineMetadata(PATH_METADATA, 'turn', FakeAgentController.prototype.turn);
Reflect.defineMetadata(GUARDS_METADATA, [AgentAuthGuard], FakeAgentController);

function makeConfig(values: Record<string, string>): ConfigService {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

interface AppOptions {
  profile?: 'local' | 'cloud';
  requireAuth?: boolean;
  nodeEnv?: string;
  perMinute?: number;
}

async function createApp(options: AppOptions = {}) {
  const values: Record<string, string> = {
    NODE_ENV: options.nodeEnv ?? 'test',
    AGENT_REQUIRE_AUTH: options.requireAuth === true ? 'true' : 'false',
    SERVER_PROFILE: options.profile ?? 'local',
    DESKTOP_SESSION_TTL_SECONDS: '900',
    DESKTOP_SESSION_ISSUE_PER_MINUTE: '50',
  };
  const config = makeConfig(values);
  const moduleRef = await Test.createTestingModule({
    controllers: [DesktopSessionController, GenerationController, FakeAgentController],
    providers: [
      DesktopSessionService,
      AgentAuthGuard,
      { provide: ConfigService, useValue: config },
      {
        // 店主会话（微信登录）用桩 prisma：任何 token 都查不到会话 → 401。
        provide: PrismaService,
        useValue: { session: { findUnique: async () => null } },
      },
      SessionAuthGuard,
      { provide: ModelProviderService, useValue: modelProviderStub },
      { provide: PosterGenerationService, useValue: posterServiceStub },
      {
        provide: AgentRailsStore,
        useValue: new AgentRailsStore({ perMinute: options.perMinute ?? 0, maxConcurrent: 0 }),
      },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
      { provide: APP_GUARD, useClass: AgentRateLimitGuard },
      { provide: APP_INTERCEPTOR, useClass: AgentConcurrencyInterceptor },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  await app.init();
  return app;
}

type TestApp = Awaited<ReturnType<typeof createApp>>;

function resetUpstream(): void {
  upstream.poster = 0;
  upstream.icon = 0;
  upstream.style = 0;
  upstream.image = 0;
  upstream.agent = 0;
}

function upstreamTotal(): number {
  return upstream.poster + upstream.icon + upstream.style + upstream.image + upstream.agent;
}

let app: TestApp | null = null;

beforeEach(() => {
  resetUpstream();
  resetSharedDesktopStore();
  delete process.env.GENERATION_LEGACY_ROUTES_ENABLED;
});

afterEach(async () => {
  delete process.env.GENERATION_LEGACY_ROUTES_ENABLED;
  if (app) {
    await app.close();
    app = null;
  }
});

async function claimDesktopToken(target: TestApp): Promise<string> {
  const response = await request(target.getHttpServer()).post('/api/v1/desktop/session').send({});
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  expect(typeof response.body.token).toBe('string');
  return response.body.token as string;
}

/** 会花上游额度的入口清单（含已下线的旧路由）。 */
const BILLING_ENDPOINTS = [
  { path: '/api/v1/generation/icons', body: { name: '菜单' } },
  { path: '/api/v1/generation/recommend-style', body: { storeName: '测试店' } },
  { path: '/api/v1/generation/images', body: { prompt: '海报' } },
  { path: '/api/v1/generation/posters', body: { prompt: '海报' } },
  { path: '/api/v1/agent/turn', body: { utterance: '你好' } },
];

const LEGACY_PATHS = ['/api/v1/generation/icons', '/api/v1/generation/recommend-style', '/api/v1/generation/images'];

describe('C0-A 计费端点鉴权矩阵：匿名请求在上游调用之前被拒绝', () => {
  it('未认证时每条计费端点都 401，且上游调用次数为 0', async () => {
    app = await createApp({ profile: 'local', requireAuth: true });
    for (const endpoint of BILLING_ENDPOINTS) {
      const response = await request(app.getHttpServer()).post(endpoint.path).send(endpoint.body);
      expect(response.status, endpoint.path).toBe(401);
      expect(JSON.stringify(response.body)).not.toContain('ds_');
    }
    expect(upstreamTotal()).toBe(0);
  });

  it('本地开发（AGENT_REQUIRE_AUTH=false）：旧计费路由已下线为 410，上游零调用', async () => {
    app = await createApp({ profile: 'local', requireAuth: false });
    for (const endpoint of BILLING_ENDPOINTS) {
      const response = await request(app.getHttpServer()).post(endpoint.path).send(endpoint.body);
      if (LEGACY_PATHS.includes(endpoint.path)) {
        expect(response.status, endpoint.path).toBe(410);
        expect(response.body.code).toBe('GENERATION_ROUTE_RETIRED');
      } else {
        // posters 走店主会话鉴权（桩 prisma 查不到会话 → 401），
        // agent 走本机匿名联调（既有行为，201）。
        expect([200, 201, 401]).toContain(response.status);
      }
    }
    expect(upstream.icon + upstream.style + upstream.image).toBe(0);
  });

  it('云 profile：即便 AGENT_REQUIRE_AUTH=false 也一律 401，且上游零调用', async () => {
    app = await createApp({ profile: 'cloud', requireAuth: false });
    for (const endpoint of BILLING_ENDPOINTS) {
      const response = await request(app.getHttpServer()).post(endpoint.path).send(endpoint.body);
      expect(response.status, endpoint.path).toBe(401);
    }
    expect(upstreamTotal()).toBe(0);
  });

  it('旧计费路由带有效凭证但开关关闭：410，且上游零调用', async () => {
    app = await createApp({ profile: 'local' });
    const token = await claimDesktopToken(app);
    for (const path of LEGACY_PATHS) {
      const response = await request(app.getHttpServer())
        .post(path)
        .set('Authorization', `Bearer ${token}`)
        .send({ prompt: '海报', name: '菜单' });
      expect(response.status, path).toBe(410);
      expect(response.body.code).toBe('GENERATION_ROUTE_RETIRED');
    }
    expect(upstream.icon + upstream.style + upstream.image).toBe(0);
  });

  it('显式打开旧路由开关后仍需真实调用者凭证：匿名 401、有凭证才转发一次', async () => {
    process.env.GENERATION_LEGACY_ROUTES_ENABLED = 'true';
    app = await createApp({ profile: 'local', requireAuth: true });

    const anonymous = await request(app.getHttpServer()).post('/api/v1/generation/images').send({ prompt: '海报' });
    expect(anonymous.status).toBe(401);
    expect(upstream.image).toBe(0);

    const token = await claimDesktopToken(app);
    const authorized = await request(app.getHttpServer())
      .post('/api/v1/generation/images')
      .set('Authorization', `Bearer ${token}`)
      .send({ prompt: '海报' });
    expect(authorized.status).toBe(201);
    expect(upstream.image).toBe(1);
  });

  it('限流覆盖 /generation/**：超限 429 且不再触发上游', async () => {
    process.env.GENERATION_LEGACY_ROUTES_ENABLED = 'true';
    app = await createApp({ profile: 'local', perMinute: 1 });
    const token = await claimDesktopToken(app);

    const first = await request(app.getHttpServer())
      .post('/api/v1/generation/images')
      .set('Authorization', `Bearer ${token}`)
      .send({ prompt: '海报' });
    expect(first.status).toBe(201);

    const second = await request(app.getHttpServer())
      .post('/api/v1/generation/images')
      .set('Authorization', `Bearer ${token}`)
      .send({ prompt: '海报' });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe('AGENT_RATE_LIMITED');
    expect(upstream.image).toBe(1);
  });
});

describe('C0-A 桌面申领：本地与云 profile 隔离', () => {
  it('本地 profile 保持既有行为：回环直连可以申领', async () => {
    app = await createApp({ profile: 'local' });
    const token = await claimDesktopToken(app);
    expect(token.startsWith('ds_')).toBe(true);
  });

  it('云 profile 默认关闭申领：403 DESKTOP_SESSION_DISABLED', async () => {
    app = await createApp({ profile: 'cloud', requireAuth: true });
    const response = await request(app.getHttpServer()).post('/api/v1/desktop/session').send({});
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('DESKTOP_SESSION_DISABLED');
  });

  it('同机反向代理来源不能冒领桌面会话（转发头 + 公网 Host）', async () => {
    app = await createApp({ profile: 'local' });

    const forwarded = await request(app.getHttpServer())
      .post('/api/v1/desktop/session')
      .set('X-Forwarded-For', '203.0.113.7')
      .set('X-Forwarded-Proto', 'https')
      .send({});
    expect(forwarded.status).toBe(403);
    expect(forwarded.body.code).toBe('DESKTOP_SESSION_PROXY_FORBIDDEN');

    const viaHost = await request(app.getHttpServer())
      .post('/api/v1/desktop/session')
      .set('Host', 'store.example.com')
      .send({});
    expect(viaHost.status).toBe(403);
    expect(viaHost.body.code).toBe('DESKTOP_SESSION_PROXY_FORBIDDEN');

    // 代理来源同样拿不到匿名联调身份。
    const anonymous = await request(app.getHttpServer())
      .post('/api/v1/agent/turn')
      .set('X-Real-IP', '203.0.113.7')
      .send({ utterance: '你好' });
    expect(anonymous.status).toBe(401);
    expect(upstream.agent).toBe(0);
  });
});

describe('C0-A 计费路由口径与配置校验', () => {
  function fakeRequest(method: string, path: string): never {
    return { method, path, headers: {}, url: path } as never;
  }

  it('计费路由覆盖 agent 与 generation 写请求，只读状态 GET 不计费', () => {
    expect(BILLING_ROUTE_PREFIXES).toContain('/api/v1/agent/');
    expect(BILLING_ROUTE_PREFIXES).toContain('/api/v1/generation/');
    expect(isBillingRoute(fakeRequest('POST', '/api/v1/agent/turn'))).toBe(true);
    expect(isBillingRoute(fakeRequest('POST', '/api/v1/generation/images'))).toBe(true);
    expect(isBillingRoute(fakeRequest('POST', '/api/v1/generation/posters'))).toBe(true);
    expect(isBillingRoute(fakeRequest('GET', '/api/v1/generation/health'))).toBe(false);
    expect(isBillingRoute(fakeRequest('GET', '/api/v1/generation/posters/status'))).toBe(false);
    expect(isBillingRoute(fakeRequest('GET', '/api/v1/stores/store-demo-001'))).toBe(false);
  });

  it('代理头识别：转发头/非本机 Host 都算代理来源', () => {
    expect(detectProxyHeaders({ 'x-forwarded-for': '203.0.113.7' })).toContain('x-forwarded-for');
    expect(detectProxyHeaders({ forwarded: 'for=203.0.113.7' })).toContain('forwarded');
    expect(detectProxyHeaders({})).toEqual([]);
    expect(isLoopbackHostHeader('127.0.0.1:3000')).toBe(true);
    expect(isLoopbackHostHeader('[::1]:3000')).toBe(true);
    expect(isLoopbackHostHeader('localhost:3000')).toBe(true);
    expect(isLoopbackHostHeader('store.example.com')).toBe(false);
    expect(inspectProxyOrigin({ 'x-real-ip': '203.0.113.7' }).proxied).toBe(true);
    expect(inspectProxyOrigin({}, '127.0.0.1:3000').proxied).toBe(false);
    expect(inspectProxyOrigin({}, 'store.example.com').proxied).toBe(true);
  });

  it('profile 解析默认 local，云 profile 关闭本机申领能力', () => {
    expect(resolveServerProfile(makeConfig({}))).toBe('local');
    expect(resolveServerProfile(makeConfig({ SERVER_PROFILE: 'cloud' }))).toBe('cloud');
    expect(normalizeServerProfile('nonsense', 'cloud')).toBe('cloud');
    expect(isCloudProfile(makeConfig({ SERVER_PROFILE: 'cloud' }))).toBe(true);
    expect(allowsLocalDesktopClaim(makeConfig({ SERVER_PROFILE: 'cloud' }))).toBe(false);
  });

  it('云 profile 的环境校验：必须开鉴权、禁止旧计费路由开关', () => {
    const base = {
      DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/db',
      SERVER_PROFILE: 'cloud',
      WECHAT_APP_ID: 'wx-app',
      WECHAT_APP_SECRET: 'wx-secret',
      ALLOW_DEMO_LOGIN: 'false',
      ALLOW_DEMO_PAYMENT: 'false',
    };
    // validateEnv 让真实进程变量优先于入参（含 vitest/vite 载入的 .env），
    // 所以这里用 stubEnv 显式固定每个场景，避免依赖本机 .env 内容。
    const withEnv = (env: Record<string, string>, assertion: () => void) => {
      vi.stubEnv('NODE_ENV', env.NODE_ENV ?? '');
      vi.stubEnv('AGENT_REQUIRE_AUTH', env.AGENT_REQUIRE_AUTH ?? '');
      vi.stubEnv('SERVER_PROFILE', env.SERVER_PROFILE ?? '');
      vi.stubEnv('GENERATION_LEGACY_ROUTES_ENABLED', env.GENERATION_LEGACY_ROUTES_ENABLED ?? '');
      vi.stubEnv('ALLOW_DEMO_LOGIN', 'false');
      vi.stubEnv('ALLOW_DEMO_PAYMENT', 'false');
      try {
        assertion();
      } finally {
        vi.unstubAllEnvs();
      }
    };

    withEnv({ NODE_ENV: 'production', AGENT_REQUIRE_AUTH: 'true' }, () => {
      expect(() => validateEnv(base)).not.toThrow();
    });
    withEnv({ NODE_ENV: 'production', AGENT_REQUIRE_AUTH: 'false' }, () => {
      expect(() => validateEnv(base)).toThrow(/AGENT_REQUIRE_AUTH=true/);
    });
    withEnv({ NODE_ENV: 'production', AGENT_REQUIRE_AUTH: 'true', GENERATION_LEGACY_ROUTES_ENABLED: 'true' }, () => {
      expect(() => validateEnv(base)).toThrow(/GENERATION_LEGACY_ROUTES_ENABLED/);
    });
    withEnv({ NODE_ENV: 'development', AGENT_REQUIRE_AUTH: 'true' }, () => {
      expect(() => validateEnv(base)).toThrow(/NODE_ENV=production/);
    });
  });
});
