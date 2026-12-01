#!/usr/bin/env node
'use strict';

/**
 * 产物一致性核对：数据库记录 vs 磁盘 ZIP（sha256 / 字节数 / 文件数）。
 * 退出码 0 = 全部一致；1 = 有缺失或不一致；2 = 无法运行（依赖/配置缺失）。
 *
 * 用法：node deploy/scripts/verify-artifacts.mjs [--json]
 * 环境：DATABASE_URL、CLOUD_EXPORT_ARTIFACT_ROOT（由 deploy/.env 提供）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');

const appRoot = path.resolve(__dirname, '..', '..');
const requireFromServer = createRequire(path.join(appRoot, 'server', 'package.json'));
const json = process.argv.includes('--json');

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function zipEntryCount(file) {
  const buffer = fs.readFileSync(file);
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) continue;
    const total = buffer.readUInt16LE(offset + 10);
    return total === 0xffff ? null : total;
  }
  return null;
}

(async () => {
  const root = process.env.CLOUD_EXPORT_ARTIFACT_ROOT;
  if (!root) {
    console.error('CLOUD_EXPORT_ARTIFACT_ROOT 未设置');
    process.exit(2);
  }
  const { PrismaClient } = requireFromServer('@prisma/client');
  const prisma = new PrismaClient();
  const problems = [];
  const rows = [];
  try {
    // 直接用 SQL 读取，避免依赖 prisma generate 是否包含 cloud_* 模型（部署时仍会 generate）。
    const artifacts = await prisma.$queryRawUnsafe(
      'SELECT id, job_id, storage_key, bytes, zip_sha256, file_count, state, created_at FROM cloud_export_artifacts WHERE state = ? ORDER BY created_at ASC',
      'active',
    );
    for (const artifact of artifacts) {
      artifact.storageKey = artifact.storage_key;
      artifact.zipSha256 = artifact.zip_sha256;
      artifact.fileCount = Number(artifact.file_count);
      artifact.bytes = Number(artifact.bytes);
      const file = path.resolve(root, artifact.storageKey);
      const rootResolved = path.resolve(root);
      if (!file.startsWith(rootResolved + path.sep)) {
        problems.push(`${artifact.id}: storageKey 逃出产物根目录`);
        continue;
      }
      if (!fs.existsSync(file)) {
        problems.push(`${artifact.id}: 文件缺失 ${artifact.storageKey}`);
        continue;
      }
      const stat = fs.statSync(file);
      const actualSha = await sha256File(file);
      const actualCount = zipEntryCount(file);
      const row = {
        artifactId: artifact.id,
        jobId: artifact.jobId,
        file: artifact.storageKey,
        bytes: stat.size,
        expectedBytes: artifact.bytes,
        zipSha256: actualSha,
        expectedZipSha256: artifact.zipSha256,
        fileCount: actualCount,
        expectedFileCount: artifact.fileCount,
      };
      rows.push(row);
      if (stat.size !== artifact.bytes) problems.push(`${artifact.id}: 字节数不一致 ${stat.size} != ${artifact.bytes}`);
      if (actualSha !== artifact.zipSha256) problems.push(`${artifact.id}: zipSha256 不一致`);
      if (actualCount !== null && actualCount !== artifact.fileCount && actualCount !== artifact.fileCount + 1) {
        problems.push(`${artifact.id}: 文件数不一致 ${actualCount} != ${artifact.fileCount}（ZIP 允许额外含绑定清单）`);
      }
    }
  } finally {
    await prisma.$disconnect();
  }

  const result = { ok: problems.length === 0, checked: rows.length, problems, artifacts: rows };
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`检查产物 ${rows.length} 个，问题 ${problems.length} 个`);
    for (const row of rows) console.log(`- ${row.artifactId} ${row.zipSha256 === row.expectedZipSha256 ? 'OK' : 'MISMATCH'} ${row.bytes} bytes`);
    for (const problem of problems) console.error('  ! ' + problem);
  }
  process.exitCode = problems.length === 0 ? 0 : 1;
})().catch((error) => {
  console.error('verify-artifacts 无法运行：' + (error && error.message ? error.message : error));
  process.exitCode = 2;
});
