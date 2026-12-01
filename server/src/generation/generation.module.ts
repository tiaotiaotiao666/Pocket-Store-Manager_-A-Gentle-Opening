import { Module } from '@nestjs/common';
import { AgentAuthGuard } from '../agent/agent-auth.guard';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
import { GenerationController } from './generation.controller';
import { ModelProviderService } from './model-provider.service';
import { PosterGenerationService } from './poster-generation.service';

/**
 * C0-A：`icons` / `recommend-style` / `images` 三条旧计费路由现在由 `AgentAuthGuard`
 * 保护（控制器上的 `@UseGuards` 需要在这里能解析出该 guard 的依赖）。
 */
@Module({
  controllers: [GenerationController],
  providers: [ModelProviderService, PosterGenerationService, SessionAuthGuard, AgentAuthGuard],
})
export class GenerationModule {}
