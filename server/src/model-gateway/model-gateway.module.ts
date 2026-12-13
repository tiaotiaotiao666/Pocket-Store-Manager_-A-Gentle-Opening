/**
 * ModelGateway 模块（全局）。
 *
 * 之所以 @Global：所有业务模块（Agent / Generation / 纯模型代理）都必须拿到
 * 同一个 Gateway 实例，保证「唯一出口」不是靠各模块自觉。
 */

import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { PrismaModule } from '../database/prisma.module';
import { ModelCallLogRepository } from './model-call-log.repository';
import { ModelGateway } from './model-gateway.service';
import { MODEL_GATEWAY_RAW_FETCH, type GatewayFetch } from './model-gateway.tokens';
import { ModelQuotaService } from './model-quota.service';
import { ModelRequestContextInterceptor } from './model-request-context';

/** 默认用 Node 全局 fetch 发真实上游请求（测试通过 MODEL_GATEWAY_RAW_FETCH 注入 stub）。 */
const defaultRawFetch: GatewayFetch = (input, init) => globalThis.fetch(input, init);

@Global()
@Module({
  imports: [PrismaModule],
  providers: [
    ModelCallLogRepository,
    ModelQuotaService,
    ModelGateway,
    { provide: MODEL_GATEWAY_RAW_FETCH, useValue: defaultRawFetch },
    // 把 requestId / userId / sessionId / route 放进 ALS，供 Gateway 写台账与配额。
    { provide: APP_INTERCEPTOR, useClass: ModelRequestContextInterceptor },
  ],
  exports: [ModelGateway, ModelQuotaService, ModelCallLogRepository, MODEL_GATEWAY_RAW_FETCH],
})
export class ModelGatewayModule {}
