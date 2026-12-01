/**
 * 云端演示的公开入口（不需要会话）。
 *
 * - `GET /cloud-export/meta`：页面启动时读取合同版本/构建 SHA/能力开关；
 * - `POST /cloud-export/demo/login`：用访问码换真实会话（仅 cloud profile + 显式开关）。
 *
 * 这两个接口都不返回密钥、连接串、绝对路径或 Worker 内部信息。
 */

import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';

import { CloudExportService } from './cloud-export.service';

@Controller('cloud-export')
export class CloudExportPublicController {
  constructor(private readonly service: CloudExportService) {}

  @Get('meta')
  meta(): Record<string, unknown> {
    return this.service.getPublicMeta();
  }

  @Post('demo/login')
  @HttpCode(200)
  demoLogin(@Body() body: unknown): Promise<Record<string, unknown>> {
    const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    return this.service.demoLogin(record.accessCode);
  }
}
