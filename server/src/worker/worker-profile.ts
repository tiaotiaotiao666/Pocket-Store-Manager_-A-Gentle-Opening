/**
 * Worker 运行环境闸门。
 *
 * Worker 会读快照、跑 Composer、写产物——它一旦在 local profile 下被误启动，就等于把
 * 「本机开发路径」当成云端执行器（回环 baseUrl、共享演示店都可能被写进产物）。
 * 所以这里**硬拒绝启动**：缺 SERVER_PROFILE=cloud 直接退出，不做降级。
 */

import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { normalizeServerProfile } from '../common/config/server-profile';

export const WORKER_PROFILE_EXIT_CODE = 78; // EX_CONFIG

export class WorkerProfileError extends Error {
  readonly code = 'EXPORT_PROFILE_REQUIRED';

  constructor(message: string) {
    super(message);
    this.name = 'WorkerProfileError';
  }
}

export interface WorkerRuntimeConfig {
  profile: 'cloud';
  leaseOwner: string;
  leaseTtlMs: number;
  pollIntervalMs: number;
  workRoot: string;
  artifactRoot: string | null;
}

function readPositiveInt(raw: unknown, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function assertWorkerEnvironment(env: NodeJS.ProcessEnv = process.env): WorkerRuntimeConfig {
  // 只认传入的 env：显式数据源，不偷偷回落到进程环境，避免「测试里看着拒绝、线上却放行」。
  const profile = normalizeServerProfile(env.SERVER_PROFILE ?? env.PLATFORM_PROFILE ?? null);
  if (profile !== 'cloud') {
    throw new WorkerProfileError(
      '云端导出 Worker 只允许在 SERVER_PROFILE=cloud 下启动；当前 profile 不是 cloud，拒绝启动。',
    );
  }
  if (!env.DATABASE_URL || !String(env.DATABASE_URL).trim()) {
    throw new WorkerProfileError('云端导出 Worker 缺少 DATABASE_URL，拒绝启动（不会有内存兜底）。');
  }
  if (env.GENERATION_LEGACY_ROUTES_ENABLED === 'true') {
    throw new WorkerProfileError('云端导出 Worker 禁止与 GENERATION_LEGACY_ROUTES_ENABLED=true 同时使用。');
  }
  const workRootRaw = env.CLOUD_EXPORT_WORK_ROOT && String(env.CLOUD_EXPORT_WORK_ROOT).trim();
  const artifactRootRaw = env.CLOUD_EXPORT_ARTIFACT_ROOT && String(env.CLOUD_EXPORT_ARTIFACT_ROOT).trim();
  return {
    profile: 'cloud',
    leaseOwner: String(env.CLOUD_EXPORT_WORKER_ID || `worker-${process.pid}`).slice(0, 64),
    leaseTtlMs: readPositiveInt(env.CLOUD_EXPORT_LEASE_TTL_MS, 120_000),
    pollIntervalMs: readPositiveInt(env.CLOUD_EXPORT_POLL_INTERVAL_MS, 2000),
    workRoot: resolve(workRootRaw || join(tmpdir(), 'cloud-export-worker')),
    artifactRoot: artifactRootRaw ? resolve(artifactRootRaw) : null,
  };
}
