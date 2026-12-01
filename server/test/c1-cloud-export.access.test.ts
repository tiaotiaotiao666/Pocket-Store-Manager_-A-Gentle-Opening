/**
 * C1 身份与归属矩阵（真实 MySQL + 真实会话）。
 *
 * 覆盖：匿名/登录/跨用户/伪造身份头、两用户两项目两门店隔离、profile 闸门、
 * 开发登录路由在云 profile 下不存在。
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
  newCommandId,
  newStoreId,
  resetC1Tables,
} from './helpers/c1-cloud-export';

let db: PrismaClient;
let cloud: C1App;
let alice: UserSession;
let bob: UserSession;

beforeAll(async () => {
  await ensureC1TestDatabase();
  cloud = await createC1App();
  db = cloud.prisma;
}, 180000);

beforeEach(async () => {
  await resetC1Tables(db);
  alice = await createUserSession(db, 'C1 用户甲');
  bob = await createUserSession(db, 'C1 用户乙');
  // 每个用例一个干净的 app 实例，避免限额状态互相影响。
  await cloud.close();
  cloud = await createC1App();
  db = cloud.prisma;
}, 180000);

afterAll(async () => {
  await cloud.close();
});

describe('身份与鉴权', () => {
  it('匿名提交导出任务被拒绝', async () => {
    const response = await cloud.http
      .post('/api/v1/cloud-export/jobs')
      .send(buildExportRequest({ projectId: 'p_aaaaaaaa1234', commandId: newCommandId(), storeId: newStoreId() }));
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('AUTH_REQUIRED');
  });

  it('伪造身份头不能替代会话（无 header 即无身份）', async () => {
    const response = await cloud.http
      .post('/api/v1/cloud-export/projects')
      .set('X-User-Id', alice.userId)
      .set('X-Cloud-User', alice.userId)
      .send({ name: '伪造项目', storeId: newStoreId() });
    expect(response.status).toBe(401);
  });

  it('无效 token 被拒绝', async () => {
    const response = await cloud.http
      .get('/api/v1/cloud-export/projects')
      .set('Authorization', 'Bearer not-a-real-token');
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('AUTH_INVALID');
  });

  it('登录用户可以创建项目并读回自己的项目列表', async () => {
    const projectId = await createProject(cloud.http, alice.token, { name: '我的门店项目', storeId: newStoreId('a') });
    expect(projectId).toMatch(/^p_[a-z0-9]{8,24}$/);

    const list = await cloud.http.get('/api/v1/cloud-export/projects').set('Authorization', `Bearer ${alice.token}`);
    expect(list.status).toBe(200);
    expect(list.body.projects).toHaveLength(1);
    expect(list.body.projects[0].storeId).toBe('store-c1-test-a');

    const single = await cloud.http
      .get(`/api/v1/cloud-export/projects/${projectId}`)
      .set('Authorization', `Bearer ${alice.token}`);
    expect(single.status).toBe(200);
    expect(single.body.projectId).toBe(projectId);
  });

  it('创建项目必须显式绑定门店', async () => {
    const response = await cloud.http
      .post('/api/v1/cloud-export/projects')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ name: '没有门店' });
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('EXPORT_STORE_BINDING_MISSING');
  });

  it('同一用户同名项目返回稳定冲突码', async () => {
    await createProject(cloud.http, alice.token, { name: '同名项目', storeId: newStoreId('a') });
    const again = await cloud.http
      .post('/api/v1/cloud-export/projects')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ name: '同名项目', storeId: newStoreId('a') });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('EXPORT_PROJECT_EXISTS');
  });
});

describe('跨用户隔离（服务端拒绝，不靠前端隐藏）', () => {
  it('用户乙读不到用户甲的项目', async () => {
    const projectId = await createProject(cloud.http, alice.token, { name: '甲的项目', storeId: newStoreId('a') });
    const response = await cloud.http
      .get(`/api/v1/cloud-export/projects/${projectId}`)
      .set('Authorization', `Bearer ${bob.token}`);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('EXPORT_FORBIDDEN');

    const list = await cloud.http.get('/api/v1/cloud-export/projects').set('Authorization', `Bearer ${bob.token}`);
    expect(list.body.projects).toEqual([]);
  });

  it('用户乙不能往用户甲的项目提交任务', async () => {
    const storeId = newStoreId('a');
    const projectId = await createProject(cloud.http, alice.token, { name: '甲的项目', storeId });
    const request = buildExportRequest({ projectId, commandId: newCommandId(), storeId });
    const response = await cloud.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${bob.token}`)
      .send(request);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('EXPORT_FORBIDDEN');

    // 甲的项目里没有任何任务被创建（跨用户提交不得产生副作用）
    const rows = await db.$queryRawUnsafe('SELECT COUNT(*) AS total FROM cloud_export_jobs');
    expect(Number((rows as Array<{ total: number }>)[0].total)).toBe(0);
  });

  it('用户乙查不到/下载不了用户甲的任务与产物', async () => {
    const storeId = newStoreId('a');
    const projectId = await createProject(cloud.http, alice.token, { name: '甲的项目', storeId });
    const submit = await cloud.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${alice.token}`)
      .send(buildExportRequest({ projectId, commandId: newCommandId(), storeId }));
    expect(submit.status).toBe(201);
    const jobId = String(submit.body.jobId);

    const status = await cloud.http
      .get(`/api/v1/cloud-export/jobs/${jobId}`)
      .set('Authorization', `Bearer ${bob.token}`);
    expect(status.status).toBe(404);
    expect(status.body.code).toBe('EXPORT_JOB_NOT_FOUND');

    const download = await cloud.http
      .get(`/api/v1/cloud-export/jobs/${jobId}/artifact`)
      .set('Authorization', `Bearer ${bob.token}`);
    expect(download.status).toBe(404);

    const cancel = await cloud.http
      .post(`/api/v1/cloud-export/jobs/${jobId}/cancel`)
      .set('Authorization', `Bearer ${bob.token}`);
    expect(cancel.status).toBe(404);
  });

  it('两用户两项目两门店完全隔离：任务互不影响', async () => {
    const aliceStore = newStoreId('a');
    const bobStore = newStoreId('b');
    const aliceProject = await createProject(cloud.http, alice.token, { name: '甲店项目', storeId: aliceStore });
    const bobProject = await createProject(cloud.http, bob.token, { name: '乙店项目', storeId: bobStore });
    expect(aliceProject).not.toBe(bobProject);

    const commandId = newCommandId('shared');
    const aliceSubmit = await cloud.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${alice.token}`)
      .send(buildExportRequest({ projectId: aliceProject, commandId, storeId: aliceStore }));
    const bobSubmit = await cloud.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${bob.token}`)
      .send(buildExportRequest({ projectId: bobProject, commandId, storeId: bobStore }));

    expect(aliceSubmit.status).toBe(201);
    expect(bobSubmit.status).toBe(201);
    // 同一 commandId 在两个项目下有各自的 job（幂等范围含 projectId）
    expect(aliceSubmit.body.jobId).not.toBe(bobSubmit.body.jobId);

    const rows = (await db.$queryRawUnsafe('SELECT project_id, store_id FROM cloud_export_snapshots ORDER BY project_id')) as Array<{
      project_id: string;
      store_id: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.project_id)).size).toBe(2);
    expect(rows.map((row) => row.store_id).sort()).toEqual([aliceStore, bobStore].sort());
  });

  it('不存在的项目返回 404 而不是 403（不泄漏存在性）', async () => {
    const response = await cloud.http
      .get('/api/v1/cloud-export/projects/p_zzzzzzzz9999')
      .set('Authorization', `Bearer ${alice.token}`);
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('EXPORT_PROJECT_NOT_FOUND');
  });
});

describe('门店绑定与规格一致性', () => {
  it('快照门店与项目绑定门店不一致被拒绝', async () => {
    const projectStore = newStoreId('a');
    const projectId = await createProject(cloud.http, alice.token, { name: '门店绑定', storeId: projectStore });
    const response = await cloud.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${alice.token}`)
      .send(buildExportRequest({ projectId, commandId: newCommandId(), storeId: newStoreId('b') }));
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('EXPORT_PROJECT_STORE_MISMATCH');
  });

  it('CompositionPlan 与摘要不匹配时被拒绝（EXPORT_INCOMPATIBLE）', async () => {
    const storeId = newStoreId('a');
    const projectId = await createProject(cloud.http, alice.token, { name: '摘要不符', storeId });
    const request = buildExportRequest({ projectId, commandId: newCommandId(), storeId });
    const template = request.template as Record<string, unknown>;
    // 只改 Plan 内容，摘要保持旧值 → specDigest 会随之变化，因此需要一并重算
    const tampered = { ...request, template: { ...template, compositionPlan: { ...(template.compositionPlan as object), planVersion: '2.0.0' } } };
    const { computeSpecDigest } = await import('../src/cloud-export/cloud-export.contract');
    const response = await cloud.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ ...tampered, specDigest: computeSpecDigest(tampered) });
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('EXPORT_INCOMPATIBLE');
  });
});

describe('profile 闸门', () => {
  it('云 profile 下不注册开发登录路由', async () => {
    const response = await cloud.http.post('/api/v1/cloud-export/dev/login').send({ displayName: 'dev' });
    expect(response.status).toBe(404);
  });

  it('既没有 SERVER_PROFILE=cloud 也没有本地开发开关时拒绝服务', async () => {
    const { CloudExportRepository } = await import('../src/cloud-export/cloud-export.repository');
    const { CloudExportService } = await import('../src/cloud-export/cloud-export.service');
    const repository = cloud.app.get(CloudExportRepository);
    const service = new CloudExportService(repository as never);

    const originalProfile = process.env.SERVER_PROFILE;
    const originalLocalDev = process.env.CLOUD_EXPORT_LOCAL_DEV;
    process.env.SERVER_PROFILE = 'local';
    delete process.env.CLOUD_EXPORT_LOCAL_DEV;
    try {
      expect(() => service.ensureEnabled()).toThrowError(/SERVER_PROFILE=cloud/);
      await expect(service.listProjects(alice)).rejects.toMatchObject({
        code: 'EXPORT_PROFILE_REQUIRED',
        status: 403,
      });
    } finally {
      if (originalProfile === undefined) delete process.env.SERVER_PROFILE;
      else process.env.SERVER_PROFILE = originalProfile;
      if (originalLocalDev === undefined) delete process.env.CLOUD_EXPORT_LOCAL_DEV;
      else process.env.CLOUD_EXPORT_LOCAL_DEV = originalLocalDev;
    }
  });
});
