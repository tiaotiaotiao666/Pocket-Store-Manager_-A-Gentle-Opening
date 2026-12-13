import { describe, expect, it, vi } from 'vitest';
import { APP_FILTER } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AdminModule } from '../src/admin/admin.module';
import { AllExceptionsFilter } from '../src/common/http/all-exceptions.filter';
import { PrismaService } from '../src/database/prisma.service';
import { ModelQuotaService } from '../src/model-gateway/model-quota.service';
import { ModelCallLogRepository } from '../src/model-gateway/model-call-log.repository';

const ADMIN_TOKEN = 'token-abcdefghijklmnop';

interface FakeOptions {
  session?: { id: string; userId: string; displayName: string } | null;
  adminFlag?: number | Error;
  jobRows?: Array<Record<string, unknown>>;
  artifactRows?: Array<Record<string, unknown>>;
}

function createFakePrisma(options: FakeOptions) {
  const sqls: string[] = [];
  const prisma = {
    session: {
      findUnique: async () =>
        options.session
          ? {
              id: options.session.id,
              expiresAt: new Date(Date.now() + 60_000),
              user: { id: options.session.userId, displayName: options.session.displayName },
            }
          : null,
    },
    $queryRawUnsafe: async (sql: string) => {
      sqls.push(sql);
      if (sql.includes('is_platform_admin')) {
        if (options.adminFlag instanceof Error) throw options.adminFlag;
        return [{ flag: options.adminFlag ?? 0 }];
      }
      if (sql.includes('cloud_export_jobs')) {
        if (sql.includes('GROUP BY')) return [{ key: 'succeeded', total: 2 }];
        if (sql.includes('LIMIT')) return options.jobRows ?? [];
        return [{ total: 2 }];
      }
      if (sql.includes('cloud_export_artifacts')) {
        if (sql.includes('GROUP BY')) return [{ key: 'ready', total: 1 }];
        if (sql.includes('LIMIT')) return options.artifactRows ?? [];
        return [{ total: 1, bytes: 1024 }];
      }
      if (sql.includes('model_call_logs') || sql.includes('model_usage_counters') || sql.includes('admin_audit_logs')) {
        if (sql.includes('COUNT(*)')) return [{ total: 0 }];
        return [];
      }
      if (sql.includes('GROUP BY')) return [];
      if (sql.includes('SUM(')) return [{ total: 0, bytes: 0 }];
      if (sql.includes('COUNT(*)')) return [{ total: 0 }];
      return [];
    },
    $executeRawUnsafe: async () => 1,
  };
  return { prisma, sqls };
}

async function createAdminApp(options: FakeOptions): Promise<{ app: INestApplication; sqls: string[] }> {
  const { prisma, sqls } = createFakePrisma(options);
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), AdminModule],
    providers: [{ provide: APP_FILTER, useClass: AllExceptionsFilter }],
  })
    .overrideProvider(PrismaService)
    .useValue(prisma)
    .overrideProvider(ModelQuotaService)
    .useValue({
      limits: () => ({ enforced: false, maxRequests: 100, maxImages: 10, maxTokens: 1000 }),
      listUsage: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
    })
    .overrideProvider(ModelCallLogRepository)
    .useValue({ list: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }) })
    .compile();

  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  await app.init();
  return { app, sqls };
}

const ADMIN_ROUTES = ['overview', 'model-calls', 'providers', 'quotas', 'audit-logs', 'jobs', 'artifacts'];

describe('C5-A2 管理 API：直接请求也绕不过 Guard', () => {
  it('无 Session → 全部 401', async () => {
    const { app } = await createAdminApp({ session: null });
    try {
      for (const route of ADMIN_ROUTES) {
        const response = await request(app.getHttpServer()).get(`/api/v1/admin/${route}`);
        expect(response.status).toBe(401);
        expect(response.body.code).toBe('AUTH_REQUIRED');
      }
    } finally {
      await app.close();
    }
  });

  it('普通用户 → 全部 403（前端 role=admin 无效）', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-1', userId: 'user-1', displayName: '普通用户' },
      adminFlag: 0,
    });
    try {
      for (const route of ADMIN_ROUTES) {
        const response = await request(app.getHttpServer())
          .get(`/api/v1/admin/${route}`)
          .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
          .set('X-Role', 'admin');
        expect(response.status).toBe(403);
        expect(response.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
      }
    } finally {
      await app.close();
    }
  });

  it('无法核实管理员身份 → 503，且不放行数据', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-1', userId: 'user-1', displayName: '用户' },
      adminFlag: new Error('db down'),
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/overview')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('PLATFORM_ADMIN_VERIFY_UNAVAILABLE');
      expect(response.body).not.toHaveProperty('users');
    } finally {
      await app.close();
    }
  });

  it('只有 GET：写操作方法不存在', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
    });
    try {
      const post = await request(app.getHttpServer())
        .post('/api/v1/admin/providers')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
        .send({ apiKey: 'sk-should-not-be-accepted' });
      expect([404, 405]).toContain(post.status);

      const del = await request(app.getHttpServer())
        .delete('/api/v1/admin/jobs/1')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
      expect([404, 405]).toContain(del.status);
    } finally {
      await app.close();
    }
  });
});

describe('C5-A2 管理 API：只读列表与 Provider 脱敏', () => {
  it('jobs：保留 A1 汇总字段，并追加白名单分页列表', async () => {
    const { app, sqls } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
      jobRows: [
        {
          id: 'job-1',
          project_id: 'proj-1',
          state: 'succeeded',
          progress_stage: 'done',
          progress_percent: 100,
          error_code: null,
          attempts: 1,
          created_at: new Date('2026-12-13T01:02:03.000Z'),
          updated_at: new Date('2026-12-13T01:03:03.000Z'),
          owner_id: 'user-secret-owner',
          error_message: '内部错误正文',
        },
      ],
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/jobs?page=1&pageSize=20')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
      expect(response.status).toBe(200);
      // A1 既有字段语义不变。
      expect(response.body.total).toBe(2);
      expect(response.body.byState).toEqual({ succeeded: 2 });
      expect(typeof response.body.recent24h).toBe('number');
      // 追加字段。
      expect(response.body.page).toBe(1);
      expect(response.body.pageSize).toBe(20);
      expect(response.body.listTotal).toBe(2);
      expect(response.body.items).toHaveLength(1);
      expect(Object.keys(response.body.items[0]).sort()).toEqual([
        'attempts',
        'createdAt',
        'errorCode',
        'id',
        'progressPercent',
        'progressStage',
        'projectId',
        'state',
        'updatedAt',
      ]);
      expect(JSON.stringify(response.body)).not.toContain('user-secret-owner');
      expect(JSON.stringify(response.body)).not.toContain('内部错误正文');

      // SQL 层也只选白名单列。
      const listSql = sqls.find((sql) => sql.includes('cloud_export_jobs') && sql.includes('LIMIT'));
      expect(listSql).toBeTruthy();
      expect(listSql).not.toContain('owner_id');
      expect(listSql).not.toContain('error_message');
      expect(listSql).not.toContain('snapshot_id');
    } finally {
      await app.close();
    }
  });

  it('artifacts：保留汇总字段，列表不含 storageKey / 摘要 / ownerId', async () => {
    const { app, sqls } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
      artifactRows: [
        {
          id: 'art-1',
          job_id: 'job-1',
          project_id: 'proj-1',
          state: 'ready',
          bytes: 1024,
          file_count: 3,
          storage_kind: 'local',
          created_at: new Date('2026-12-13T01:03:03.000Z'),
          storage_key: '/private/path/secret.zip',
          owner_id: 'user-secret-owner',
        },
      ],
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/artifacts?page=2&pageSize=10')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
      expect(response.status).toBe(200);
      expect(response.body.total).toBe(1);
      expect(response.body.totalBytes).toBe(1024);
      expect(response.body.byState).toEqual({ ready: 1 });
      expect(response.body.page).toBe(2);
      expect(response.body.pageSize).toBe(10);
      expect(Object.keys(response.body.items[0]).sort()).toEqual([
        'bytes',
        'createdAt',
        'fileCount',
        'id',
        'jobId',
        'projectId',
        'state',
        'storageKind',
      ]);
      expect(JSON.stringify(response.body)).not.toContain('/private/path/secret.zip');

      const listSql = sqls.find((sql) => sql.includes('cloud_export_artifacts') && sql.includes('LIMIT'));
      expect(listSql).toBeTruthy();
      expect(listSql).not.toContain('storage_key');
      expect(listSql).not.toContain('owner_id');
    } finally {
      await app.close();
    }
  });

  it('providers：只暴露 configured 布尔值，不出现任何密钥字段', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-server-side-secret-key');
    const { app } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/providers')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body.providers)).toBe(true);
      for (const provider of response.body.providers) {
        expect(typeof provider.configured).toBe('boolean');
        expect(Object.keys(provider)).not.toContain('apiKey');
        expect(Object.keys(provider)).not.toContain('key');
        expect(Object.keys(provider)).not.toContain('secret');
      }
      expect(JSON.stringify(response.body)).not.toContain('sk-server-side-secret-key');
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });

  it('quotas：limits.enforced 原样返回，页面据此区分「已启用 / 仅记账」', async () => {
    const { app } = await createAdminApp({
      session: { id: 'session-admin', userId: 'user-admin', displayName: '平台管理员' },
      adminFlag: 1,
    });
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/admin/quotas?page=1&pageSize=20')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
      expect(response.status).toBe(200);
      expect(response.body.limits.enforced).toBe(false);
      expect(response.body.usage.items).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
