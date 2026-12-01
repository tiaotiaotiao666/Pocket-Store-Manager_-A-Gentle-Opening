import { Controller, Get } from '@nestjs/common';

import { resolveBuildInfo } from './common/config/build-info';
import { normalizeServerProfile } from './common/config/server-profile';

/**
 * 存活探针（liveness）。
 *
 * 这里**只**回答「进程还在不在、跑的是哪个 commit」，不做数据库/迁移/Worker 检查：
 * 那些属于 `/api/v1/readyz`。把存活与就绪分开，才能区分「进程活着但还不能接流量」。
 */
@Controller('health')
export class HealthController {
  @Get()
  check(): Record<string, unknown> {
    const build = resolveBuildInfo();
    return {
      status: 'ok',
      mode: 'liveness',
      service: 'smart-store-server',
      environment: process.env.NODE_ENV ?? 'development',
      profile: normalizeServerProfile(process.env.SERVER_PROFILE, process.env.PLATFORM_PROFILE),
      buildSha: build.sha,
      builtAt: build.builtAt,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }
}
