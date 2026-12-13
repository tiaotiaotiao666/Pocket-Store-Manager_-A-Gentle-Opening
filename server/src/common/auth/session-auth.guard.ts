import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { PrismaService } from '../../database/prisma.service';
import { AppError, ErrorMessages } from '../http/app-error';
import { applyRequestId } from '../http/request-context';
import type { AppRequest } from '../http/request-context';

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function readBearerToken(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 2) return null;
  if (parts[0].toLowerCase() !== 'bearer') return null;
  if (!/^[A-Za-z0-9\-._~+/]+=*$/.test(parts[1])) return null;
  return parts[1];
}

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<AppRequest>();
    const response = http.getResponse<Response>();
    applyRequestId(request, response);

    const authorization = request.headers.authorization;
    if (typeof authorization !== 'string' || !authorization.trim()) {
      throw new AppError(401, 'AUTH_REQUIRED', ErrorMessages.AUTH_REQUIRED);
    }

    const token = readBearerToken(authorization);
    if (!token) {
      throw new AppError(401, 'AUTH_INVALID', 'Authorization 头格式无效，请重新登录。');
    }

    const session = await this.prisma.session.findUnique({
      where: { tokenHash: hashSessionToken(token) },
      // 显式 select：会话鉴权不依赖任何新增列，保证「迁移未执行」的旧库仍能登录。
      // 平台管理员身份由 resolvePlatformAdmin() 按用户行单独复核（仅管理路由调用）。
      select: {
        id: true,
        expiresAt: true,
        user: { select: { id: true, displayName: true } },
      },
    });

    if (!session || session.expiresAt.getTime() <= Date.now()) {
      throw new AppError(401, 'AUTH_INVALID', ErrorMessages.AUTH_INVALID);
    }

    request.user = {
      id: session.user.id,
      displayName: session.user.displayName,
    };
    request.sessionId = session.id;
    return true;
  }

  /**
   * 解析平台管理员身份（**只读数据库 users 记录**，绝不接受请求侧任何 role 声明）。
   *
   * 与门店 OWNER/STAFF 完全无关：门店成员身份不会让任何人成为平台管理员。
   * 只有 `users.is_platform_admin = 1` 才返回 true。
   */
  async resolvePlatformAdmin(userId: string): Promise<boolean> {
    const rows = (await this.prisma.$queryRawUnsafe(
      'SELECT `is_platform_admin` AS `flag` FROM `users` WHERE `id` = ? LIMIT 1',
      userId,
    )) as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return false;
    const flag = row.flag;
    if (flag === true || flag === 1) return true;
    if (typeof flag === 'bigint') return flag === BigInt(1);
    if (typeof flag === 'string') return flag === '1' || flag.toLowerCase() === 'true';
    if (typeof flag === 'number') return flag === 1;
    return false;
  }
}