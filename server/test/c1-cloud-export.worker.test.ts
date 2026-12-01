/**
 * C1 Worker 边界：重试、重复完成、租约/attempt 围栏、失败可查询、数据库不可用明确失败、启动闸门。
 *
 * 这些都不是“理论风险”：并发领取、Worker 重启后迟到回写、重复投递都是生产里真实会发生的，
 * 所以每一条都要有可复现的断言，而不是注释里的承诺。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PrismaClient } from '@prisma/client';
import {
  type C1App,
  type UserSession,
  buildExportRequest,
  createC1App,
  createProject,
  createUserSession,
  createWorkerDeps,
  ensureC1TestDatabase,
  loadCompositionPlan,
  newCommandId,
  newStoreId,
  resetC1Tables,
} from './helpers/c1-cloud-export';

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
  user = await createUserSession(db, 'Worker 边界用户');
  storeId = newStoreId('worker');
  projectId = await createProject(app.http, user.token, { name: 'Worker 边界项目', storeId });
}, 180000);

afterAll(async () => {
  await app.close();
});

async function submitJob(request: Record<string, unknown>): Promise<string> {
  const response = await app.http
    .post('/api/v1/cloud-export/jobs')
    .set('Authorization', `Bearer ${user.token}`)
    .send(request);
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return String(response.body.jobId);
}

async function getJob(jobId: string): Promise<Record<string, unknown>> {
  const response = await app.http
    .get(`/api/v1/cloud-export/jobs/${jobId}`)
    .set('Authorization', `Bearer ${user.token}`);
  return response.body as Record<string, unknown>;
}

async function artifactCount(): Promise<number> {
  const rows = (await db.$queryRawUnsafe('SELECT COUNT(*) AS total FROM cloud_export_artifacts')) as Array<{ total: number | bigint }>;
  return Number(rows[0].total);
}

/** 一份一定会让 Composer 失败的计划（页面在 Registry 里不存在）。 */
function brokenPlan(): Record<string, unknown> {
  const plan = loadCompositionPlan();
  return { ...plan, pages: [{ pageId: 'page-that-does-not-exist' }], features: [], components: [] };
}

describe('Worker 执行边界', () => {
  it('重复执行同一 jobId 不会产生第二份产物（第二次直接跳过）', async () => {
    const jobId = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const deps = await createWorkerDeps(app);
    const { runJob } = await import('../src/worker/cloud-export.worker');

    const first = await runJob(deps, jobId);
    expect(first.status).toBe('succeeded');
    const second = await runJob(deps, jobId);
    expect(second.status).toBe('skipped');
    expect(await artifactCount()).toBe(1);
  });

  it('成功的任务不能再被 failJob 覆盖（迟到回写被拒）', async () => {
    const jobId = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const deps = await createWorkerDeps(app);
    const { runJob } = await import('../src/worker/cloud-export.worker');
    expect((await runJob(deps, jobId)).status).toBe('succeeded');

    await expect(
      deps.repository.failJob(jobId, 1, deps.leaseOwner, 'EXPORT_COMPOSE_FAILED', 'late write-back', new Date()),
    ).rejects.toMatchObject({ code: 'EXPORT_STALE_ATTEMPT' });
    expect((await getJob(jobId)).state).toBe('succeeded');
  });

  it('重复完成回写被拒，产物不会被覆盖', async () => {
    const jobId = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const deps = await createWorkerDeps(app);
    const { runJob } = await import('../src/worker/cloud-export.worker');
    expect((await runJob(deps, jobId)).status).toBe('succeeded');

    await expect(
      deps.repository.completeJob({
        attempt: 1,
        leaseOwner: deps.leaseOwner,
        artifact: {
          id: 'art_duplicated0001',
          jobId,
          projectId,
          ownerId: user.userId,
          specDigest: String((await getJob(jobId)).specDigest),
          storeId,
          storeConfigVersion: 3,
          catalogVersion: 7,
          treeSha256: 'f'.repeat(64),
          zipSha256: 'f'.repeat(64),
          bytes: 1,
          fileCount: 1,
          storageKind: 'local-dev-disk',
          storageKey: `${jobId}/art_duplicated0001.zip`,
          state: 'active',
          createdAt: new Date(),
        },
      }),
    ).rejects.toMatchObject({ code: 'EXPORT_COMPLETION_CONFLICT' });
    expect(await artifactCount()).toBe(1);
  });

  it('租约过期后重新领取会递增 attempt，旧 attempt 的回写被拒（stale attempt）', async () => {
    const jobId = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const deps = await createWorkerDeps(app);
    const now = new Date();

    const firstClaim = await deps.repository.claimJob(jobId, 'worker-old', 60000, now);
    expect(firstClaim).toBeTruthy();
    expect(firstClaim!.attempt).toBe(1);

    // 模拟 Worker 崩溃：租约过期
    await db.$executeRawUnsafe(
      'UPDATE cloud_export_jobs SET lease_expires_at = ? WHERE id = ?',
      new Date(now.getTime() - 1000).toISOString().slice(0, 19).replace('T', ' '),
      jobId,
    );

    const secondClaim = await deps.repository.claimJob(jobId, 'worker-new', 60000, new Date());
    expect(secondClaim).toBeTruthy();
    expect(secondClaim!.attempt).toBe(2);

    const artifactOf = (attemptTag: string) => ({
      id: `art_attempt${attemptTag.padStart(8, '0')}`,
      jobId,
      projectId,
      ownerId: user.userId,
      specDigest: firstClaim!.job.specDigest,
      storeId,
      storeConfigVersion: 3,
      catalogVersion: 7,
      treeSha256: 'a'.repeat(64),
      zipSha256: 'b'.repeat(64),
      bytes: 10,
      fileCount: 1,
      storageKind: 'local-dev-disk',
      storageKey: `${jobId}/art_attempt${attemptTag}.zip`,
      state: 'active' as const,
      createdAt: new Date(),
    });

    // 旧 attempt 回写：拒绝
    await expect(
      deps.repository.completeJob({ attempt: 1, leaseOwner: 'worker-old', artifact: artifactOf('1') }),
    ).rejects.toMatchObject({ code: 'EXPORT_STALE_ATTEMPT' });
    expect(await artifactCount()).toBe(0);

    // 新 attempt 回写：接受
    const completed = await deps.repository.completeJob({ attempt: 2, leaseOwner: 'worker-new', artifact: artifactOf('2') });
    expect(completed.state).toBe('succeeded');
    expect(await artifactCount()).toBe(1);
    expect((await getJob(jobId)).state).toBe('succeeded');
  });

  it('并发领取同一任务只有一个 Worker 拿到（不会双跑）', async () => {
    const jobId = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const deps = await createWorkerDeps(app);
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_item, index) => deps.repository.claimJob(jobId, `worker-${index}`, 60000, new Date())),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});

describe('失败与重试', () => {
  it('Composer 失败时任务落到 failed，带稳定错误码且可查询', async () => {
    const jobId = await submitJob(
      buildExportRequest({ projectId, commandId: newCommandId(), storeId, plan: brokenPlan() }),
    );
    const deps = await createWorkerDeps(app);
    const { runJob } = await import('../src/worker/cloud-export.worker');
    const outcome = await runJob(deps, jobId);
    expect(outcome.status).toBe('failed');
    expect(String((outcome as { code?: string }).code)).toMatch(/^EXPORT_/);

    const job = await getJob(jobId);
    expect(job.state).toBe('failed');
    expect((job.error as Record<string, unknown>).code).toBe(String((outcome as { code?: string }).code));
    expect(await artifactCount()).toBe(0);
  });

  it('失败任务可以重试：retry 回到 queued，再由 Worker 领取执行', async () => {
    const jobId = await submitJob(
      buildExportRequest({ projectId, commandId: newCommandId(), storeId, plan: brokenPlan() }),
    );
    const deps = await createWorkerDeps(app);
    const { runJob } = await import('../src/worker/cloud-export.worker');
    expect((await runJob(deps, jobId)).status).toBe('failed');

    const retry = await app.http
      .post(`/api/v1/cloud-export/jobs/${jobId}/retry`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(retry.status).toBe(200);
    expect(retry.body.state).toBe('queued');

    const again = await runJob(deps, jobId);
    expect(again.status).toBe('failed'); // 计划本身坏，重试也不会奇迹成功
    expect((await getJob(jobId)).state).toBe('failed');
    const attempts = (await db.$queryRawUnsafe('SELECT attempts FROM cloud_export_jobs WHERE id = ?', jobId)) as Array<{
      attempts: number;
    }>;
    expect(Number(attempts[0].attempts)).toBe(2);
  });

  it('已成功任务不允许 retry（状态机拒绝）', async () => {
    const jobId = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const deps = await createWorkerDeps(app);
    const { runJob } = await import('../src/worker/cloud-export.worker');
    expect((await runJob(deps, jobId)).status).toBe('succeeded');

    const retry = await app.http
      .post(`/api/v1/cloud-export/jobs/${jobId}/retry`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('EXPORT_JOB_STATE_INVALID');
  });

  it('取消后的任务不再执行；从 cancelled 重试可重新排队并成功', async () => {
    const jobId = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const deps = await createWorkerDeps(app);

    const cancel = await app.http
      .post(`/api/v1/cloud-export/jobs/${jobId}/cancel`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(cancel.status).toBe(200);
    expect(cancel.body.state).toBe('cancelled');

    const { runJob } = await import('../src/worker/cloud-export.worker');
    const skipped = await runJob(deps, jobId);
    expect(skipped.status).toBe('skipped');
    expect(await artifactCount()).toBe(0);

    const retry = await app.http
      .post(`/api/v1/cloud-export/jobs/${jobId}/retry`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(retry.status).toBe(200);
    expect((await runJob(deps, jobId)).status).toBe('succeeded');
  });
});

describe('产物归属：任务与产物不能错配', () => {
  it('另一个未完成任务不能借用别人的产物', async () => {
    const doneJob = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const deps = await createWorkerDeps(app);
    const { runJob } = await import('../src/worker/cloud-export.worker');
    expect((await runJob(deps, doneJob)).status).toBe('succeeded');

    const pendingJob = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    const response = await app.http
      .get(`/api/v1/cloud-export/jobs/${pendingJob}/artifact`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('EXPORT_ARTIFACT_NOT_FOUND');
  });
});

describe('运行环境闸门与数据库不可用', () => {
  it('Worker 缺 SERVER_PROFILE=cloud 时拒绝启动', async () => {
    const { assertWorkerEnvironment, WorkerProfileError } = await import('../src/worker/worker-profile');
    const { main } = await import('../src/worker/main');

    expect(() => assertWorkerEnvironment({ DATABASE_URL: 'mysql://x/y' })).toThrowError(WorkerProfileError);
    expect(() => assertWorkerEnvironment({ SERVER_PROFILE: 'local', DATABASE_URL: 'mysql://x/y' })).toThrowError(
      /SERVER_PROFILE=cloud/,
    );
    expect(() => assertWorkerEnvironment({ SERVER_PROFILE: 'cloud' })).toThrowError(/DATABASE_URL/);

    // 入口进程直接以 78 退出，不会退化成本地模式
    const originalProfile = process.env.SERVER_PROFILE;
    process.env.SERVER_PROFILE = 'local';
    try {
      expect(await main([])).toBe(78);
    } finally {
      if (originalProfile === undefined) delete process.env.SERVER_PROFILE;
      else process.env.SERVER_PROFILE = originalProfile;
    }
  });

  it('云 profile 下 Worker 配置可正常解析', async () => {
    const { assertWorkerEnvironment } = await import('../src/worker/worker-profile');
    const config = assertWorkerEnvironment({
      SERVER_PROFILE: 'cloud',
      DATABASE_URL: 'mysql://user:pass@127.0.0.1:3306/db',
      CLOUD_EXPORT_WORKER_ID: 'worker-test-1',
    });
    expect(config.profile).toBe('cloud');
    expect(config.leaseOwner).toBe('worker-test-1');
    expect(config.leaseTtlMs).toBeGreaterThan(0);
  });

  it('数据库不可用时明确报错，不伪造成功', async () => {
    const { CloudExportRepository } = await import('../src/cloud-export/cloud-export.repository');
    const { CloudExportService } = await import('../src/cloud-export/cloud-export.service');
    const brokenPrisma = new PrismaClient({
      datasourceUrl: 'mysql://smart:wrong@127.0.0.1:3399/smart_store_unreachable',
    });
    try {
      const repository = new CloudExportRepository(brokenPrisma as never);
      const service = new CloudExportService(repository as never);
      await expect(service.listProjects(user)).rejects.toMatchObject({
        code: 'EXPORT_STORAGE_UNAVAILABLE',
        status: 503,
      });
      await expect(repository.ping()).rejects.toMatchObject({ code: 'EXPORT_STORAGE_UNAVAILABLE' });
    } finally {
      await brokenPrisma.$disconnect().catch(() => undefined);
    }
  });
});

describe('任务状态机只由服务端推进', () => {
  it('客户端无法把任务直接改成 succeeded（无对应入口）', async () => {
    const jobId = await submitJob(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    for (const path of ['/complete', '/succeed', '/artifact']) {
      const response = await app.http
        .post(`/api/v1/cloud-export/jobs/${jobId}${path}`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ state: 'succeeded' });
      expect([404, 405]).toContain(response.status);
    }
    expect((await getJob(jobId)).state).toBe('queued');
  });

  it('未知 jobId 一律 404（不泄漏其他用户任务存在性）', async () => {
    const response = await app.http
      .get('/api/v1/cloud-export/jobs/job_zzzzzzzzzzzzzzzzzzzz')
      .set('Authorization', `Bearer ${user.token}`);
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('EXPORT_JOB_NOT_FOUND');
  });
});
