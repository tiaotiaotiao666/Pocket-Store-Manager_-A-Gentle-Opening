/**
 * 迁移版本检查（C2-P）。
 *
 * 口径：期望版本来自仓库里的 `server/prisma/expected-migrations.json`（构建时生成），
 * 实际版本来自数据库 `_prisma_migrations`。三类异常分开报告：
 * - `pending`：清单里有、数据库没应用；
 * - `mismatch`：数据库多出未知迁移，或已应用迁移的 checksum 与清单不一致；
 * - `unavailable`：数据库连不上（此时绝不能报 ready）。
 *
 * 健康页只展示计数与状态，不展示迁移名列表（避免把内部 schema 细节当公开信息）。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { repoPath } from './cloud-export.contract';

export interface MigrationRecord {
  name: string;
  checksum: string;
  applied: boolean;
}

export interface MigrationStatus {
  status: 'ok' | 'pending' | 'mismatch' | 'unavailable' | 'not_initialized';
  expectedCount: number;
  appliedCount: number;
  pendingCount: number;
  pending: string[];
  checksumMismatch: string[];
  unknownApplied: string[];
}

interface ExpectedMigration {
  name: string;
  sha256: string;
}

export function readExpectedMigrations(): ExpectedMigration[] {
  const file = process.env.CLOUD_EXPORT_MIGRATION_MANIFEST
    ? process.env.CLOUD_EXPORT_MIGRATION_MANIFEST.trim()
    : repoPath('server', 'prisma', 'expected-migrations.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { migrations?: ExpectedMigration[] };
  if (!Array.isArray(parsed.migrations)) throw new Error('迁移清单缺少 migrations 数组');
  return parsed.migrations;
}

interface MigrationClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

const SELECT_APPLIED =
  'SELECT migration_name, checksum FROM `_prisma_migrations` WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL';

export async function checkMigrationStatus(
  prisma: MigrationClient,
  expected?: ExpectedMigration[],
): Promise<MigrationStatus> {
  const expectedList = expected ?? readExpectedMigrations();
  let rows: Array<{ migration_name: unknown; checksum: unknown }>;
  try {
    rows = await prisma.$queryRawUnsafe<Array<{ migration_name: unknown; checksum: unknown }>>(SELECT_APPLIED);
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    if (/doesn't exist|does not exist|Unknown table|no such table/i.test(message)) {
      return {
        status: 'not_initialized',
        expectedCount: expectedList.length,
        appliedCount: 0,
        pendingCount: expectedList.length,
        pending: expectedList.map((item) => item.name),
        checksumMismatch: [],
        unknownApplied: [],
      };
    }
    return {
      status: 'unavailable',
      expectedCount: expectedList.length,
      appliedCount: 0,
      pendingCount: expectedList.length,
      pending: [],
      checksumMismatch: [],
      unknownApplied: [],
    };
  }

  const applied = new Map(rows.map((row) => [String(row.migration_name), String(row.checksum)]));
  const pending: string[] = [];
  const checksumMismatch: string[] = [];
  for (const item of expectedList) {
    const checksum = applied.get(item.name);
    if (checksum === undefined) pending.push(item.name);
    else if (checksum !== item.sha256) checksumMismatch.push(item.name);
  }
  const expectedNames = new Set(expectedList.map((item) => item.name));
  const unknownApplied = [...applied.keys()].filter((name) => !expectedNames.has(name));
  const status = pending.length === 0 && checksumMismatch.length === 0 && unknownApplied.length === 0 ? 'ok' : 'mismatch';
  return {
    status,
    expectedCount: expectedList.length,
    appliedCount: applied.size,
    pendingCount: pending.length,
    pending,
    checksumMismatch,
    unknownApplied,
  };
}

/** 部署脚本的稳定入口：`node -e` 之外也可直接调用。 */
export function migrationManifestPath(...segments: string[]): string {
  return join(repoPath('server', 'prisma'), ...segments);
}
