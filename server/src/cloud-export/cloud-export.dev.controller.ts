/**
 * 本地开发登录（**只在 local profile 存在**）。
 *
 * 云 profile 下本文件对应的控制器根本不会被注册（见 cloud-export.module.ts），
 * 所以云端不存在「拿一个 displayName 换会话」的通道；即使注册了，service 也会以
 * `EXPORT_DEV_LOGIN_DISABLED` 拒绝。它创建的是真实 users/sessions 行，不是匿名身份。
 */

import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { CloudExportService } from './cloud-export.service';

@Controller('cloud-export/dev')
export class CloudExportDevController {
  constructor(private readonly service: CloudExportService) {}

  @Post('login')
  @HttpCode(200)
  login(@Body() body: unknown): Promise<Record<string, unknown>> {
    const input = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const displayName = typeof input.displayName === 'string' ? input.displayName : undefined;
    return this.service.devLogin(displayName);
  }
}
