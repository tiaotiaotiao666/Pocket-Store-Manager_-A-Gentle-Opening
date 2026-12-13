/**
 * 模型调用的请求上下文（AsyncLocalStorage）。
 *
 * 为什么需要它：模型调用发生在 Provider / 适配器内部，拿不到 Express 请求对象；
 * 但台账与配额必须知道「这次调用属于谁」。这里在拦截器里把
 * requestId / userId / sessionId / route 放进 ALS，Gateway 在真正发请求时读取。
 *
 * 安全边界：只放标识，不放 token、openId、请求体或任何用户原文。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Observable } from 'rxjs';
import type { AppRequest } from '../common/http/request-context';

export interface ModelRequestContext {
  requestId: string | null;
  userId: string | null;
  sessionId: string | null;
  route: string | null;
}

const storage = new AsyncLocalStorage<ModelRequestContext>();

export function currentModelRequestContext(): ModelRequestContext | undefined {
  return storage.getStore();
}

/** 在指定上下文中执行（测试与 Worker 直接调用 Gateway 时使用）。 */
export function runWithModelRequestContext<T>(context: ModelRequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** 配额主体：真实用户按 userId 累计；无法归属时落到单一 anonymous 桶（新建会话不会清零）。 */
export function resolveQuotaSubjectKey(context: ModelRequestContext | undefined): string {
  const userId = context?.userId;
  if (typeof userId === 'string' && userId.trim()) return `user:${userId.trim()}`;
  return 'anonymous';
}

/**
 * 全局拦截器：把当前 HTTP 请求的身份写进 ALS。
 *
 * 拦截器在 Guard 之后执行，因此 SessionAuthGuard / AgentAuthGuard 已经把
 * `request.user` / `request.sessionId` 填好；这里只读，不改鉴权结论。
 */
@Injectable()
export class ModelRequestContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType<string>() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<AppRequest>();
    const modelContext: ModelRequestContext = {
      requestId: typeof request?.requestId === 'string' ? request.requestId : null,
      userId: typeof request?.user?.id === 'string' ? request.user.id : null,
      sessionId: typeof request?.sessionId === 'string' ? request.sessionId : null,
      route: readRoute(request),
    };
    return storage.run(modelContext, () => next.handle());
  }
}

function readRoute(request: AppRequest | undefined): string | null {
  if (!request) return null;
  const originalUrl = typeof request.originalUrl === 'string' ? request.originalUrl : '';
  const url = typeof request.url === 'string' ? request.url : '';
  const raw = originalUrl || url;
  if (!raw) return null;
  // 去掉 query，避免把任何参数（可能含敏感值）写进台账。
  const path = raw.split('?')[0] ?? '';
  return path.length > 0 ? path.slice(0, 128) : null;
}
