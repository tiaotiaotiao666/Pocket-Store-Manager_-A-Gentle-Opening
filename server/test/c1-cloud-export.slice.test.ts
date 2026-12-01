/**
 * C1 最小纵切 + 独立复验。
 *
 * 一次测试把整条链走完并要求每一步都有可核对的证据：
 * 真实用户会话 → 创建/绑定项目 → 提交不可变规格 → 幂等任务 → Worker 按 jobId 执行 →
 * Composer 生产模式产物 → 安全 ZIP → 产物元数据 → 用户查询/下载 →
 * 独立重算 zipSha256、安全展开、重算 treeSha256、核对身份绑定。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import type { PrismaClient } from '@prisma/client';
import { loadCjs } from '../src/cloud-export/cjs-loader';
import { REPO_ROOT } from './helpers/c1-cloud-export';
import {
  type C1App,
  type UserSession,
  buildExportRequest,
  createC1App,
  createProject,
  createUserSession,
  createWorkerDeps,
  downloadArtifact,
  ensureC1TestDatabase,
  newCommandId,
  newStoreId,
  resetC1Tables,
} from './helpers/c1-cloud-export';

const BINDING_FILE = 'cloud-export.binding.json';

interface ZipModule {
  writeZip(
    input: Array<{ path: string; data: Buffer | string }>,
    options?: { limits?: Record<string, number> },
  ): { buffer: Buffer; entries: Array<{ path: string; bytes: number; sha256: string }>; zipSha256: string; bytes: number };
  readZip(buffer: Buffer): { entries: Map<string, Buffer>; order: string[]; totalBytes: number; zipSha256: string };
}

interface VerifyModule {
  verifyArtifact(input: {
    zipBuffer?: Buffer;
    expected: Record<string, unknown>;
    workRoot?: string;
  }): Promise<{
    ok: boolean;
    code?: string;
    message?: string;
    zipSha256?: string;
    treeSha256?: string;
    fileCount?: number;
    binding?: Record<string, unknown>;
    extractDir?: string;
  }>;
}

const zipLib = loadCjs<ZipModule>(resolve(REPO_ROOT, 'scripts', 'composer', 'zip.cjs'));
const verifyLib = loadCjs<VerifyModule>(resolve(REPO_ROOT, 'scripts', 'composer', 'artifact-verify.cjs'));
const digestLib = loadCjs<{ treeSha256(dir: string): string }>(resolve(REPO_ROOT, 'scripts', 'composer', 'digest.cjs'));

let db: PrismaClient;
let app: C1App;
let user: UserSession;
let projectId: string;
let storeId: string;

beforeAll(async () => {
  await ensureC1TestDatabase();
  app = await createC1App();
  db = app.prisma;
}, 180000);

beforeEach(async () => {
  await resetC1Tables(db);
  user = await createUserSession(db, '纵切测试用户');
  storeId = newStoreId('slice');
  projectId = await createProject(app.http, user.token, { name: '纵切项目', storeId });
}, 180000);

afterAll(async () => {
  await app.close();
});

async function submitAndRun(): Promise<{ jobId: string; specDigest: string; outcome: unknown }> {
  const request = buildExportRequest({ projectId, commandId: newCommandId(), storeId });
  const submit = await app.http
    .post('/api/v1/cloud-export/jobs')
    .set('Authorization', `Bearer ${user.token}`)
    .send(request);
  expect(submit.status).toBe(201);
  const jobId = String(submit.body.jobId);

  const deps = await createWorkerDeps(app);
  const { runJob } = await import('../src/worker/cloud-export.worker');
  const outcome = await runJob(deps, jobId);
  return { jobId, specDigest: String(request.specDigest), outcome };
}

describe('纵切：从真实登录用户到可复验的 ZIP 产物', () => {
  it('Worker 按 jobId 执行并把任务推到 succeeded', async () => {
    const { jobId, outcome } = await submitAndRun();
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ jobId, status: 'succeeded' });

    const job = await app.http
      .get(`/api/v1/cloud-export/jobs/${jobId}`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(job.status).toBe(200);
    expect(job.body.state).toBe('succeeded');
    expect(job.body.storeId).toBe(storeId);
    expect(job.body.artifactId).toMatch(/^art_[a-z0-9]{8,32}$/);
    expect(job.body.progress).toMatchObject({ percent: 100 });
  });

  it('产物元数据齐全且下载内容与元数据一致（独立复验）', async () => {
    const { jobId, specDigest } = await submitAndRun();

    const job = await app.http
      .get(`/api/v1/cloud-export/jobs/${jobId}`)
      .set('Authorization', `Bearer ${user.token}`);
    const artifact = {
      artifactId: job.body.artifactId as string,
      jobId,
      projectId: job.body.projectId as string,
      specDigest: job.body.specDigest as string,
      treeSha256: job.body.treeSha256 as string,
      zipSha256: job.body.zipSha256 as string,
      bytes: Number(job.body.bytes),
      fileCount: Number(job.body.fileCount),
      state: job.body.artifactState as string,
      storageKind: job.body.storageKind as string,
    };
    expect(artifact.artifactId).toMatch(/^art_[a-z0-9]{8,32}$/);
    expect(artifact.projectId).toBe(projectId);
    expect(artifact.specDigest).toBe(specDigest);
    expect(artifact.treeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact.zipSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact.bytes).toBeGreaterThan(0);
    expect(artifact.fileCount).toBeGreaterThan(100);
    expect(artifact.state).toBe('active');
    expect(artifact.storageKind).toBe('local-dev-disk');

    // 数据库里的产物记录必须自洽（含 createdAt，不能只靠响应里的镜像字段）
    const rows = (await db.$queryRawUnsafe(
      'SELECT id, job_id, project_id, spec_digest, store_id, tree_sha256, zip_sha256, bytes, file_count, state, storage_kind, created_at FROM cloud_export_artifacts',
    )) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(String(rows[0].id)).toBe(artifact.artifactId);
    expect(String(rows[0].job_id)).toBe(jobId);
    expect(String(rows[0].store_id)).toBe(storeId);
    expect(String(rows[0].tree_sha256)).toBe(artifact.treeSha256);
    expect(String(rows[0].zip_sha256)).toBe(artifact.zipSha256);
    expect(Number(rows[0].bytes)).toBe(artifact.bytes);
    expect(Number(rows[0].file_count)).toBe(artifact.fileCount);
    expect(String(rows[0].state)).toBe('active');
    expect(String(rows[0].storage_kind)).toBe('local-dev-disk');
    expect(rows[0].created_at instanceof Date || typeof rows[0].created_at === 'string').toBe(true);

    const download = await downloadArtifact(app.http, user.token, jobId);
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toBe('application/zip');
    expect(download.headers['x-artifact-id']).toBe(artifact.artifactId);
    expect(download.headers['x-artifact-zip-sha256']).toBe(artifact.zipSha256);
    expect(download.headers['x-artifact-tree-sha256']).toBe(artifact.treeSha256);
    expect(download.headers['x-artifact-storage-kind']).toBe('local-dev-disk');

    const buffer = download.buffer;
    // 1) 独立重算 ZIP 摘要
    const recomputedZip = createHash('sha256').update(buffer).digest('hex');
    expect(recomputedZip).toBe(artifact.zipSha256);
    expect(buffer.length).toBe(Number(artifact.bytes));

    // 2) 独立展开（自己做路径校验，不复用 Worker 的中间态）
    const expanded = mkdtempSync(join(tmpdir(), 'c1-slice-expand-'));
    const zip = zipLib.readZip(buffer);
    let fileCount = 0;
    for (const [entryPath, data] of zip.entries) {
      if (entryPath === BINDING_FILE) continue;
      expect(entryPath.includes('..')).toBe(false);
      expect(entryPath.startsWith('/')).toBe(false);
      const target = join(expanded, entryPath);
      const rootWithSep = expanded.endsWith(sep) ? expanded : expanded + sep;
      expect(target.startsWith(rootWithSep)).toBe(true);
      mkdirSync(resolve(target, '..'), { recursive: true });
      writeFileSync(target, data);
      fileCount += 1;
    }
    expect(fileCount).toBe(Number(artifact.fileCount));

    // 3) 独立重算目录树摘要
    const recomputedTree = String(digestLib.treeSha256(expanded)).replace(/^sha256:/, '');
    expect(recomputedTree).toBe(artifact.treeSha256);

    // 4) 第三方复验入口（独立校验器 + 绑定清单）
    const verify = await verifyLib.verifyArtifact({
      zipBuffer: buffer,
      expected: {
        jobId,
        artifactId: artifact.artifactId,
        specDigest,
        projectId,
        storeId,
        storeConfigVersion: 3,
        catalogVersion: 7,
      },
      workRoot: mkdtempSync(join(tmpdir(), 'c1-slice-verify-')),
    });
    expect(verify.ok, JSON.stringify(verify)).toBe(true);
    expect(verify.zipSha256).toBe(artifact.zipSha256);
    expect(verify.treeSha256).toBe(artifact.treeSha256);
    expect(verify.fileCount).toBe(Number(artifact.fileCount));
    const binding = verify.binding as Record<string, unknown>;
    expect(binding.jobId).toBe(jobId);
    expect((binding.store as Record<string, unknown>).storeId).toBe(storeId);
    expect((binding.composer as Record<string, unknown>).mode).toBe('production');
    expect(String((binding.runtime as Record<string, unknown>).apiBaseUrl).startsWith('https://')).toBe(true);

    // 5) 产物里不能出现生产禁用的东西
    const leaks: string[] = [];
    for (const [entryPath, data] of zip.entries) {
      const text = data.toString('utf8');
      if (/127\.0\.0\.1|localhost|store-demo-001|http:\/\//.test(text)) leaks.push(entryPath);
    }
    expect(leaks).toEqual([]);
  });

  it('被篡改的 ZIP 复验失败（摘要不符）', async () => {
    const { jobId, specDigest } = await submitAndRun();
    const job = await app.http
      .get(`/api/v1/cloud-export/jobs/${jobId}`)
      .set('Authorization', `Bearer ${user.token}`);
    const artifactId = String(job.body.artifactId);
    const expectedSha = String(job.body.zipSha256);
    const download = await downloadArtifact(app.http, user.token, jobId);
    const buffer = Buffer.from(download.buffer);
    // 改一个字节（找一段非压缩头的区域），摘要必然变化
    const tampered = Buffer.from(buffer);
    tampered[Math.floor(tampered.length / 2)] ^= 0xff;

    const verify = await verifyLib.verifyArtifact({
      zipBuffer: tampered,
      expected: { jobId, artifactId, specDigest, projectId, storeId },
      workRoot: mkdtempSync(join(tmpdir(), 'c1-slice-tamper-')),
    });
    expect(verify.ok).toBe(false);
    expect(String(verify.code)).toMatch(/ZIP|DIGEST|ARTIFACT/);
    // 服务端记录的摘要是原值，篡改后必然对不上
    expect(createHash('sha256').update(tampered).digest('hex')).not.toBe(expectedSha);
  });

  it('ZIP 打包拒绝路径穿越、绝对路径与重复路径', () => {
    const data = Buffer.from('x');
    const cases: Array<{ entries: Array<{ path: string; data: Buffer }>; code: RegExp }> = [
      { entries: [{ path: '../evil.txt', data }], code: /ZIP_PATH_TRAVERSAL|ZIP_PATH_INVALID/ },
      { entries: [{ path: '/etc/passwd', data }], code: /ZIP_PATH_ABSOLUTE|ZIP_PATH_INVALID/ },
      {
        entries: [
          { path: 'a/b.txt', data },
          { path: 'a/b.txt', data },
        ],
        code: /ZIP_PATH_DUPLICATE|ZIP_DUPLICATE/,
      },
    ];
    for (const item of cases) {
      let thrown: { code?: string } | null = null;
      try {
        zipLib.writeZip(item.entries);
      } catch (error) {
        thrown = error as { code?: string };
      }
      expect(thrown, '打包必须拒绝非法条目').not.toBeNull();
      expect(String(thrown?.code)).toMatch(item.code);
    }
  });

  it('读取 ZIP 时同样拦截穿越条目（不信任外部文件）', async () => {
    const { jobId } = await submitAndRun();
    const download = await downloadArtifact(app.http, user.token, jobId);
    const buffer = Buffer.from(download.buffer);

    // 找一个 8 字符的安全条目名，原位替换成同为 8 字符的穿越路径 ../pp.js
    const zip = zipLib.readZip(buffer);
    const name = zip.order.find((entry) => entry.length === 8 && /^[a-z0-9._-]+$/.test(entry));
    expect(name, '需要至少一个 8 字符条目用于构造穿越样本').toBeTruthy();
    const evil = '../pp.js';
    expect(evil.length).toBe(name!.length);
    const patched = Buffer.from(buffer);
    const from = Buffer.from(name as string, 'utf8');
    const to = Buffer.from(evil, 'utf8');
    let cursor = 0;
    let replaced = 0;
    while (cursor < patched.length) {
      const index = patched.indexOf(from, cursor);
      if (index < 0) break;
      to.copy(patched, index);
      cursor = index + to.length;
      replaced += 1;
    }
    expect(replaced).toBeGreaterThanOrEqual(2); // 本地头 + 中央目录

    let thrown: { code?: string; message?: string } | null = null;
    try {
      zipLib.readZip(patched);
    } catch (error) {
      thrown = error as { code?: string; message?: string };
    }
    expect(thrown, '读取必须拒绝穿越条目').not.toBeNull();
    expect(`${thrown?.code} ${thrown?.message}`).toMatch(/TRAVERSAL|PATH/);
  });

  it('产物目录不留中间态：临时工作目录被清理', async () => {
    const { jobId } = await submitAndRun();
    const workRoot = String(process.env.CLOUD_EXPORT_WORK_ROOT);
    expect(existsSync(join(workRoot, jobId))).toBe(false);
  });
});
