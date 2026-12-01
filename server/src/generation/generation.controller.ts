import { Body, Controller, Get, HttpException, HttpStatus, Inject, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AgentAuthGuard } from '../agent/agent-auth.guard';
import { SessionAuthGuard } from '../common/auth/session-auth.guard';
import type { AppRequest } from '../common/http/request-context';
import { ModelProviderService } from './model-provider.service';
import { PosterGenerationService } from './poster-generation.service';
import { buildPosterPrompt } from './poster-prompt';

interface IconGenerationRequest {
  name?: string;
  theme?: string;
  seed?: number;
  referenceImages?: string[];
}

interface StyleRecommendationRequest {
  storeName?: string;
  storeType?: string;
  notes?: string;
  referenceImages?: string[];
}

interface ImageGenerationRequest {
  prompt?: string;
  size?: string;
}

interface PosterPromptRequest {
  storeName?: string;
  storeType?: string;
  styleLabel?: string;
  dishes?: string[];
  userHint?: string;
}

interface PosterGenerationRequest {
  prompt?: string;
  size?: string;
}

/**
 * C0-A：旧计费路由的下线开关。
 *
 * `icons` / `recommend-style` / `images` 在 2026-12-01 的复核里已确认**不在桌面主线上**：
 * 渲染层 icon 走本地占位图（`src/services/imageService.js`），生图统一走
 * `POST /generation/posters`（已带 SessionAuthGuard）。因此默认直接下线为 410，
 * 而不是「补个 guard 继续对外开放」。
 *
 * 需要临时排查时，只有显式设置 `GENERATION_LEGACY_ROUTES_ENABLED=true` 才会真的转发到上游；
 * 即使打开，这三个入口仍然先过 `AgentAuthGuard`（真实调用者身份）+ 计费护栏
 * （`AgentRateLimitGuard` / `AgentConcurrencyInterceptor`，覆盖 `/api/v1/generation/` 写请求）。
 */
export const LEGACY_GENERATION_ROUTES_ENV = 'GENERATION_LEGACY_ROUTES_ENABLED';
export const LEGACY_ROUTE_RETIRED_CODE = 'GENERATION_ROUTE_RETIRED';
const LEGACY_ROUTE_RETIRED_MESSAGE =
  '该生成接口已下线：请改用带鉴权的正式生图入口（/generation/posters），或接入云端生成任务合同。';

function legacyRouteEnabled(): boolean {
  return String(process.env[LEGACY_GENERATION_ROUTES_ENV] ?? '').trim().toLowerCase() === 'true';
}

function assertLegacyRouteEnabled(): void {
  if (legacyRouteEnabled()) return;
  throw new HttpException(
    { code: LEGACY_ROUTE_RETIRED_CODE, message: LEGACY_ROUTE_RETIRED_MESSAGE, retired: true },
    HttpStatus.GONE,
  );
}

@Controller('generation')
export class GenerationController {
  constructor(
    @Inject(ModelProviderService) private readonly modelProvider: ModelProviderService,
    @Inject(PosterGenerationService) private readonly posterService: PosterGenerationService,
  ) {}

  @Get('health')
  status(): { provider: string; configured: boolean; imageModel: boolean; visionModel: boolean; disclaimer: string } {
    return this.modelProvider.status();
  }

  @Get('posters/status')
  posterStatus(): ReturnType<PosterGenerationService['status']> {
    return this.posterService.status();
  }

  @Post('posters/prompt')
  @UseGuards(SessionAuthGuard)
  buildPosterPrompt(@Body() request: PosterPromptRequest): { prompt: string } {
    return { prompt: buildPosterPrompt(request || {}) };
  }

  /**
   * 真实生图。要求本地会话鉴权：没有 Bearer Token 的匿名请求在这里就被挡住，
   * 一个字节的上游请求都不会发出，也就不会消耗第三方 Key。
   */
  @Post('posters')
  @UseGuards(SessionAuthGuard)
  async generatePoster(
    @Req() request: AppRequest & Request,
    @Body() body: PosterGenerationRequest,
  ): Promise<{
    mimeType: 'image/png';
    dataUrl: string;
    bytes: number;
    width: number;
    height: number;
    sha256: string;
    provider: string;
    model: string;
    latencyMs: number;
    requestedSize: string;
    usage: { inputTokens: number; outputTokens: number } | null;
  }> {
    const result = await this.posterService.generate({
      prompt: body?.prompt,
      size: body?.size,
      sessionId: request.sessionId,
    });
    return {
      mimeType: result.mimeType,
      dataUrl: `data:image/png;base64,${result.base64}`,
      bytes: result.bytes,
      width: result.width,
      height: result.height,
      sha256: result.sha256,
      provider: result.provider,
      model: result.model,
      latencyMs: result.latencyMs,
      requestedSize: result.requestedSize,
      usage: result.usage,
    };
  }

  /** 已下线（410）。真实调用者鉴权在前，handler 内部的 410 在后。 */
  @Post('icons')
  @UseGuards(AgentAuthGuard)
  async generateIcon(@Body() request: IconGenerationRequest): Promise<{ dataUrl: string; provider: string; disclaimer: string }> {
    assertLegacyRouteEnabled();
    return this.modelProvider.generateIcon(request);
  }

  /** 已下线（410）。 */
  @Post('recommend-style')
  @UseGuards(AgentAuthGuard)
  async recommendStyle(
    @Body() request: StyleRecommendationRequest,
  ): Promise<{ templateId: string; reason: string; disclaimer: string }> {
    assertLegacyRouteEnabled();
    return this.modelProvider.recommendStyle(request);
  }

  /** 已下线（410）。真实生图请走 `POST /generation/posters`。 */
  @Post('images')
  @UseGuards(AgentAuthGuard)
  async generateImage(@Body() request: ImageGenerationRequest): Promise<{ dataUrl: string; provider: string; disclaimer: string }> {
    assertLegacyRouteEnabled();
    return this.modelProvider.generateImage(request);
  }
}
