import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import request from 'supertest';

import { installDemoStatic } from '../src/main';

const HOME_MARKER = 'c2p-demo-home-marker';
const API_MARKER = 'c2p-api-marker';
const OUTSIDE_MARKER = 'c2p-outside-secret-marker';

let demoRoot: string;
let outsideFile: string;

function createApp(withHealthRoutes = true): express.Express {
  const app = express();
  // 模拟 Nest 已注册的 API 路由；静态托管只能挂在这些路由之后。
  if (withHealthRoutes) {
    app.get('/health', (_request, response) => response.json({ scope: 'root-health', marker: API_MARKER }));
    app.get('/readyz', (_request, response) => response.json({ scope: 'root-readyz', marker: API_MARKER }));
  }
  app.get('/api/v1/health', (_request, response) => response.json({ scope: 'api-health', marker: API_MARKER }));
  app.get('/api/v1/readyz', (_request, response) => response.json({ scope: 'api-readyz', marker: API_MARKER }));
  app.get('/api/v1/cloud-export/meta', (_request, response) =>
    response.json({ scope: 'cloud-export-meta', marker: API_MARKER }),
  );
  app.use('/api/v1', (_request, response) => response.status(404).json({ code: 'NOT_FOUND', marker: API_MARKER }));

  installDemoStatic(
    { getHttpAdapter: () => ({ getInstance: () => app }) } as unknown as INestApplication,
    demoRoot,
  );
  return app;
}

beforeAll(() => {
  demoRoot = mkdtempSync(join(tmpdir(), 'c2p-demo-static-'));
  mkdirSync(join(demoRoot, 'server'));
  writeFileSync(
    join(demoRoot, 'index.html'),
    `<!doctype html><html><body><div id="app">${HOME_MARKER}</div><script src="/app.js"></script></body></html>`,
  );
  writeFileSync(join(demoRoot, 'app.js'), 'window.__C2P_DEMO__ = true;\n');
  writeFileSync(join(demoRoot, 'styles.css'), 'body { color: #123456; }\n');
  writeFileSync(join(demoRoot, '.env'), 'DOTFILE_SECRET_SHOULD_NOT_LEAK\n');
  writeFileSync(join(demoRoot, 'server', '.env'), 'SERVER_DOTFILE_SECRET_SHOULD_NOT_LEAK\n');
  outsideFile = join(dirname(demoRoot), `c2p-outside-${process.pid}.txt`);
  writeFileSync(outsideFile, OUTSIDE_MARKER + '\n');
});

afterAll(() => {
  rmSync(demoRoot, { recursive: true, force: true });
  rmSync(outsideFile, { force: true });
});

describe('C2-P Demo 静态托管（实际 Express 运行时）', () => {
  it('GET / 和 /index.html 返回正确首页', async () => {
    for (const path of ['/', '/index.html']) {
      const response = await request(createApp()).get(path).expect(200);
      expect(response.headers['content-type']).toMatch(/text\/html/);
      expect(response.text).toContain(HOME_MARKER);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    }
  });

  it('合理 SPA 深链回落到首页，静态 JS/CSS 正常加载', async () => {
    const deepLink = await request(createApp()).get('/merchant/orders/42?tab=active').expect(200);
    expect(deepLink.text).toContain(HOME_MARKER);

    const js = await request(createApp()).get('/app.js').expect(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect(js.text).toContain('__C2P_DEMO__');

    const css = await request(createApp()).get('/styles.css').expect(200);
    expect(css.headers['content-type']).toMatch(/text\/css/);
    expect(css.text).toContain('#123456');
  });

  it('API 路径仍返回 API 404，不回落成 HTML', async () => {
    const response = await request(createApp())
      .get('/api/v1/not-a-real-route')
      .set('Accept', 'text/html')
      .expect(404);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.body).toMatchObject({ code: 'NOT_FOUND', marker: API_MARKER });
    expect(response.text).not.toContain(HOME_MARKER);
  });

  it('健康检查与云导出接口行为不受静态托管影响', async () => {
    for (const path of ['/health', '/readyz', '/api/v1/health', '/api/v1/readyz']) {
      const response = await request(createApp()).get(path).expect(200);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(response.body).toMatchObject({ marker: API_MARKER });
    }
    const meta = await request(createApp()).get('/api/v1/cloud-export/meta').expect(200);
    expect(meta.headers['content-type']).toMatch(/application\/json/);
    expect(meta.body).toMatchObject({ scope: 'cloud-export-meta', marker: API_MARKER });
  });

  it('未注册的 /health、/readyz 仍交给服务端 404，不被 SPA 接管', async () => {
    for (const path of ['/health', '/readyz']) {
      const response = await request(createApp(false)).get(path).set('Accept', 'text/html').expect(404);
      expect(response.text).not.toContain(HOME_MARKER);
    }
  });

  it('敏感点文件不可访问，也不落入 SPA 首页', async () => {
    for (const path of ['/.env', '/server/.env', '/%2eenv']) {
      const response = await request(createApp()).get(path);
      expect(response.status).toBe(404);
      expect(response.text).not.toContain('DOTFILE_SECRET_SHOULD_NOT_LEAK');
      expect(response.text).not.toContain('SERVER_DOTFILE_SECRET_SHOULD_NOT_LEAK');
      expect(response.text).not.toContain(HOME_MARKER);
    }
  });

  it('路径穿越不能读取 Demo 根目录外的文件', async () => {
    const outsideName = outsideFile.split(/[\\/]/).pop() as string;
    const encodedName = encodeURIComponent(outsideName);
    for (const path of [`/..%2F${encodedName}`, `/%2e%2e%2f${encodedName}`]) {
      const response = await request(createApp()).get(path);
      expect(response.status).toBe(404);
      expect(response.text).not.toContain(OUTSIDE_MARKER);
    }
  });
});
