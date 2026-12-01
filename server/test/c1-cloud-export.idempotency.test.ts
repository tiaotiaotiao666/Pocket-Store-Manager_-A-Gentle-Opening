/**
 * C1 幂等与配额（真实 MySQL 唯一约束 + 事务）。
 *
 * 覆盖：同 commandId 同规格串行/并发复用、同 commandId 不同规格稳定拒绝、
 * 幂等范围含 projectId、日配额/活跃任务/每分钟限流，且重放不消耗配额。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@prisma/client';
import {
  type C1App,
  type UserSession,
  buildExportRequest,
  createC1App,
  createProject,
  createUserSession,
  ensureC1TestDatabase,
  loadCompositionPlan,
  newCommandId,
  newStoreId,
  resetC1Tables,
} from './helpers/c1-cloud-export';

let db: PrismaClient;
let app: C1App;
let user: UserSession;
let storeId: string;
let projectId: string;

beforeAll(async () => {
  await ensureC1TestDatabase();
}, 180000);

beforeEach(async () => {
  if (app) await app.close();
  app = await createC1App();
  db = app.prisma;
  await resetC1Tables(db);
  user = await createUserSession(db, '幂等测试用户');
  storeId = newStoreId('idem');
  projectId = await createProject(app.http, user.token, { name: '幂等项目', storeId });
}, 180000);

afterAll(async () => {
  if (app) await app.close();
});

async function submit(request: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await app.http
    .post('/api/v1/cloud-export/jobs')
    .set('Authorization', `Bearer ${user.token}`)
    .send(request);
  return { status: response.status, body: response.body as Record<string, unknown> };
}

async function countJobs(): Promise<number> {
  const rows = (await db.$queryRawUnsafe('SELECT COUNT(*) AS total FROM cloud_export_jobs')) as Array<{ total: number | bigint }>;
  return Number(rows[0].total);
}

describe('同 commandId 的幂等语义', () => {
  it('同规格串行重放：返回同一 jobId，不重复建任务/快照，不重复消耗 worker', async () => {
    const commandId = newCommandId();
    const request = buildExportRequest({ projectId, commandId, storeId });

    const first = await submit(request);
    expect(first.status).toBe(201);
    expect(first.body.reusedJob).toBe(false);

    const second = await submit(request);
    expect(second.status).toBe(200);
    expect(second.body.reusedJob).toBe(true);
    expect(second.body.jobId).toBe(first.body.jobId);

    expect(await countJobs()).toBe(1);
    const snapshots = (await db.$queryRawUnsafe('SELECT COUNT(*) AS total FROM cloud_export_snapshots')) as Array<{ total: number | bigint }>;
    expect(Number(snapshots[0].total)).toBe(1);
    const job = (await db.$queryRawUnsafe('SELECT attempts, state FROM cloud_export_jobs')) as Array<{ attempts: number; state: string }>;
    expect(job[0].state).toBe('queued');
    expect(Number(job[0].attempts)).toBe(0);
  });

  it('并发 20 次同 commandId：只产生 1 个任务，所有响应指向同一 jobId', async () => {
    const commandId = newCommandId();
    const request = buildExportRequest({ projectId, commandId, storeId });
    const responses = await Promise.all(Array.from({ length: 20 }, () => submit(request)));
    const jobIds = new Set(responses.map((item) => item.body.jobId));
    expect([...jobIds]).toHaveLength(1);
    for (const item of responses) {
      expect([200, 201]).toContain(item.status);
    }
    expect(responses.filter((item) => item.status === 201)).toHaveLength(1);
    expect(await countJobs()).toBe(1);
  });

  it('同 commandId 不同规格：稳定拒绝，不覆盖已有任务', async () => {
    const commandId = newCommandId();
    const first = await submit(buildExportRequest({ projectId, commandId, storeId }));
    expect(first.status).toBe(201);

    const changedPlan = { ...loadCompositionPlan(), planVersion: '1.9.0' };
    const conflicting = await submit(buildExportRequest({ projectId, commandId, storeId, plan: changedPlan }));
    expect(conflicting.status).toBe(409);
    expect(conflicting.body.code).toBe('EXPORT_SPEC_CONFLICT');

    // 再重放一次仍然拒绝（幂等判断可重复）
    const again = await submit(buildExportRequest({ projectId, commandId, storeId, plan: changedPlan }));
    expect(again.status).toBe(409);

    expect(await countJobs()).toBe(1);
    const snapshot = (await db.$queryRawUnsafe('SELECT spec_digest FROM cloud_export_snapshots')) as Array<{ spec_digest: string }>;
    expect(snapshot[0].spec_digest).toBe(String(first.body.specDigest));
  });

  it('幂等范围包含 projectId：同一 commandId 在另一个项目下是独立任务', async () => {
    const commandId = newCommandId();
    const otherStore = newStoreId('idem2');
    const otherProject = await createProject(app.http, user.token, { name: '幂等项目二', storeId: otherStore });

    const first = await submit(buildExportRequest({ projectId, commandId, storeId }));
    const second = await submit(buildExportRequest({ projectId: otherProject, commandId, storeId: otherStore }));
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.jobId).not.toBe(first.body.jobId);
    expect(await countJobs()).toBe(2);
  });

  it('快照不可变：重放不会改写已存在的快照内容', async () => {
    const commandId = newCommandId();
    const first = await submit(buildExportRequest({ projectId, commandId, storeId }));
    expect(first.status).toBe(201);
    const before = (await db.$queryRawUnsafe('SELECT payload FROM cloud_export_snapshots')) as Array<{ payload: string }>;
    await submit(buildExportRequest({ projectId, commandId, storeId }));
    const after = (await db.$queryRawUnsafe('SELECT payload FROM cloud_export_snapshots')) as Array<{ payload: string }>;
    expect(String(after[0].payload)).toBe(String(before[0].payload));
  });
});

describe('配额与限流（按用户，不按 IP/token 摘要）', () => {
  it('日配额用尽返回 429，但重放已有 commandId 仍成功', async () => {
    await app.close();
    app = await createC1App({ quota: { dailyLimit: 1, maxActiveJobs: 100, submissionsPerMinute: 1000 } });
    db = app.prisma;
    await resetC1Tables(db);
    user = await createUserSession(db, '配额用户');
    storeId = newStoreId('quota');
    projectId = await createProject(app.http, user.token, { name: '配额项目', storeId });

    const commandId = newCommandId();
    const request = buildExportRequest({ projectId, commandId, storeId });
    expect((await submit(request)).status).toBe(201);

    // 重放：不算新提交，不消耗配额
    const replay = await submit(request);
    expect(replay.status).toBe(200);

    const blocked = await submit(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('EXPORT_QUOTA_EXCEEDED');
  });

  it('每分钟提交限流生效（EXPORT_RATE_LIMITED）', async () => {
    await app.close();
    app = await createC1App({ quota: { dailyLimit: 100, maxActiveJobs: 100, submissionsPerMinute: 2 } });
    db = app.prisma;
    await resetC1Tables(db);
    user = await createUserSession(db, '限流用户');
    storeId = newStoreId('rate');
    projectId = await createProject(app.http, user.token, { name: '限流项目', storeId });

    expect((await submit(buildExportRequest({ projectId, commandId: newCommandId(), storeId }))).status).toBe(201);
    expect((await submit(buildExportRequest({ projectId, commandId: newCommandId(), storeId }))).status).toBe(201);
    const third = await submit(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    expect(third.status).toBe(429);
    expect(third.body.code).toBe('EXPORT_RATE_LIMITED');
  });

  it('限流按用户隔离：另一个用户不受影响', async () => {
    await app.close();
    app = await createC1App({ quota: { dailyLimit: 100, maxActiveJobs: 100, submissionsPerMinute: 1 } });
    db = app.prisma;
    await resetC1Tables(db);
    user = await createUserSession(db, '限流甲');
    storeId = newStoreId('rate-a');
    projectId = await createProject(app.http, user.token, { name: '限流甲项目', storeId });
    expect((await submit(buildExportRequest({ projectId, commandId: newCommandId(), storeId }))).status).toBe(201);

    const blocked = await submit(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    expect(blocked.body.code).toBe('EXPORT_RATE_LIMITED');

    const other = await createUserSession(db, '限流乙');
    const otherStore = newStoreId('rate-b');
    const otherProject = await createProject(app.http, other.token, { name: '限流乙项目', storeId: otherStore });
    const otherSubmit = await app.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${other.token}`)
      .send(buildExportRequest({ projectId: otherProject, commandId: newCommandId(), storeId: otherStore }));
    expect(otherSubmit.status).toBe(201);
  });

  it('活跃任务数上限生效（未消费的任务不能无限堆积）', async () => {
    await app.close();
    app = await createC1App({ quota: { dailyLimit: 100, maxActiveJobs: 1, submissionsPerMinute: 1000 } });
    db = app.prisma;
    await resetC1Tables(db);
    user = await createUserSession(db, '活跃上限用户');
    storeId = newStoreId('active');
    projectId = await createProject(app.http, user.token, { name: '活跃上限项目', storeId });

    expect((await submit(buildExportRequest({ projectId, commandId: newCommandId(), storeId }))).status).toBe(201);
    const blocked = await submit(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('EXPORT_QUOTA_EXCEEDED');
  });
});
