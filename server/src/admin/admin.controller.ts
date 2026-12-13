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
    const data = await this.admin.overview();
    await this.recordAccess(request, 'admin.overview.read');
    return data;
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
    const data = await this.admin.modelCalls({
      page: parsed.page,
      pageSize: parsed.pageSize,
      from: parsed.values.from,
      to: parsed.values.to,
      provider: parsed.values.provider,
      model: parsed.values.model,
      operation: parsed.values.operation,
      status: parsed.values.status,
    });
    await this.recordAccess(request, 'admin.model-calls.read');
    return data;
  }

  @Get('providers')
  async providers(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    parseAdminQuery(query);
    const data = this.admin.providers();
    await this.recordAccess(request, 'admin.providers.read');
    return data;
  }

  @Get('quotas')
  async quotas(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    const parsed = parseAdminQuery(query);
    const data = await this.admin.quotas(parsed.page, parsed.pageSize);
    await this.recordAccess(request, 'admin.quotas.read');
    return data;
  }

  @Get('audit-logs')
  async auditLogs(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    const parsed = parseAdminQuery(query, { filters: { action: { kind: 'token' } } });
    const data = await this.admin.auditLogs(parsed.page, parsed.pageSize, parsed.values.action ?? null);
    await this.recordAccess(request, 'admin.audit-logs.read');
    return data;
  }

  @Get('jobs')
  async jobs(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    parseAdminQuery(query);
    const data = await this.admin.jobs();
    await this.recordAccess(request, 'admin.jobs.read');
    return data;
  }

  @Get('artifacts')
  async artifacts(@Req() request: AppRequest, @Query() query: Record<string, unknown>) {
    parseAdminQuery(query);
    const data = await this.admin.artifacts();
    await this.recordAccess(request, 'admin.artifacts.read');
    return data;
  }

  private async recordAccess(request: AppRequest, action: string): Promise<void> {
    const route = typeof request.originalUrl === 'string' ? request.originalUrl.split('?')[0] ?? '' : '';
    await this.audit.record({
      actorUserId: request.user?.id ?? null,
      requestId: typeof request.requestId === 'string' ? request.requestId : null,
      action,
      targetType: 'route',
      targetId: route.slice(0, 64),
      outcome: 'allowed',
      route: route.slice(0, 128),
    });
  }
}
