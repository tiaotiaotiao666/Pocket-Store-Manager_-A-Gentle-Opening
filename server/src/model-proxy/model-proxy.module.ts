/**
 * 纯模型代理模块（供 C5-A2 使用）。
 */

import { Module } from '@nestjs/common';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
import { PrismaModule } from '../database/prisma.module';
import { ModelGatewayModule } from '../model-gateway/model-gateway.module';
import { ModelProxyController } from './model-proxy.controller';
import { ModelProxyService } from './model-proxy.service';

@Module({
  imports: [PrismaModule, ModelGatewayModule],
  controllers: [ModelProxyController],
  providers: [ModelProxyService, SessionAuthGuard],
  exports: [ModelProxyService],
})
export class ModelProxyModule {}
