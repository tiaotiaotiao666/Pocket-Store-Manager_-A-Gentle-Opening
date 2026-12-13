import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express, { json, urlencoded } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppModule } from './app.module';
import { resolveRequestId } from './common/request-id';
import { resolveMediaStorageDirectory } from './media/media-storage';
import { normalizeServerProfile } from './common/config/server-profile';
import { readMaxBodyBytes as readModelProxyMaxBodyBytes } from './model-proxy/model-proxy.service';
import {
  assertCloudRuntimeConfig,
  CloudConfigError,
  type CloudRuntimeConfig,
} from './cloud-export/cloud-export.config';

/**
 * Agent 路由前缀：v2 图片请求（base64）需要比 express 默认 100kb 更大的 JSON 上限。
 * 只有这一段路由放宽，其它路由保持原有 100kb 行为。
 */
export const AGENT_ROUTE_PREFIX = '/api/v1/agent';

/** C5-A1：纯模型代理路由前缀（多模态 base64 需要比默认 100kb 更大的 JSON 上限）。 */
export const MODEL_PROXY_ROUTE_PREFIX = '/api/v1/model-proxy';

/** 与 C-SERVER-ENV@1 一致：默认 2 MiB，允许 256 KiB ~ 8 MiB。 */
export const DEFAULT_AGENT_MAX_BODY_BYTES = 2097152;
export const MIN_AGENT_MAX_BODY_BYTES = 262144;
export const MAX_AGENT_MAX_BODY_BYTES = 8388608;

/** 请求体超限的统一错误码与文案（不泄漏堆栈、base64、Key 或上游原始响应）。 */
export const AGENT_BODY_TOO_LARGE_CODE = 'AGENT_BODY_TOO_LARGE';
export const AGENT_BODY_TOO_LARGE_MESSAGE = '请求体超过服务端上限，请压缩图片或减少内容后重试。';

/** express body-parser 默认的 JSON 上限，用于其它路由保持原行为。 */
const DEFAULT_JSON_BODY_LIMIT = '100kb';

/**
 * B2：默认只对本机监听。
 *
 * 桌面本地生成器只需要 127.0.0.1；把默认值写成 0.0.0.0 等于默认把模型接口
 * 摆到局域网里。要局域网访问必须显式设 SERVER_HOST，并强制 AGENT_REQUIRE_AUTH=true
 * （见 resolveListenHost 与 env.validation.ts 的启动校验）。
 */
export const DEFAULT_SERVER_HOST = '127.0.0.1';

/** CORS：明确来源白名单，绝不用 `origin: true` 反射任意来源。 */
export const DEFAULT_ALLOWED_ORIGINS = Object.freeze([
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  'app://desktop',
]);

export function resolveListenHost(env: NodeJS.ProcessEnv = process.env): string {
  const raw = typeof env.SERVER_HOST === 'string' ? env.SERVER_HOST.trim() : '';
  return raw || DEFAULT_SERVER_HOST;
}

/**
 * 允许的浏览器来源。`DESKTOP_ORIGIN`（单值，兼容旧配置）与
 * `CORS_ALLOWED_ORIGINS`（逗号分隔）合并；云部署追加受控的
 * `CLOUD_PUBLIC_BASE_URL` 同源地址，且**不再回落到 localhost 默认值**。
 */
export function resolveAllowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const list: string[] = [];
  const push = (value: string) => {
    const trimmed = value.trim().replace(/\/+$/, '');
    if (!trimmed) return;
    if (!/^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/i.test(trimmed)) return;
    if (!list.includes(trimmed)) list.push(trimmed);
  };
  if (typeof env.DESKTOP_ORIGIN === 'string') push(env.DESKTOP_ORIGIN);
  if (typeof env.CORS_ALLOWED_ORIGINS === 'string') {
    env.CORS_ALLOWED_ORIGINS.split(',').forEach(push);
  }
  if (typeof env.CLOUD_PUBLIC_BASE_URL === 'string' && env.CLOUD_PUBLIC_BASE_URL.trim()) {
    try {
      push(new URL(env.CLOUD_PUBLIC_BASE_URL.trim()).origin);
    } catch {
      // 非法 URL 由启动期配置校验给出稳定错误码，这里不重复报错。
    }
  }
  const profile = normalizeServerProfile(env.SERVER_PROFILE, env.PLATFORM_PROFILE);
  if (list.length === 0 && profile !== 'cloud') DEFAULT_ALLOWED_ORIGINS.forEach(push);
  return list;
}

/**
 * 显式拒绝非白名单 Origin。
 *
 * CORS 头只是浏览器侧约束；这里由服务端直接 403，避免「看起来配了白名单、
 * 实际上任何网页都能打」的假象。无 Origin 的请求（桌面主进程、curl、健康检查）
 * 不受影响 —— 凭证校验仍由各自的 guard 负责，CORS 不替代鉴权。
 */
export function createOriginGuard(allowedOrigins: string[]) {
  const allowed = new Set(allowedOrigins);
  return (request: Request, response: Response, next: NextFunction): void => {
    const origin = request.headers?.origin;
    if (typeof origin !== 'string' || !origin.trim()) {
      next();
      return;
    }
    const normalized = origin.trim().replace(/\/+$/, '');
    if (allowed.has(normalized)) {
      next();
      return;
    }
    if (typeof response.setHeader === 'function') {
      response.setHeader('Vary', 'Origin');
    }
    response.status(403).json({
      code: 'CORS_ORIGIN_REJECTED',
      message: '该来源未在白名单内，服务端拒绝跨来源访问。',
    });
  };
}

interface RequestWithId extends Request {
  requestId?: string;
}

interface HttpErrorLike {
  status?: unknown;
  statusCode?: unknown;
  type?: unknown;
}

/**
 * 解析 AGENT_MAX_BODY_BYTES。
 *
 * 非法值不会让服务崩溃（env.validation.ts 已在启动时拒绝），这里再兜底回落到默认值，
 * 保证即便绕过 ConfigModule 直接调用本模块也不会得到 0/NaN 之类的危险上限。
 */
export function resolveAgentMaxBodyBytes(
  raw: string | number | undefined = process.env.AGENT_MAX_BODY_BYTES,
): number {
  if (raw === undefined || raw === null) return DEFAULT_AGENT_MAX_BODY_BYTES;
  const text = String(raw).trim();
  if (!text) return DEFAULT_AGENT_MAX_BODY_BYTES;

  const parsed = Number(text);
  if (
    !Number.isInteger(parsed) ||
    parsed < MIN_AGENT_MAX_BODY_BYTES ||
    parsed > MAX_AGENT_MAX_BODY_BYTES
  ) {
    return DEFAULT_AGENT_MAX_BODY_BYTES;
  }
  return parsed;
}

/** 判断是否为 body-parser 的“请求体过大”错误（413 / entity.too.large）。 */
export function isPayloadTooLargeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as HttpErrorLike;
  return (
    record.status === 413 ||
    record.statusCode === 413 ||
    record.type === 'entity.too.large'
  );
}

/**
 * body-parser 在 Nest 路由之前抛错，默认会落到 express 默认错误页（HTML + 堆栈）。
 * 这里统一改成 JSON：{ code, message, requestId }，并回写 X-Request-Id。
 */
export function createBodyLimitErrorHandler() {
  return (error: unknown, request: RequestWithId, response: Response, next: NextFunction): void => {
    if (!isPayloadTooLargeError(error)) {
      next(error);
      return;
    }
    // 响应已开始（例如流式返回中途）时不能再写 JSON，交回 express。
    if (response.headersSent) {
      next(error);
      return;
    }

    const requestId = resolveRequestId(
      request.headers as unknown as Record<string, unknown>,
      request.requestId,
    );
    request.requestId = requestId;

    response.setHeader('X-Request-Id', requestId);
    response.status(413).json({
      code: AGENT_BODY_TOO_LARGE_CODE,
      message: AGENT_BODY_TOO_LARGE_MESSAGE,
      requestId,
    });
  };
}

/**
 * 显式注册 body parser（配合 `NestFactory.create(AppModule, { bodyParser: false })`）。
 *
 * 1. `/api/v1/agent` 使用 AGENT_MAX_BODY_BYTES（默认 2 MiB），覆盖 v2 图片 base64。
 * 2. `/api/v1/model-proxy` 使用 MODEL_PROXY_MAX_BODY_BYTES（默认 2 MiB）。
 * 3. 其它路由沿用 express 默认 100kb，行为与改造前保持一致。
 * 4. 超限错误统一转成 JSON 413，不返回 HTML 堆栈。
 */
export function configureBodyParsers(
  app: INestApplication,
  agentMaxBodyBytes: number = resolveAgentMaxBodyBytes(),
  modelProxyMaxBodyBytes: number = readModelProxyMaxBodyBytes(),
): void {
  app.use(AGENT_ROUTE_PREFIX, json({ limit: agentMaxBodyBytes }));
  app.use(MODEL_PROXY_ROUTE_PREFIX, json({ limit: modelProxyMaxBodyBytes }));
  app.use(json({ limit: DEFAULT_JSON_BODY_LIMIT }));
  app.use(urlencoded({ extended: true, limit: DEFAULT_JSON_BODY_LIMIT }));
  app.use(createBodyLimitErrorHandler());
}

/**
 * 同源托管轻量云 Demo（生产构建产物）。
 *
 * 只接管「非 /api、非 /uploads 的 GET/HEAD 且接受 HTML」的请求：
 * - 静态资源直接来自 `CLOUD_DEMO_DIST_DIR`；
 * - 其余路径回落到 index.html（SPA 路由）；
 * - index.html 带 CSP 与 no-store，避免演示页被缓存成旧构建。
 *
 * 这不是第二套后端：页面只调用同源的 `/api/v1/cloud-export/*`。
 */
export function installDemoStatic(app: INestApplication, distDir: string): void {
  const demoRoot = resolve(distDir);
  const indexFile = join(demoRoot, 'index.html');
  if (!existsSync(indexFile)) {
    throw new Error('CLOUD_DEMO_DIST_MISSING：CLOUD_DEMO_DIST_DIR 下缺少 index.html');
  }
  const isDotOrTraversalPath = (requestPath: string): boolean => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(requestPath);
    } catch {
      return true;
    }
    return decoded
      .replace(/\\/g, '/')
      .split('/')
      .some((segment) => segment.startsWith('.'));
  };
  const server = app.getHttpAdapter().getInstance();
  server.use(
    express.static(demoRoot, {
      index: false,
      maxAge: '1h',
      setHeaders: (response: Response, filePath: string) => {
        response.setHeader('X-Content-Type-Options', 'nosniff');
        if (filePath.endsWith('index.html')) {
          response.setHeader('Cache-Control', 'no-store');
          response.setHeader(
            'Content-Security-Policy',
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
          );
          response.setHeader('Referrer-Policy', 'no-referrer');
        }
      },
    }),
  );
  server.use((request: Request, response: Response, next: NextFunction) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return next();
    if (
      request.path === '/api' ||
      request.path.startsWith('/api/') ||
      request.path === '/uploads' ||
      request.path.startsWith('/uploads/') ||
      request.path === '/health' ||
      request.path.startsWith('/health/') ||
      request.path === '/readyz' ||
      request.path.startsWith('/readyz/')
    ) {
      return next();
    }
    // 点号路径（/.env、/../server/.env 归一化后的 /server/.env 等）不落入 SPA，避免误把 index 当作配置。
    if (isDotOrTraversalPath(request.path)) return next();
    if (!request.accepts('html')) return next();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    // 使用固定相对文件名 + 显式 root，避免 Express 5/send 在部分生产环境
    // 对绝对路径 sendFile 抛 NotFoundError；root 同时锁死可访问目录。
    response.sendFile('index.html', { root: demoRoot });
  });
}

/**
 * C5-A2：同源托管只读管理页（/admin）。
 *
 * 边界：
 * - 只挂载在 `/admin` 前缀下，**不接管** `/api/v1/**`、cloud-demo 根路径与 ZIP 下载路由；
 * - 静态 HTML 可以公开加载，但所有真实数据都必须走受保护的 `/api/v1/admin/**`；
 * - 只对 `/admin` 与 `/admin/` 返回 index.html；其余 `/admin/*` 未命中一律 404，
 *   避免管理页路径被 cloud-demo 的 SPA 回落吞掉，也避免路径穿越读到目录外文件。
 */
export const ADMIN_ROUTE_PREFIX = '/admin';

export function installAdminStatic(app: INestApplication, distDir: string): void {
  const adminRoot = resolve(distDir);
  const indexFile = join(adminRoot, 'index.html');
  if (!existsSync(indexFile)) {
    throw new Error('CLOUD_ADMIN_DIST_MISSING：CLOUD_ADMIN_DIST_DIR 下缺少 index.html');
  }
  const server = app.getHttpAdapter().getInstance();
  const applyIndexHeaders = (response: Response): void => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    response.setHeader('Referrer-Policy', 'no-referrer');
  };

  server.use(
    ADMIN_ROUTE_PREFIX,
    express.static(adminRoot, {
      index: false,
      // 目录请求不做 301 补斜杠：`/admin` 与 `/admin/` 都由下面的处理器直接返回 index.html。
      redirect: false,
      maxAge: '1h',
      setHeaders: (response: Response, filePath: string) => {
        response.setHeader('X-Content-Type-Options', 'nosniff');
        if (filePath.endsWith('index.html')) applyIndexHeaders(response);
      },
    }),
  );

  server.use(ADMIN_ROUTE_PREFIX, (request: Request, response: Response, next: NextFunction) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return next();
    const subPath = request.path === '' ? '/' : request.path;
    if (subPath === '/' || subPath === '') {
      applyIndexHeaders(response);
      response.sendFile('index.html', { root: adminRoot });
      return;
    }
    // 未命中的 /admin 子路径：明确 404，不回落成任何 HTML，也不继续下探。
    response.status(404).json({ code: 'ADMIN_ASSET_NOT_FOUND', message: '管理页资源不存在。' });
  });
}

export async function bootstrap(): Promise<void> {
  let runtime: CloudRuntimeConfig;
  try {
    runtime = assertCloudRuntimeConfig(process.env);
  } catch (error) {
    if (error instanceof CloudConfigError) {
      process.stderr.write(`[server] 配置校验失败，拒绝启动：${error.issues.map((issue) => issue.code).join(', ')}\n`);
      process.exit(1);
    }
    throw error;
  }

  // 关闭 Nest 内置 body parser，改为按路由前缀配置，避免 agent 图片请求被 100kb 限制拦成 413。
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  const expressApp = app.getHttpAdapter().getInstance();
  // 只有显式配置了可信代理层数才读取 X-Forwarded-*；默认不信任任何转发头。
  if (runtime.trustProxyHops > 0) expressApp.set('trust proxy', runtime.trustProxyHops);
  app.setGlobalPrefix('api/v1');
  const uploadDirectory = resolveMediaStorageDirectory();
  mkdirSync(uploadDirectory, { recursive: true });
  app.use('/uploads', express.static(uploadDirectory, { maxAge: '1d', immutable: true }));
  const allowedOrigins = resolveAllowedOrigins();
  app.enableCors({
    // B2：显式来源白名单（DESKTOP_ORIGIN / CORS_ALLOWED_ORIGINS），不再反射任意来源。
    // 无 Origin 的请求（桌面主进程 fetch、curl）本来就不受 CORS 约束，交给鉴权处理。
    origin: (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalized = String(origin).trim().replace(/\/+$/, '');
      callback(null, allowedOrigins.includes(normalized));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    // P5：桌面端 agent-run transport 用 `X-Request-Id` 传 requestId
    // （见 src/services/agentTurn/agentRunTransport.js）。旧白名单只有 `X-Agent-Request-Id`，
    // 预检虽通过，实际请求仍被浏览器判 CORS 失败（net::ERR_FAILED），
    // 表现为「整理资料」永久失败。两个名字都放行，兼容既有调用方。
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Agent-Contract', 'X-Agent-Request-Id', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id'],
  });
  app.use(createOriginGuard(allowedOrigins));
  configureBodyParsers(app);
  // /admin 必须先于 cloud-demo 静态托管安装：否则 /admin 会被 Demo 的 SPA 回落吞掉。
  if (runtime.adminDistDir) installAdminStatic(app, runtime.adminDistDir);
  if (runtime.demoDistDir) installDemoStatic(app, runtime.demoDistDir);

  // 优雅停止：先停止接收新请求，再等待 Nest 关闭（Prisma 断开、连接释放）。
  // 15s 内没关完按失败退出；关闭本身抛错也以非 0 退出，交给 systemd 记录。
  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    process.stdout.write(`[server] 收到 ${signal}，开始优雅停止\n`);
    const force = setTimeout(() => {
      process.stderr.write('[server] 优雅停止超时（15s），强制退出\n');
      process.exit(1);
    }, 15_000);
    force.unref();
    try {
      await app.close();
      clearTimeout(force);
      process.stdout.write('[server] 已停止\n');
      process.exit(0);
    } catch (error) {
      clearTimeout(force);
      process.stderr.write(`[server] 停止失败：${String((error as Error)?.message ?? error).split('\n')[0]}\n`);
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, resolveListenHost());
}

// 仅在被直接执行时启动；被测试 import 时不监听端口。
if (typeof require !== 'undefined' && require.main === module) {
  void bootstrap();
}
