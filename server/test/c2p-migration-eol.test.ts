import { createRequire } from 'node:module';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { normalizeMigrationSql, sha256MigrationSql } = require('../scripts/migration-sql.cjs') as {
  normalizeMigrationSql: (input: Buffer | string) => string;
  sha256MigrationSql: (input: Buffer | string) => string;
};
const manifest = require('../scripts/migration-manifest.cjs') as {
  listMigrations: () => Array<{ name: string; sha256: string }>;
  checkManifest: () => { ok: boolean; problems: string[] };
};

describe('迁移 SQL 跨平台 LF 口径', () => {
  it('CRLF 与 LF 的规范化文本和摘要一致', () => {
    const lf = 'CREATE TABLE `t` (\n  `id` INT\n);\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    expect(normalizeMigrationSql(crlf)).toBe(lf);
    expect(sha256MigrationSql(crlf)).toBe(sha256MigrationSql(lf));
    expect(normalizeMigrationSql('a\rb\r\nc')).toBe('a\nb\nc');
  });

  it('清单中的每条摘要都来自规范化后的实际迁移文件', () => {
    const migrations = manifest.listMigrations();
    expect(migrations.length).toBeGreaterThan(0);
    for (const migration of migrations) {
      const file = path.join(__dirname, '..', 'prisma', 'migrations', migration.name, 'migration.sql');
      expect(sha256MigrationSql(require('node:fs').readFileSync(file))).toBe(migration.sha256);
    }
    expect(manifest.checkManifest()).toEqual({ ok: true, problems: [] });
  });
});
