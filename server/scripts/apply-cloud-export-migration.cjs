#!/usr/bin/env node
'use strict';

/**
 * 应用 C1 云导出迁移（不经 prisma schema-engine）。
 *
 * 为什么不用 `prisma migrate deploy`：本仓库的开发/测试环境里 schema-engine 子进程
 * 可能被宿主策略拒绝（EPERM），而 C1 的迁移只是幂等 DDL。这里用 @prisma/client
 * 直接执行**同一份** prisma/migrations/.../migration.sql，保证测试建表口径与生产迁移口径一致。
 *
 * 用法：
 *   node scripts/apply-cloud-export-migration.cjs            # 执行迁移
 *   node scripts/apply-cloud-export-migration.cjs --check    # 只校验表是否齐全
 *
 * 数据库不可用时以非 0 退出并打印稳定错误码 EXPORT_DB_UNAVAILABLE，绝不静默跳过。
 */

const fs = require('node:fs');
const path = require('node:path');

const SERVER_DIR = path.join(__dirname, '..');
const MIGRATION_FILE = path.join(
  SERVER_DIR,
  'prisma',
  'migrations',
  '20261201000000_c1_cloud_export',
  'migration.sql',
);

const REQUIRED_TABLES = [
  'cloud_projects',
  'cloud_export_snapshots',
  'cloud_export_jobs',
  'cloud_export_artifacts',
  'cloud_export_job_events',
  'cloud_assets',
];

function loadDotEnv() {
  try {
    // @nestjs/config 自带 dotenv；不新增依赖。
    const dotenv = require('dotenv');
    dotenv.config({ path: path.join(SERVER_DIR, '.env') });
  } catch {
    // 没有 dotenv 时依赖调用方注入 DATABASE_URL。
  }
}

/** 按 `;` 切分语句（本迁移里没有函数体/存储过程，也没有字符串内分号）。 */
function splitStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function stripComments(statement) {
  return statement
    .split(/\r?\n/)
    .filter((line) => !/^\s*--/.test(line))
    .join('\n')
    .trim();
}

async function applyMigration(prisma, options) {
  const opts = options || {};
  const sql = fs.readFileSync(MIGRATION_FILE, 'utf8');
  const statements = splitStatements(sql).map(stripComments).filter((statement) => statement.length > 0);
  const executed = [];
  if (!opts.checkOnly) {
    for (const statement of statements) {
      await prisma.$executeRawUnsafe(statement);
      executed.push(statement.split(/\s+/).slice(0, 3).join(' '));
    }
  }
  const rows = await prisma.$queryRawUnsafe('SHOW TABLES');
  const present = new Set(
    rows.map((row) => String(Object.values(row)[0])),
  );
  const missing = REQUIRED_TABLES.filter((table) => !present.has(table));
  return { executed, missing, present: REQUIRED_TABLES.filter((table) => present.has(table)) };
}

async function main(argv) {
  const args = Array.isArray(argv) ? argv : [];
  loadDotEnv();
  if (!process.env.DATABASE_URL) {
    console.error('EXPORT_DB_UNAVAILABLE：缺少 DATABASE_URL，无法应用 C1 迁移。');
    return 3;
  }
  const { PrismaClient } = require(path.join(SERVER_DIR, 'node_modules', '@prisma/client'));
  const prisma = new PrismaClient();
  try {
    const result = await applyMigration(prisma, { checkOnly: args.includes('--check') });
    if (result.missing.length > 0) {
      console.error('C1 迁移不完整，缺少表：' + result.missing.join(', '));
      return 1;
    }
    if (args.includes('--check')) {
      console.log('C1 云导出表已齐备：' + result.present.join(', '));
    } else {
      console.log('C1 云导出迁移已应用（' + result.executed.length + ' 条语句）：');
      for (const table of result.present) console.log('- ' + table);
    }
    return 0;
  } catch (error) {
    console.error('EXPORT_DB_UNAVAILABLE：应用 C1 迁移失败：' + String(error && error.message).split('\n')[0]);
    return 3;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

module.exports = { MIGRATION_FILE, REQUIRED_TABLES, applyMigration, splitStatements };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
