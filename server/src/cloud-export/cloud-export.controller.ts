/**
 * 云端导出 HTTP 入口（cloud-export.v1）。
 *
 * 鉴权：全部走既有 `SessionAuthGuard`（真实 users/sessions 行），不接受任何
 * 自定义身份头；归属判定在 service 里按 owner 做，跨用户一律 403/404。
 */

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import { CurrentUser } from '../common/auth/current-user.decorator';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
import type { AuthenticatedUser } from '../common/http/request-context';
import { CLOUD_EXPORT_CONTRACT_VERSION } from './cloud-export.contract';
import { CloudExportService } from './cloud-export.service';

@Controller('cloud-export')
@UseGuards(SessionAuthGuard)
export class CloudExportController {
  private readonly logger = new Logger('CloudExportController');

  constructor(private readonly service: CloudExportService) {}

  @Post('projects')
  @HttpCode(201)
  createProject(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    return this.service.createProject(user, body);
  }

  @Get('projects')
  listProjects(@CurrentUser() user: AuthenticatedUser): Promise<{ projects: Array<Record<string, unknown>> }> {
    return this.service.listProjects(user);
  }

  @Get('projects/:projectId')
  getProject(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
  ): Promise<Record<string, unknown>> {
    return this.service.getProject(user, projectId);
  }

  @Post('jobs')
  async submit(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Record<string, unknown>> {
    const outcome = await this.service.submit(user, body);
    response.setHeader('X-Export-Contract', CLOUD_EXPORT_CONTRACT_VERSION);
    response.status(outcome.reusedJob ? 200 : 201);
    return { ...outcome.response, reusedJob: outcome.reusedJob };
  }

  @Get('jobs/:jobId')
  getJob(
    @CurrentUser() user: AuthenticatedUser,
    @Param('jobId') jobId: string,
  ): Promise<Record<string, unknown>> {
    return this.service.getJob(user, jobId);
  }

  @Post('jobs/:jobId/cancel')
  @HttpCode(200)
  cancelJob(
    @CurrentUser() user: AuthenticatedUser,
    @Param('jobId') jobId: string,
  ): Promise<Record<string, unknown>> {
    return this.service.cancelJob(user, jobId);
  }

  @Post('jobs/:jobId/retry')
  @HttpCode(200)
  retryJob(
    @CurrentUser() user: AuthenticatedUser,
    @Param('jobId') jobId: string,
  ): Promise<Record<string, unknown>> {
    return this.service.retryJob(user, jobId);
  }

  /** 独立复验：从磁盘上的最终 ZIP 重新计算摘要，返回逐项检查结果。 */
  @Get('jobs/:jobId/verify')
  verifyArtifact(
    @CurrentUser() user: AuthenticatedUser,
    @Param('jobId') jobId: string,
  ): Promise<Record<string, unknown>> {
    return this.service.verifyJobArtifact(user, jobId);
  }

  /** 产物下载：下载前再校验一次归属，产物元数据随响应头一并给出，便于客户端独立复验。 */
  @Get('jobs/:jobId/artifact')
  async downloadArtifact(
    @CurrentUser() user: AuthenticatedUser,
    @Param('jobId') jobId: string,
    @Res() response: Response,
  ): Promise<void> {
    const { artifact, buffer, filename } = await this.service.downloadArtifact(user, jobId);
    response.setHeader('Content-Type', 'application/zip');
    response.setHeader('Content-Length', String(buffer.length));
    response.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    response.setHeader('X-Export-Contract', CLOUD_EXPORT_CONTRACT_VERSION);
    response.setHeader('X-Artifact-Id', artifact.id);
    response.setHeader('X-Artifact-Zip-Sha256', artifact.zipSha256);
    response.setHeader('X-Artifact-Tree-Sha256', artifact.treeSha256);
    response.setHeader('X-Artifact-Storage-Kind', artifact.storageKind);
    this.logger.log(`产物下载 jobId=${jobId} artifactId=${artifact.id} bytes=${buffer.length}`);
    response.end(buffer);
  }
}
