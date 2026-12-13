import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
import { ModelGateway } from '../model-gateway/model-gateway.service';
import { AgentAuthGuard } from './agent-auth.guard';
import { AgentController } from './agent.controller';
import { AgentService } from './agent.service';
import { AppAssistantController } from './app-assistant/controller';
import { AppAssistantService } from './app-assistant/service';
import { createAgentLogSink } from './agent-runtime.logger';
import { AGENT_CHAT_MODEL, AGENT_FETCH, AGENT_PROVIDER } from './agent.types';
import { FrontendReconstructController } from './frontend-reconstruct/controller';
import { FrontendReconstructService } from './frontend-reconstruct/service';
import { CodeTurnController } from './frontend-reconstruct/code-turn.controller';
import { CodeTurnService } from './frontend-reconstruct/code-turn.service';
import { TemplateCandidatesController } from './presentation/template-candidates.controller';
import { TemplateCandidatesService } from './presentation/template-candidates.service';
import { TemplateReviseController } from './presentation/template-revise.controller';
import { TemplateReviseService } from './presentation/template-revise.service';
import { DeepseekPresentationProvider } from './presentation/template-revise.provider';
import type { AgentFetch } from './provider/agent-provider.interface';
import { DeepseekAgentProvider } from './provider/deepseek-agent.provider';
import { DeepseekChatModel, readDeepseekChatSettings } from './runtime';
import { StoreSetupAgentController } from './store-setup/store-setup.controller';
import { StoreSetupAgentService } from './store-setup/store-setup.service';
import { WorkspaceAgentModule } from './workspace/workspace-agent.module';

/**
 * 默认 fetch：真实运行走统一 ModelGateway（唯一模型出口）。
 *
 * 测试仍然可以通过覆盖 `AGENT_FETCH` 注入 stub（既有测试全部依赖这一点）；
 * 但生产装配里 AGENT_FETCH 就是 Gateway 的出口，Provider 不再直接碰全局 fetch。
 */
const agentModelLogger = new Logger('AgentModel');

@Module({
  imports: [WorkspaceAgentModule],
  controllers: [
    AgentController,
    StoreSetupAgentController,
    AppAssistantController,
    TemplateReviseController,
    TemplateCandidatesController,
    FrontendReconstructController,
    CodeTurnController,
  ],
  providers: [
    AgentService,
    StoreSetupAgentService,
    AppAssistantService,
    TemplateReviseService,
    TemplateCandidatesService,
    FrontendReconstructService,
    CodeTurnService,
    DeepseekAgentProvider,
    DeepseekPresentationProvider,
    SessionAuthGuard,
    AgentAuthGuard,
    { provide: AGENT_PROVIDER, useExisting: DeepseekAgentProvider },
    {
      // C5-A1：Agent 侧所有上游模型请求统一经过 ModelGateway（台账 + 配额 + 脱敏）。
      provide: AGENT_FETCH,
      useFactory: (gateway: ModelGateway): AgentFetch =>
        gateway.createFetch({ provider: 'deepseek', operation: 'agent-chat' }) as AgentFetch,
      inject: [ModelGateway],
    },
    {
      provide: AGENT_CHAT_MODEL,
      useFactory: (config: ConfigService, agentFetch: AgentFetch) =>
        new DeepseekChatModel({
          fetch: agentFetch,
          settings: () => readDeepseekChatSettings((key) => config.get(key)),
          logger: createAgentLogSink(agentModelLogger),
        }),
      inject: [ConfigService, AGENT_FETCH],
    },
  ],
  exports: [
    AgentService,
    StoreSetupAgentService,
    AppAssistantService,
    DeepseekAgentProvider,
    DeepseekPresentationProvider,
  ],
})
export class AgentModule {}
