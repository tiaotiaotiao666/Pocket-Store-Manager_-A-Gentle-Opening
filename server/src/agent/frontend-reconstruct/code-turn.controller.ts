import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { resolveRequestId } from '../../common/request-id';
import { AgentAuthGuard } from '../agent-auth.guard';
import { AgentExceptionFilter } from '../agent-exception.filter';
import { CodeTurnService } from './code-turn.service';
import type { CodeTurnResponse } from './code-edit-schema';

/**
 * `POST /api/v1/agent/frontend-reconstruct/code-turn`（frontend-code-edit.v1 的 code-edit.v1 提案入口）。
 *
 * 与 `/agent/run`、`/agent/frontend-reconstruct` 完全一致的边界：
 * - `AgentAuthGuard`：生产/显式开关下必须店主身份；
 * - `X-Request-Id` 由 `resolveRequestId` 生成/透传并回写响应头；
 * - `AgentExceptionFilter`：统一 `{ code, message, requestId }`，不回堆栈/上游正文/源码；
 * - 请求体上限由 `main.ts` 对 `/api/v1/agent` 统一配置（2 MiB）。
 *
 * 响应只有 `{ contractVersion, outcome:"proposal", requestId, turn, proposal, trace, meta }`：
 * 服务端不写盘、不编译、不返回 `applied`、不返回绝对路径。
 */
@Controller('agent')
@UseGuards(AgentAuthGuard)
@UseFilters(AgentExceptionFilter)
export class CodeTurnController {
  constructor(@Inject(CodeTurnService) private readonly codeTurn: CodeTurnService) {}

  @Post('frontend-reconstruct/code-turn')
  @HttpCode(200)
  async runCodeTurn(
    @Body() body: unknown,
    @Req() request: Request & { requestId?: string },
    @Res({ passthrough: true }) response: Response,
  ): Promise<CodeTurnResponse> {
    const requestId = resolveRequestId(
      request.headers as unknown as Record<string, unknown>,
      request.requestId,
    );
    request.requestId = requestId;
    response.setHeader('X-Request-Id', requestId);

    const abort = new AbortController();
    const onClose = (): void => {
      if (!response.writableEnded) abort.abort();
    };
    response.once('close', onClose);
    try {
      return await this.codeTurn.run(body, { requestId, signal: abort.signal });
    } finally {
      response.removeListener('close', onClose);
    }
  }
}
