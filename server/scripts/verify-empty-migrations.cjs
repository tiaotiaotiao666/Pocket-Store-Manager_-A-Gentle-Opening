#!/usr/bin/env node
'use strict';

/**
 * 空库迁移验证（C2-P）。
 *
 * 只使用仓库中的 `server/prisma/migrations/<name>/migration.sql` 与 `migrate.cjs`，
 * 不复制任何测试库结构、不跳过任何迁移：
 *   1. 在同一个 MySQL 实例上创建一次性空库；
 *   2. 连续运行两次 `migrate.cjs`（第一次建表，第二次必须幂等跳过）；
 *   3. 校验 `_prisma_migrations` 记录数、关键表存在；
 *   4. 默认删除一次性库（--keep 可保留供人工检查）。
 *
 * 输出 JSON 只含库名、计数、耗时与退出码，不输出连接串/密码。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SERVER_DIR = path.join(__dirname, '..');
const MIGRATE = path.join(__dirname, 'migrate.cjs');

function loadDotEnv() {
  if (process.env.DATABASE_URL) return;
  try {
    require('dotenv').config({ path: path.join(SERVER_DIR, '.env') });
  } catch {
    // 由调用方注入 DATABASE_URL
  }
}

function parseArgs(argv) {
  const args = { keep: false, out: null, database: null, reset: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--keep') args.keep = true;
    else if (argv[index] === '--reset') args.reset = true;
    else if (argv[index] === '--database') args.database = argv[++index];
    else if (argv[index] === '--out') args.out = argv[++index];
  }
  return args;
}

function withDatabase(databaseUrl, database) {
  const url = new URL(databaseUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

async function main() {
  loadDotEnv();
  if (!process.env.DATABASE_URL) {
    console.error('[verify-empty-migrations] 缺少 DATABASE_URL，拒绝执行。');
    process.exit(3);
  }
  const args = parseArgs(process.argv.slice(2));
  const { PrismaClient } = require(path.join(SERVER_DIR, 'node_modules', '@prisma/client'));

  const requested = typeof args.database === 'string' ? args.database.trim() : '';
  if (requested && (!/^[A-Za-z0-9_]+$/.test(requested) || !requested.includes('test'))) {
    console.error('[verify-empty-migrations] --database 只允许包含 test 的安全库名。');
    process.exit(3);
  }
  const database = requested || `smart_store_c2p_verify_${Date.now()}`;
  const created = !requested;
  const adminDatabase = created
    ? new URL(process.env.DATABASE_URL).pathname.slice(1) || 'mysql'
    : database;
  const admin = new PrismaClient({ datasourceUrl: withDatabase(process.env.DATABASE_URL, adminDatabase) });
  let test = null;
  const startedAt = new Date();
  const result = {
    kind: 'c2p-empty-db-migration-verification.v1',
    database,
    startedAt: startedAt.toISOString(),
    firstRun: null,
    secondRun: null,
    status: null,
    migrationCount: 0,
    requiredTables: {},
    ok: false,
    kept: args.keep,
    created,
    reset: args.reset,
  };

  try {
    if (created) {
      await admin.$executeRawUnsafe(
        `CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
    } else if (args.reset) {
      const rows = await admin.$queryRawUnsafe('SHOW TABLES');
      const tables = rows.map((row) => String(Object.values(row)[0]));
      await admin.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      for (const table of tables) {
        await admin.$executeRawUnsafe(`DROP TABLE IF EXISTS \`${table.replace(/`/g, '``')}\``);
      }
      await admin.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
      result.droppedTables = tables.length;
    }
    const testUrl = withDatabase(process.env.DATABASE_URL, database);

    const run = () =>
      spawnSync(process.execPath, [MIGRATE], {
        cwd: SERVER_DIR,
        env: { ...process.env, DATABASE_URL: testUrl },
        encoding: 'utf8',
        timeout: 120_000,
      });
    result.firstRun = summarizeRun(run());
    result.secondRun = summarizeRun(run());

    test = new PrismaClient({ datasourceUrl: testUrl });
    const migrationRows = await test.$queryRawUnsafe(
      'SELECT migration_name, checksum FROM `_prisma_migrations` WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL',
    );
    result.migrationCount = migrationRows.length;
    result.migrations = migrationRows.map((row) => String(row.migration_name));
    for (const table of [
      'users',
      'sessions',
      'cloud_projects',
      'cloud_export_snapshots',
      'cloud_export_jobs',
      'cloud_export_artifacts',
      'cloud_export_job_events',
      'cloud_worker_heartbeats',
      'cloud_export_quota_locks',
    ]) {
      const rows = await test.$queryRawUnsafe(`SHOW TABLES LIKE '${table}'`);
      result.requiredTables[table] = rows.length === 1;
    }
    const statusRun = spawnSync(process.execPath, [MIGRATE, '--status', '--json'], {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL: testUrl },
      encoding: 'utf8',
      timeout: 60_000,
    });
    result.status = {
      exitCode: statusRun.status,
      json: parseJson(statusRun.stdout),
    };
    const expectedCount = JSON.parse(
      fs.readFileSync(path.join(SERVER_DIR, 'prisma', 'expected-migrations.json'), 'utf8'),
    ).migrations.length;
    result.expectedCount = expectedCount;
    result.ok =
      result.firstRun.exitCode === 0 &&
      result.secondRun.exitCode === 0 &&
      result.migrationCount === expectedCount &&
      Object.values(result.requiredTables).every(Boolean) &&
      result.status.exitCode === 0 &&
      result.status.json?.status === 'ok';
  } finally {
    if (test) await test.$disconnect().catch(() => {});
    if (created && !args.keep) {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS \`${database}\``).catch(() => {});
    }
    await admin.$disconnect().catch(() => {});
  }
  result.finishedAt = new Date().toISOString();
  result.durationMs = Date.now() - startedAt.getTime();

  const text = JSON.stringify(result, null, 2);
  console.log(text);
  if (args.out) fs.writeFileSync(path.resolve(args.out), `${text}\n`, 'utf8');
  process.exit(result.ok ? 0 : 1);
}

function summarizeRun(run) {
  return {
    exitCode: run.status,
    signal: run.signal,
    stdout: String(run.stdout ?? '').trim().split('\n').slice(-5).join('\n'),
    stderr: String(run.stderr ?? '').trim().split('\n').slice(-5).join('\n'),
  };
}

function parseJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

main().catch((error) => {
  console.error(`[verify-empty-migrations] 失败：${String(error?.message ?? error)}`);
  process.exit(1);
});
