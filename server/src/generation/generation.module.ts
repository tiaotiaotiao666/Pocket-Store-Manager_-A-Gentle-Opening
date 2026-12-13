import { Module } from '@nestjs/common';
import { AgentAuthGuard } from '../agent/agent-auth.guard';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
import { ModelGatewayModule } from '../model-gateway/model-gateway.module';
import { ModelGateway } from '../model-gateway/model-gateway.service';
import { MODEL_GATEWAY_FETCH, type GatewayFetch } from '../model-gateway/model-gateway.tokens';
import { GenerationController } from './generation.controller';
import { ModelProviderService } from './model-provider.service';
import { PosterGenerationService } from './poster-generation.service';

/**
 * C0-A：`icons` / `recommend-style` / `images` 三条旧计费路由现在由 `AgentAuthGuard`
 * 保护（控制器上的 `@UseGuards` 需要在这里能解析出该 guard 的依赖）。
 *
 * C5-A1：两条生图/视觉服务在这里拿到统一 ModelGateway 出口（唯一模型出口）。
 */
@Module({
  imports: [ModelGatewayModule],
  controllers: [GenerationController],
  providers: [
    ModelProviderService,
    PosterGenerationService,
    SessionAuthGuard,
    AgentAuthGuard,
    {
      provide: MODEL_GATEWAY_FETCH,
      useFactory: (gateway: ModelGateway): GatewayFetch => gateway.createFetch({}),
      inject: [ModelGateway],
    },
  ],
})
export class GenerationModule {}
