/**
 * 平台管理员专用 Guard（只用于 /api/v1/admin/** 只读接口）。
 *
 * 判定顺序与结论：
 * - 无 Session / Session 无效 → 401（沿用 SessionAuthGuard 的既有错误体）；
 * - 普通用户 → 403 `PLATFORM_ADMIN_REQUIRED`；
 * - 门店 OWNER/STAFF 但不是平台管理员 → 同样 403（门店身份不产生平台管理员权限）；
 * - `users.is_platform_admin = 1` → 允许。
 *
 * 管理员身份**只从数据库用户记录读取**（SessionAuthGuard.resolvePlatformAdmin），
 * 绝不读取请求头、请求体或任何 `role=admin` 声明。
 *
 * 每次拒绝都会写一条 AdminAuditLog（outcome=denied）；审计写入失败不会把 401/403 变成 500。
 */

import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { AdminAuditService } from '../../admin/admin-audit.service';
import { AppError } from '../http/app-error';
import { applyRequestId, type AppRequest } from '../http/request-context';
import { SessionAuthGuard } from './session-auth.guard';

export const PLATFORM_ADMIN_REQUIRED_CODE = 'PLATFORM_ADMIN_REQUIRED';
export const PLATFORM_ADMIN_VERIFY_UNAVAILABLE_CODE = 'PLATFORM_ADMIN_VERIFY_UNAVAILABLE';
export const ADMIN_ACCESS_DENIED_ACTION = 'admin.access.denied';

@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(
    private readonly sessionAuth: SessionAuthGuard,
    private readonly audit: AdminAuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<AppRequest>();
    applyRequestId(request, http.getResponse());

    const route = readRoute(request);
    const requestId = typeof request.requestId === 'string' ? request.requestId : null;

    try {
      await this.sessionAuth.canActivate(context);
    } catch (error) {
      await this.audit.record({
        actorUserId: null,
        requestId,
        action: ADMIN_ACCESS_DENIED_ACTION,
        targetType: 'route',
        targetId: route,
        outcome: 'denied',
        route,
      });
      throw error;
    }

    const userId = request.user?.id ?? null;
    if (!userId) {
      await this.audit.record({
        actorUserId: null,
        requestId,
        action: ADMIN_ACCESS_DENIED_ACTION,
        targetType: 'route',
        targetId: route,
        outcome: 'denied',
        route,
      });
      throw new AppError(401, 'AUTH_INVALID', '登录状态已失效，请重新登录。');
    }

    let isAdmin = false;
    try {
      isAdmin = await this.sessionAuth.resolvePlatformAdmin(userId);
    } catch (error) {
      await this.audit.record({
        actorUserId: userId,
        requestId,
        action: ADMIN_ACCESS_DENIED_ACTION,
        targetType: 'route',
        targetId: route,
        outcome: 'error',
        route,
      });
      // 无法核实管理员身份 → 失败关闭（拒绝），并给出可区分的稳定错误码。
      throw new AppError(
        503,
        PLATFORM_ADMIN_VERIFY_UNAVAILABLE_CODE,
        '平台管理员身份暂时无法核实，请稍后重试。',
      );
    }

    if (!isAdmin) {
      await this.audit.record({
        actorUserId: userId,
        requestId,
        action: ADMIN_ACCESS_DENIED_ACTION,
        targetType: 'route',
        targetId: route,
        outcome: 'denied',
        route,
      });
      throw new AppError(403, PLATFORM_ADMIN_REQUIRED_CODE, '该接口仅限平台管理员访问。');
    }

    return true;
  }
}

function readRoute(request: AppRequest): string {
  const raw = typeof request.originalUrl === 'string' && request.originalUrl
    ? request.originalUrl
    : typeof request.url === 'string'
      ? request.url
      : '';
  return (raw.split('?')[0] ?? '').slice(0, 128);
}
