/**
 * `POST /api/v1/model-proxy/chat`（model-proxy.v1）。
 *
 * 只经过 SessionAuthGuard（店主/云端会话），不是平台管理员接口。
 * 本阶段只有服务端接口与测试，不修改 desktop/ 与 src/ 的 Electron direct 通道。
 */

import { Body, Controller, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
import { applyRequestId, type AppRequest } from '../common/http/request-context';
import { ModelProxyService } from './model-proxy.service';

@Controller('model-proxy')
@UseGuards(SessionAuthGuard)
export class ModelProxyController {
  constructor(private readonly proxy: ModelProxyService) {}

  @Post('chat')
  @HttpCode(200)
  async chat(
    @Body() body: unknown,
    @Req() request: AppRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const requestId = applyRequestId(request, response);
    const headerLength = Number(request.headers['content-length']);
    const contentLength = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : undefined;
    return this.proxy.chat({ body, requestId, contentLength });
  }
}
