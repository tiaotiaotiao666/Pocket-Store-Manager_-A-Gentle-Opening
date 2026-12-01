#!/usr/bin/env node
'use strict';

/**
 * 不依赖 Prisma schema-engine 的迁移执行器（C2-P）。
 *
 * 为什么需要它：码道沙箱里 `prisma migrate deploy` 依赖 schema-engine 子进程，
 * 一旦被宿主策略拒绝（EPERM/沙箱），部署就卡住；而本仓库的迁移是纯 DDL。
 * 这里直接按目录顺序执行**仓库交付的同一份** `migration.sql`，并把结果写入
 * Prisma 标准的 `_prisma_migrations` 表（含 checksum），因此：
 * - 全新空库可以从零建表；
 * - 重复执行是幂等的（已 applied 的跳过）；
 * - `prisma migrate status` 仍能识别这些记录；
 * - 健康检查可以逐条比对「期望版本 vs 实际版本」。
 *
 * 用法：
 *   node scripts/migrate.cjs                 # 应用所有未执行的迁移
 *   node scripts/migrate.cjs --check         # 只检查（有 pending/mismatch 退出 1）
 *   node scripts/migrate.cjs --status --json # 机器可读状态（健康检查/部署脚本）
 *   node scripts/migrate.cjs --baseline --confirm-baseline
 *                                            # 仅用于「表已存在但没有迁移记录」的旧库登记
 *
 * 退出码：0 成功/已最新；1 有 pending 或校验不一致；3 数据库不可用。
 * 绝不静默跳过：数据库不可用、checksum 不一致、未知迁移一律非 0 并打印稳定错误码。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeMigrationSql, sha256MigrationSql } = require('./migration-sql.cjs');

const SERVER_DIR = path.join(__dirname, '..');
const MIGRATIONS_DIR = path.join(SERVER_DIR, 'prisma', 'migrations');
const MANIFEST_FILE = path.join(SERVER_DIR, 'prisma', 'expected-migrations.json');

const EXIT = { OK: 0, NOT_READY: 1, DB_UNAVAILABLE: 3 };

function loadDotEnv() {
  if (process.env.DATABASE_URL) return;
  try {
    const dotenv = require('dotenv');
    dotenv.config({ path: path.join(SERVER_DIR, '.env') });
  } catch {
    // 没有 dotenv 时依赖调用方注入 DATABASE_URL。
  }
}

function sha256(text) {
  return sha256MigrationSql(text);
}

/**
 * 按分号切分 SQL，跳过注释与字符串/标识符内部的分号。
 * 本仓库迁移只含普通 DDL，但保留最小词法状态机，避免以后加 DEFAULT ';' 时出错。
 */
function splitSqlStatements(sql) {
  const statements = [];
  let current = '';
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];
    if (lineComment) {
      current += char;
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      current += char;
      if (char === '*' && next === '/') {
        current += next;
        index += 1;
        blockComment = false;
      }
      continue;
    }
    if (quote) {
      current += char;
      if (char === '\\' && quote !== '`') {
        current += next ?? '';
        index += 1;
        continue;
      }
      if (char === quote) {
        if (next === quote) {
          current += next;
          index += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (char === '-' && next === '-') {
      current += char + next;
      index += 1;
      lineComment = true;
      continue;
    }
    if (char === '/' && next === '*') {
      current += char + next;
      index += 1;
      blockComment = true;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      current += char;
      quote = char;
      continue;
    }
    if (char === ';') {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += char;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

function listMigrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(MIGRATIONS_DIR, name, 'migration.sql')))
    .sort()
    .map((name) => {
      const file = path.join(MIGRATIONS_DIR, name, 'migration.sql');
      const sql = normalizeMigrationSql(fs.readFileSync(file, 'utf8'));
      return { name, file, sql, checksum: sha256(sql) };
    });
}

function readExpectedNames() {
  try {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
    return manifest.migrations.map((item) => item.name);
  } catch {
    return null;
  }
}

const MIGRATIONS_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS \`_prisma_migrations\` (
  \`id\` VARCHAR(36) NOT NULL,
  \`checksum\` VARCHAR(64) NOT NULL,
  \`finished_at\` DATETIME(3) NULL,
  \`migration_name\` VARCHAR(255) NOT NULL,
  \`logs\` TEXT NULL,
  \`rolled_back_at\` DATETIME(3) NULL,
  \`started_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  \`applied_steps_count\` INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (\`id\`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
`;

function toSqlDate(value) {
  return value.toISOString().slice(0, 23).replace('T', ' ');
}

async function readApplied(prisma) {
  const rows = await prisma.$queryRawUnsafe(
    'SELECT migration_name, checksum, finished_at, rolled_back_at FROM `_prisma_migrations` ORDER BY started_at ASC',
  );
  return rows.map((row) => ({
    name: String(row.migration_name),
    checksum: String(row.checksum),
    finishedAt: row.finished_at ? new Date(row.finished_at) : null,
    rolledBackAt: row.rolled_back_at ? new Date(row.rolled_back_at) : null,
  }));
}

function summarize(migrations, applied, expectedNames) {
  const appliedActive = applied.filter((item) => item.finishedAt && !item.rolledBackAt);
  const appliedNames = new Set(appliedActive.map((item) => item.name));
  const pending = migrations.filter((item) => !appliedNames.has(item.name)).map((item) => item.name);
  const checksumMismatch = [];
  for (const item of migrations) {
    const record = appliedActive.find((entry) => entry.name === item.name);
    if (record && record.checksum !== item.checksum) checksumMismatch.push(item.name);
  }
  const expected = expectedNames ?? migrations.map((item) => item.name);
  const unknownApplied = appliedActive.map((item) => item.name).filter((name) => !expected.includes(name));
  const status = pending.length === 0 && checksumMismatch.length === 0 && unknownApplied.length === 0 ? 'ok' : 'pending';
  return {
    status,
    expectedCount: expected.length,
    appliedCount: appliedActive.length,
    pending,
    checksumMismatch,
    unknownApplied,
  };
}

async function getStatus(prisma) {
  const migrations = listMigrations();
  let applied;
  try {
    applied = await readApplied(prisma);
  } catch (error) {
    if (/doesn't exist|does not exist|Unknown table|no such table/i.test(String(error && error.message))) {
      applied = [];
    } else {
      throw error;
    }
  }
  return summarize(migrations, applied, readExpectedNames());
}

async function applyAll(prisma, options) {
  await prisma.$executeRawUnsafe(MIGRATIONS_TABLE_DDL);
  const migrations = listMigrations();
  let applied = await readApplied(prisma);
  const baseline = Boolean(options && options.baseline);

  if (baseline) {
    if (applied.length > 0) {
      return { code: EXIT.NOT_READY, message: 'MIGRATION_BASELINE_REFUSED', detail: '数据库已有迁移记录，不允许 baseline。' };
    }
    const tables = await prisma.$queryRawUnsafe('SHOW TABLES');
    const names = new Set(tables.map((row) => String(Object.values(row)[0])));
    if (!names.has('users') || !names.has('cloud_projects')) {
      return {
        code: EXIT.NOT_READY,
        message: 'MIGRATION_BASELINE_REFUSED',
        detail: '现有库缺少 users/cloud_projects，不能当作已初始化的库登记。',
      };
    }
    for (const migration of migrations) {
      await prisma.$executeRawUnsafe(
        'INSERT INTO `_prisma_migrations` (id, checksum, finished_at, migration_name, logs, applied_steps_count) VALUES (?, ?, ?, ?, ?, 0)',
        crypto.randomUUID(),
        migration.checksum,
        toSqlDate(new Date()),
        migration.name,
        'baseline: schema created outside migrate.cjs; applied_steps_count=0',
      );
    }
    return { code: EXIT.OK, message: 'MIGRATION_BASELINED', applied: migrations.map((item) => item.name) };
  }

  const executed = [];
  for (const migration of migrations) {
    const active = applied.find((item) => item.name === migration.name && item.finishedAt && !item.rolledBackAt);
    if (active) {
      if (active.checksum !== migration.checksum) {
        return {
          code: EXIT.NOT_READY,
          message: 'MIGRATION_CHECKSUM_MISMATCH',
          detail: `迁移 ${migration.name} 的 checksum 与数据库记录不一致，拒绝继续（不得改写历史迁移）。`,
        };
      }
      continue;
    }
    const statements = splitSqlStatements(migration.sql);
    const startedAt = new Date();
    for (const statement of statements) {
      await prisma.$executeRawUnsafe(statement);
    }
    await prisma.$executeRawUnsafe(
      'INSERT INTO `_prisma_migrations` (id, checksum, finished_at, migration_name, logs, applied_steps_count) VALUES (?, ?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      migration.checksum,
      toSqlDate(new Date()),
      migration.name,
      null,
      statements.length,
    );
    executed.push({ name: migration.name, statements: statements.length, startedAt: startedAt.toISOString() });
    applied = await readApplied(prisma);
  }
  const status = summarize(migrations, applied, readExpectedNames());
  return { code: status.status === 'ok' ? EXIT.OK : EXIT.NOT_READY, message: 'MIGRATION_APPLIED', executed, status };
}

async function main(argv) {
  const args = Array.isArray(argv) ? argv : [];
  loadDotEnv();
  if (!process.env.DATABASE_URL) {
    console.error('EXPORT_DB_UNAVAILABLE：缺少 DATABASE_URL，无法执行迁移。');
    return EXIT.DB_UNAVAILABLE;
  }
  const { PrismaClient } = require(path.join(SERVER_DIR, 'node_modules', '@prisma/client'));
  const prisma = new PrismaClient();
  const json = args.includes('--json');
  try {
    if (args.includes('--baseline')) {
      if (!args.includes('--confirm-baseline')) {
        console.error('MIGRATION_BASELINE_REFUSED：baseline 必须显式加 --confirm-baseline。');
        return EXIT.NOT_READY;
      }
      const result = await applyAll(prisma, { baseline: true });
      if (json) console.log(JSON.stringify(result));
      else console.log(`${result.message}: ${(result.applied || []).length} 条迁移已登记（未执行 DDL）`);
      return result.code;
    }

    if (args.includes('--check') || args.includes('--status')) {
      const status = await getStatus(prisma);
      if (json) {
        console.log(JSON.stringify(status));
      } else {
        console.log(`迁移状态：${status.status}（期望 ${status.expectedCount}，已应用 ${status.appliedCount}）`);
        if (status.pending.length) console.log('待执行：' + status.pending.join(', '));
        if (status.checksumMismatch.length) console.log('校验不一致：' + status.checksumMismatch.join(', '));
        if (status.unknownApplied.length) console.log('数据库存在未知迁移：' + status.unknownApplied.join(', '));
      }
      return status.status === 'ok' ? EXIT.OK : EXIT.NOT_READY;
    }

    const result = await applyAll(prisma);
    if (json) {
      console.log(JSON.stringify(result));
    } else if (result.code === EXIT.OK) {
      const executed = result.executed || [];
      console.log(`迁移完成：本次执行 ${executed.length} 条，当前 ${result.status.appliedCount}/${result.status.expectedCount}`);
      for (const item of executed) console.log(`- ${item.name} (${item.statements} statements)`);
    } else {
      console.error(`${result.message}：${result.detail || ''}`);
    }
    return result.code;
  } catch (error) {
    const message = String((error && error.message) || error).split('\n')[0];
    console.error('EXPORT_DB_UNAVAILABLE：迁移执行失败：' + message);
    if (json) console.log(JSON.stringify({ status: 'unavailable', error: 'EXPORT_DB_UNAVAILABLE' }));
    return EXIT.DB_UNAVAILABLE;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

module.exports = { splitSqlStatements, listMigrations, getStatus, applyAll, EXIT, MIGRATIONS_TABLE_DDL };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
