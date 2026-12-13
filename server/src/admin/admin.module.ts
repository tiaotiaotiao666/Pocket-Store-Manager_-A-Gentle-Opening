/**
 * 管理端模块（只读 API + 平台管理员 Guard + 审计）。
 *
 * 不包含 /admin 前端页面；本阶段只有 API。
 */

import { Module } from '@nestjs/common';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
import { PlatformAdminGuard } from '../common/auth/platform-admin.guard';
import { PrismaModule } from '../database/prisma.module';
import { ModelGatewayModule } from '../model-gateway/model-gateway.module';
import { AdminAuditService } from './admin-audit.service';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';

@Module({
  imports: [PrismaModule, ModelGatewayModule],
  controllers: [AdminController],
  providers: [AdminService, AdminAuditService, SessionAuthGuard, PlatformAdminGuard],
  exports: [AdminAuditService],
})
export class AdminModule {}
