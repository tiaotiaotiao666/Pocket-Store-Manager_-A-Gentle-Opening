/**
 * 只读管理 API（/api/v1/admin/**）。
 *
 * - 全部由 PlatformAdminGuard 保护：无 Session 401；普通用户 / 门店 Owner 403。
 * - 只有 GET，没有写操作（Provider 密钥替换、用户/任务状态修改都不在本阶段）。
 * - 每个接口成功访问都会写一条 AdminAuditLog（管理员接口访问审计）。
 */

import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { PlatformAdminGuard } from '../common/auth/platform-admin.guard';
import type { AppRequest } from '../common/http/request-context';
import { AdminAuditService } from './admin-audit.service';
import { parseAdminQuery } from './admin-query';
import { AdminService } from './admin.service';

@Controller('admin')
@UseGuards(PlatformAdminGuard)
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get('overview')
  async overview(@Req() request: AppRequest) {
    return this.read(request, 'admin.overview.read', () => this.admin.overview());
  }

  @Get('model-calls')
  async modelCalls(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    const parsed = parseAdminQuery(query, {
      filters: {
        from: { kind: 'datetime' },
        to: { kind: 'datetime' },
        provider: { kind: 'token' },
        model: { kind: 'token' },
        operation: { kind: 'token' },
        status: { kind: 'enum', values: ['success', 'failed'] },
      },
    });
    return this.read(request, 'admin.model-calls.read', () =>
      this.admin.modelCalls({
        page: parsed.page,
        pageSize: parsed.pageSize,
        from: parsed.values.from,
        to: parsed.values.to,
        provider: parsed.values.provider,
        model: parsed.values.model,
        operation: parsed.values.operation,
        status: parsed.values.status,
      }),
    );
  }

  @Get('providers')
  async providers(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    parseAdminQuery(query);
    return this.read(request, 'admin.providers.read', () => this.admin.providers());
  }

  @Get('quotas')
  async quotas(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    const parsed = parseAdminQuery(query);
    return this.read(request, 'admin.quotas.read', () => this.admin.quotas(parsed.page, parsed.pageSize));
  }

  @Get('audit-logs')
  async auditLogs(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    const parsed = parseAdminQuery(query, { filters: { action: { kind: 'token' } } });
    return this.read(request, 'admin.audit-logs.read', () =>
      this.admin.auditLogs(parsed.page, parsed.pageSize, parsed.values.action ?? null),
    );
  }

  @Get('jobs')
  async jobs(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    const parsed = parseAdminQuery(query);
    return this.read(request, 'admin.jobs.read', () => this.admin.jobs(parsed.page, parsed.pageSize));
  }

  @Get('artifacts')
  async artifacts(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    const parsed = parseAdminQuery(query);
    return this.read(request, 'admin.artifacts.read', () => this.admin.artifacts(parsed.page, parsed.pageSize));
  }

  /**
   * 统一读路径：成功写 allowed 审计；查询失败写 error 审计后原样抛出。
   *
   * 失败也要留痕：管理接口「访问了但报错」同样是管理员行为，不能因为 500 就消失。
   */
  private async read<T>(request: AppRequest, action: string, run: () => Promise<T> | T): Promise<T> {
    try {
      const data = await run();
      await this.recordAccess(request, action, 'allowed');
      return data;
    } catch (error) {
      await this.recordAccess(request, action, 'error').catch(() => {});
      throw error;
    }
  }

  private async recordAccess(request: AppRequest, action: string, outcome: 'allowed' | 'error'): Promise<void> {
    const route = typeof request.originalUrl === 'string' ? request.originalUrl.split('?')[0] ?? '' : '';
    await this.audit.record({
      actorUserId: request.user?.id ?? null,
      requestId: typeof request.requestId === 'string' ? request.requestId : null,
      action,
      targetType: 'route',
      targetId: route.slice(0, 64),
      outcome,
      route: route.slice(0, 128),
    });
  }
}
