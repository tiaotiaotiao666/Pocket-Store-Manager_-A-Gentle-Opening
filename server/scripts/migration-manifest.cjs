#!/usr/bin/env node
'use strict';

/**
 * 迁移清单（C2-P）。
 *
 * 作用：把 `prisma/migrations/<name>/migration.sql` 的**文件名 + sha256** 固化成
 * `server/prisma/expected-migrations.json`。健康检查只读这份清单，不在运行时扫目录，
 * 因此「代码里期望的迁移」与「数据库里实际应用的迁移」可以逐条比对，且能发现
 * 迁移文件被悄悄改动（checksum 不一致）。
 *
 * 用法：
 *   node scripts/migration-manifest.cjs --write   # 生成/更新清单（改迁移后必须执行）
 *   node scripts/migration-manifest.cjs --check   # CI/构建门禁
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SERVER_DIR = path.join(__dirname, '..');
const MIGRATIONS_DIR = path.join(SERVER_DIR, 'prisma', 'migrations');
const MANIFEST_FILE = path.join(SERVER_DIR, 'prisma', 'expected-migrations.json');

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listMigrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(MIGRATIONS_DIR, name, 'migration.sql')))
    .sort()
    .map((name) => ({ name, sha256: sha256File(path.join(MIGRATIONS_DIR, name, 'migration.sql')) }));
}

function buildManifest() {
  const providerFile = path.join(MIGRATIONS_DIR, 'migration_lock.toml');
  const provider = fs.existsSync(providerFile)
    ? (/\bprovider\s*=\s*"([^"]+)"/.exec(fs.readFileSync(providerFile, 'utf8')) || [])[1] || 'mysql'
    : 'mysql';
  return {
    schemaVersion: 1,
    provider,
    generatedAt: new Date().toISOString(),
    migrations: listMigrations(),
  };
}

function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
}

function checkManifest() {
  if (!fs.existsSync(MANIFEST_FILE)) {
    return { ok: false, problems: ['缺少 server/prisma/expected-migrations.json，请先执行 --write'] };
  }
  const expected = readManifest();
  const actual = listMigrations();
  const problems = [];
  const expectedNames = expected.migrations.map((item) => item.name);
  const actualNames = actual.map((item) => item.name);
  if (expectedNames.join('|') !== actualNames.join('|')) {
    problems.push(`迁移清单与目录不一致：清单 [${expectedNames.join(', ')}]，目录 [${actualNames.join(', ')}]`);
  }
  const actualMap = new Map(actual.map((item) => [item.name, item.sha256]));
  for (const item of expected.migrations) {
    if (actualMap.has(item.name) && actualMap.get(item.name) !== item.sha256) {
      problems.push(`迁移 ${item.name} 的 sha256 已被改动（清单 ${item.sha256.slice(0, 12)}…，实际 ${String(actualMap.get(item.name)).slice(0, 12)}…）`);
    }
  }
  return { ok: problems.length === 0, problems };
}

function main(argv) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--write')) {
    const manifest = buildManifest();
    fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(`已写入迁移清单：${manifest.migrations.length} 条 → ${path.relative(process.cwd(), MANIFEST_FILE)}`);
    for (const item of manifest.migrations) console.log(`- ${item.name} ${item.sha256.slice(0, 12)}…`);
    return 0;
  }
  const result = checkManifest();
  if (!result.ok) {
    console.error('迁移清单检查失败：');
    for (const problem of result.problems) console.error('- ' + problem);
    return 1;
  }
  console.log('迁移清单检查通过');
  return 0;
}

module.exports = { MANIFEST_FILE, MIGRATIONS_DIR, listMigrations, buildManifest, checkManifest };

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}
