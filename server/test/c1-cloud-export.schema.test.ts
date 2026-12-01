/**
 * C1 结构漂移守卫。
 *
 * 三份事实必须对得上：`schema.prisma`（声明）、`migrations/*_c1_cloud_export/migration.sql`（真正建表）、
 * 测试库实际列（执行结果）。任何一处手改漏改都会在这里失败——避免「Prisma 里加了字段但迁移没加，
 * 线上 INSERT 直接炸」这类只在生产发现的问题。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { PrismaClient } from '@prisma/client';
import { SERVER_ROOT, ensureC1TestDatabase, resolveTestDatabaseUrl } from './helpers/c1-cloud-export';

const SCHEMA_PATH = resolve(SERVER_ROOT, 'prisma', 'schema.prisma');
const MIGRATION_PATH = resolve(SERVER_ROOT, 'prisma', 'migrations', '20261201000000_c1_cloud_export', 'migration.sql');

interface TableSpec {
  model: string;
  table: string;
  uniqueKeys: string[][];
}

const TABLES: TableSpec[] = [
  { model: 'CloudProject', table: 'cloud_projects', uniqueKeys: [['ownerId', 'name']] },
  { model: 'CloudExportSnapshot', table: 'cloud_export_snapshots', uniqueKeys: [['projectId', 'specDigest']] },
  { model: 'CloudExportJob', table: 'cloud_export_jobs', uniqueKeys: [['projectId', 'commandId']] },
  { model: 'CloudExportArtifact', table: 'cloud_export_artifacts', uniqueKeys: [['jobId']] },
  { model: 'CloudExportJobEvent', table: 'cloud_export_job_events', uniqueKeys: [] },
  { model: 'CloudAsset', table: 'cloud_assets', uniqueKeys: [['projectId', 'sha256']] },
];

function modelBlocks(schema: string): Map<string, string> {
  const blocks = new Map<string, string>();
  const pattern = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(schema)) !== null) {
    blocks.set(match[1], match[2]);
  }
  return blocks;
}

function modelTableName(block: string): string | null {
  const map = /@@map\("([^"]+)"\)/.exec(block);
  return map ? map[1] : null;
}

function modelFieldColumns(block: string): string[] {
  const columns: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('@@')) continue;
    const match = /^(\w+)\s+([A-Za-z_][\w[\]?()]*)/.exec(line);
    if (!match) continue;
    const field = match[1];
    const explicit = /@map\("([^"]+)"\)/.exec(line);
    if (explicit) columns.push(explicit[1]);
    else columns.push(field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
  }
  return columns;
}

function migrationTableColumns(sql: string, table: string): string[] {
  const pattern = new RegExp('CREATE TABLE IF NOT EXISTS `' + table + '` \\(([\\s\\S]*?)\\n\\)', 'm');
  const match = pattern.exec(sql);
  if (!match) return [];
  const columns: string[] = [];
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    const column = /^`([a-z0-9_]+)`\s+/.exec(line);
    if (column) columns.push(column[1]);
  }
  return columns;
}

const schema = readFileSync(SCHEMA_PATH, 'utf8');
const migration = readFileSync(MIGRATION_PATH, 'utf8');
const blocks = modelBlocks(schema);

describe('schema.prisma 与迁移文件一致', () => {
  it('六个 C1 模型都存在且映射到约定的表名', () => {
    for (const spec of TABLES) {
      expect(blocks.has(spec.model), `schema.prisma 缺少 ${spec.model}`).toBe(true);
      expect(modelTableName(blocks.get(spec.model) as string)).toBe(spec.table);
    }
  });

  it('迁移文件为每张表建了全部声明列', () => {
    for (const spec of TABLES) {
      const declared = modelFieldColumns(blocks.get(spec.model) as string).sort();
      const migrated = migrationTableColumns(migration, spec.table).sort();
      expect(migrated.length).toBeGreaterThan(0);
      const missing = declared.filter((column) => !migrated.includes(column));
      expect(missing, `${spec.table} 迁移缺少列：${missing.join(', ')}`).toEqual([]);
    }
  });

  it('唯一键与幂等设计一致（commandId 在 project 范围内唯一）', () => {
    for (const spec of TABLES) {
      const block = blocks.get(spec.model) as string;
      for (const keyFields of spec.uniqueKeys) {
        const uniquePattern = new RegExp(`@@unique\\(\\[${keyFields.join(',\\s*')}\\]\\)`);
        expect(uniquePattern.test(block), `${spec.model} 缺少 @@unique([${keyFields.join(', ')}])`).toBe(true);
      }
    }
    // 迁移侧同样要有唯一键，否则并发只是“碰巧没撞”
    expect(migration).toMatch(/UNIQUE KEY `uk_cloud_export_jobs_project_command` \(`project_id`, `command_id`\)/);
    expect(migration).toMatch(/UNIQUE KEY `uk_cloud_projects_owner_name` \(`owner_id`, `name`\)/);
    expect(migration).toMatch(/UNIQUE KEY `uk_cloud_export_artifacts_job` \(`job_id`\)/);
  });

  it('迁移是幂等的（可重复执行，不需要破坏性重建）', () => {
    expect(migration).not.toMatch(/DROP TABLE/i);
    expect(migration.match(/CREATE TABLE IF NOT EXISTS/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
  });
});

describe('测试库实际结构与声明一致', () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    await ensureC1TestDatabase();
    prisma = new PrismaClient({ datasourceUrl: resolveTestDatabaseUrl() });
  }, 180000);

  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
  });

  it('每张表的实际列覆盖声明列', async () => {
    for (const spec of TABLES) {
      const rows = (await prisma.$queryRawUnsafe(`SHOW COLUMNS FROM \`${spec.table}\``)) as Array<{ Field: string }>;
      const actual = rows.map((row) => row.Field);
      const declared = modelFieldColumns(blocks.get(spec.model) as string);
      const missing = declared.filter((column) => !actual.includes(column));
      expect(missing, `${spec.table} 实际缺少列：${missing.join(', ')}`).toEqual([]);
    }
  });

  it('任务表没有把可变状态写进快照列（快照与任务职责分离）', async () => {
    const snapshotColumns = (await prisma.$queryRawUnsafe('SHOW COLUMNS FROM `cloud_export_snapshots`')) as Array<{
      Field: string;
    }>;
    const names = snapshotColumns.map((row) => row.Field);
    expect(names).toContain('spec_digest');
    expect(names).toContain('payload');
    expect(names).not.toContain('state');
    expect(names).not.toContain('progress_stage');
  });
});
