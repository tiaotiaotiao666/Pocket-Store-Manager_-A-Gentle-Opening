import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import request from 'supertest';

import { installAdminStatic } from '../src/main';

const REPO_ADMIN_DIR = resolve(__dirname, '..', '..', 'cloud-admin');
const OUTSIDE_MARKER = 'c5a2-outside-secret-marker';

let outsideDir: string;
let outsideFile: string;

/** 模拟 Nest 已注册的 API 路由；/admin 只能挂在这些路由之外，不能覆盖它们。 */
function createApp(adminDir: string | null): express.Express {
  const app = express();
  app.get('/api/v1/admin/overview', (_request, response) => {
    response.status(401).json({ code: 'AUTH_REQUIRED', message: '未登录' });
  });
  app.get('/api/v1/cloud-export/jobs/:jobId/artifact', (request_, response) => {
    response.status(200).type('application/zip').send(`zip-${request_.params.jobId}`);
  });
  app.get('/health', (_request, response) => response.json({ status: 'ok' }));
  app.use('/api/v1', (_request, response) => response.status(404).json({ code: 'NOT_FOUND' }));

  if (adminDir) {
    installAdminStatic({ getHttpAdapter: () => ({ getInstance: () => app }) } as unknown as INestApplication, adminDir);
  }
  return app;
}

beforeAll(() => {
  outsideDir = mkdtempSync(join(tmpdir(), 'c5a2-outside-'));
  outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(outsideFile, `${OUTSIDE_MARKER}\n`);
});

afterAll(() => {
  rmSync(outsideDir, { recursive: true, force: true });
});

describe('C5-A2 /admin 同源静态托管（实际 Express 运行时）', () => {
  const app = createApp(REPO_ADMIN_DIR);

  it('GET /admin 返回公开的静态首页，并带 CSP / no-store', async () => {
    const response = await request(app).get('/admin');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.headers['content-security-policy']).toContain("script-src 'self'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.text).toContain('只读管理台');
    // 页面里没有任何管理员标记 / Token / Key 写死。
    expect(response.text).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{16,}/);
    expect(response.text).not.toMatch(/sk-[A-Za-z0-9]{16,}/);
    expect(response.text).not.toMatch(/role\s*=\s*["']?admin/i);
  });

  it('GET /admin/ 与静态资源同源可取', async () => {
    const slash = await request(app).get('/admin/');
    expect(slash.status).toBe(200);
    expect(slash.headers['content-type']).toContain('text/html');

    const script = await request(app).get('/admin/app.js');
    expect(script.status).toBe(200);
    expect(script.headers['content-type']).toContain('javascript');
    expect(script.headers['x-content-type-options']).toBe('nosniff');

    const css = await request(app).get('/admin/styles.css');
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toContain('css');
  });

  it('未命中的 /admin 子路径明确 404，不回落成 HTML', async () => {
    const response = await request(app).get('/admin/does-not-exist');
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('ADMIN_ASSET_NOT_FOUND');
    expect(response.text).not.toContain('只读管理台');
  });

  it('不覆盖 /api/v1、ZIP 下载路由与健康检查', async () => {
    const admin = await request(app).get('/api/v1/admin/overview');
    expect(admin.status).toBe(401);
    expect(admin.body.code).toBe('AUTH_REQUIRED');
    expect(admin.headers['content-type']).toContain('application/json');

    const zip = await request(app).get('/api/v1/cloud-export/jobs/job-1/artifact');
    expect(zip.status).toBe(200);
    expect(zip.headers['content-type']).toContain('application/zip');
    expect(zip.text).toBe('zip-job-1');

    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');

    const unknownApi = await request(app).get('/api/v1/whatever');
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.body.code).toBe('NOT_FOUND');
  });

  it('点文件与路径穿越都读不到目录外内容', async () => {
    const dot = await request(app).get('/admin/.env');
    expect(dot.status).toBe(404);
    expect(dot.text).not.toContain(OUTSIDE_MARKER);

    const traversal = await request(app).get('/admin/..%2f..%2fserver%2f.env');
    expect(traversal.status).toBe(404);
    expect(traversal.text).not.toContain(OUTSIDE_MARKER);

    const encodedDot = await request(app).get('/admin/%2e%2e/%2e%2e/package.json');
    expect(encodedDot.status).toBe(404);
    expect(encodedDot.text).not.toContain(OUTSIDE_MARKER);
  });

  it('非 GET/HEAD 的 /admin 请求不返回管理页', async () => {
    const response = await request(app).post('/admin').send({});
    expect(response.status).toBe(404);
    expect(response.text).not.toContain('只读管理台');
  });

  it('目录缺 index.html 时显式报错，不静默挂载', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'c5a2-empty-'));
    try {
      expect(() => createApp(emptyDir)).toThrowError(/CLOUD_ADMIN_DIST_MISSING/);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
