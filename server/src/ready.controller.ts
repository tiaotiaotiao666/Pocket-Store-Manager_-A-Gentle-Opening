import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';

import { CacheService } from './cache/cache.service';
import { PrismaService } from './database/prisma.service';
import { resolveBuildInfo } from './common/config/build-info';
import { normalizeServerProfile } from './common/config/server-profile';
import { checkDirectoryWritable, validateCloudRuntimeConfig } from './cloud-export/cloud-export.config';
import { checkMigrationStatus, type MigrationStatus } from './cloud-export/migration-status';
import { resolveArtifactStorageRoot } from './cloud-export/artifact-storage';

/**
 * 就绪探针（readiness）。
 *
 * 一次回答六个问题，且每项独立可见：
 * - process：进程活着（能响应即 ok）；
 * - config：必填配置是否有效（只回错误码，不回值/路径）；
 * - database：MySQL 是否可用；
 * - migrations：是否达到仓库期望的迁移版本；
 * - artifactStorage：产物目录是否可写（云 profile 为硬条件）；
 * - worker：最近是否有有效心跳，且构建 SHA 与 API 一致。
 *
 * 云 profile 下任何一项不满足都返回 503 + `status: "not_ready"`，绝不虚报 ready。
 * 本地 profile 仍保留原有语义（数据库可用即 200），避免影响桌面端既有就绪判定；
 * 迁移/Worker 只作为可见字段，不阻断本地开发。
 */
@Controller('readyz')
export class ReadyController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
  ) {}

  @Get()
  async check(@Res() response: Response): Promise<void> {
    const timestamp = new Date().toISOString();
    const build = resolveBuildInfo();
    const profile = normalizeServerProfile(process.env.SERVER_PROFILE, process.env.PLATFORM_PROFILE);
    const isCloud = profile === 'cloud';

    const config = validateCloudRuntimeConfig(process.env, { probeDirectories: true });
    const configCheck = {
      status: config.ok ? 'ok' : 'invalid',
      codes: config.issues.map((issue) => issue.code),
    };

    let database: 'ok' | 'unavailable' = 'unavailable';
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      database = 'ok';
    } catch {
      database = 'unavailable';
    }

    let migrations: MigrationStatus;
    if (database === 'ok') {
      migrations = await checkMigrationStatus(this.prisma);
    } else {
      migrations = {
        status: 'unavailable',
        expectedCount: 0,
        appliedCount: 0,
        pendingCount: 0,
        pending: [],
        checksumMismatch: [],
        unknownApplied: [],
      };
    }
    const migrationCheck = {
      status: migrations.status,
      expectedCount: migrations.expectedCount,
      appliedCount: migrations.appliedCount,
      pendingCount: migrations.pendingCount,
    };

    const storageRoot = resolveArtifactStorageRoot(process.env, process.cwd());
    const storageWritable = checkDirectoryWritable(storageRoot);
    const storageCheck = {
      status: storageWritable ? 'ok' : 'unavailable',
      kind: 'local-dev-disk',
    };

    const workerCheck = await this.readWorkerCheck(build.sha);

    const critical: boolean[] = [database === 'ok'];
    if (isCloud) {
      critical.push(
        config.ok,
        migrations.status === 'ok',
        storageWritable,
        workerCheck.status === 'ok' && workerCheck.buildMatches !== false,
      );
    }
    const ready = critical.every(Boolean);

    response.status(ready ? 200 : 503).json({
      status: ready ? 'ok' : 'not_ready',
      mode: 'readiness',
      profile,
      database,
      cache: this.cache.getMode(),
      buildSha: build.sha,
      checks: {
        process: { status: 'ok' },
        config: configCheck,
        database: { status: database },
        migrations: migrationCheck,
        artifactStorage: storageCheck,
        worker: workerCheck,
      },
      timestamp,
    });
  }

  private async readWorkerCheck(apiBuildSha: string): Promise<{
    status: 'ok' | 'stale' | 'stopped' | 'never' | 'unknown';
    ageSeconds: number | null;
    buildSha: string | null;
    buildMatches: boolean | null;
  }> {
    const staleMs = Number(process.env.CLOUD_WORKER_HEARTBEAT_STALE_MS ?? 30000);
    const threshold = Number.isFinite(staleMs) && staleMs > 0 ? staleMs : 30000;
    try {
      const rows = await this.prisma.$queryRawUnsafe<
        Array<{ worker_id: unknown; build_sha: unknown; status: unknown; last_seen_at: unknown }>
      >(
        'SELECT worker_id, build_sha, status, last_seen_at FROM `cloud_worker_heartbeats` ORDER BY last_seen_at DESC LIMIT 1',
      );
      if (rows.length === 0) {
        return { status: 'never', ageSeconds: null, buildSha: null, buildMatches: null };
      }
      const row = rows[0];
      const lastSeen = row.last_seen_at instanceof Date ? row.last_seen_at : new Date(String(row.last_seen_at));
      const ageSeconds = Math.max(0, Math.round((Date.now() - lastSeen.getTime()) / 1000));
      const workerBuild = String(row.build_sha);
      const buildMatches = apiBuildSha === 'unknown' ? null : workerBuild === apiBuildSha;
      const state = String(row.status);
      if (state === 'stopped') {
        return { status: 'stopped', ageSeconds, buildSha: workerBuild, buildMatches };
      }
      return {
        status: ageSeconds * 1000 > threshold ? 'stale' : 'ok',
        ageSeconds,
        buildSha: workerBuild,
        buildMatches,
      };
    } catch {
      // 表不存在通常意味着迁移未应用；此时 migrations.status 已经给出明确原因。
      return { status: 'unknown', ageSeconds: null, buildSha: null, buildMatches: null };
    }
  }
}
