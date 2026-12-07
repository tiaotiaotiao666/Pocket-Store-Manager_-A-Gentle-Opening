import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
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

/** 默认 fetch：真实运行走 Node 全局 fetch；测试通过 AGENT_FETCH 注入 stub。 */
const defaultAgentFetch: AgentFetch = (input, init) => fetch(input, init);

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
    { provide: AGENT_FETCH, useValue: defaultAgentFetch },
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
