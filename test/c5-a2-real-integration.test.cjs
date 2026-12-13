'use strict';

/**
 * C5-A2 真实本地集成（要求 C）。
 *
 * 真实部分：真实 NestJS（server/dist/main.js）、真实 MySQL、真实 /api/v1/model-proxy/chat 路由、
 * 真实 desktop model:chat（settings:model:chat）→ 真实云代理 transport。
 * 伪上游：受控的本地 HTTP 服务，**不是真实模型**，所有断言都按「伪上游」标注。
 * 本机执行：本地文件工具、候选应用、diff、node --check 校验全部在桌面端（本测试进程）执行。
 *
 * 启动方式（需要真实 MySQL 与已构建的 server/dist）：
 *   C5A2_DATABASE_URL="mysql://root:pw@127.0.0.1:3307/smart_store" node --test test/c5-a2-real-integration.test.cjs
 *
 * 缺少前置条件时本测试显式 skip，并打印 REAL_INTEGRATION_NOT_RUN，不伪造通过。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(ROOT, 'server');
const DIST_MAIN = path.join(SERVER_DIR, 'dist', 'main.js');
const DATABASE_URL = process.env.C5A2_DATABASE_URL || process.env.DATABASE_URL || '';

/** 伪上游用的服务端 Key：不是真实模型 Key，也绝不从 safeStorage 读取。 */
const FAKE_UPSTREAM_KEY = 'pseudo-upstream-key-not-a-real-credential';
const LOCAL_KEY_SENTINEL = 'local-safestorage-key-must-never-be-sent';

const SKIP_REASON = !DATABASE_URL
  ? 'REAL_INTEGRATION_NOT_RUN：缺少 C5A2_DATABASE_URL / DATABASE_URL（需要真实 MySQL）'
  : !fs.existsSync(DIST_MAIN)
    ? 'REAL_INTEGRATION_NOT_RUN：缺少 server/dist/main.js（先执行 server npm run build）'
    : false;

function ulidLike() {
  return randomUUID().replace(/-/g, '').slice(0, 26).toUpperCase();
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function simpleDiff(before, after) {
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const out = [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let index = 0; index < max; index += 1) {
    const from = beforeLines[index];
    const to = afterLines[index];
    if (from === to) continue;
    if (from !== undefined) out.push(`- ${from}`);
    if (to !== undefined) out.push(`+ ${to}`);
  }
  return out.join('\n');
}

async function waitForHealth(origin, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/api/v1/health`);
      if (response.status === 200) return true;
      lastError = new Error(`health status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`服务未在 ${timeoutMs}ms 内就绪：${lastError ? lastError.message : 'unknown'}`);
}

test('C5-A2 真实本地集成：真实 NestJS + 真实 MySQL + 真实 model-proxy + 伪上游', { skip: SKIP_REASON }, async () => {
  const requireFromServer = createRequire(path.join(SERVER_DIR, 'package.json'));
  const { PrismaClient } = requireFromServer('@prisma/client');
  const prisma = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } });

  // ---------------------------------------------------------------- 伪上游
  const upstreamRequests = [];
  const upstream = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch (error) {
        body = null;
      }
      upstreamRequests.push({ url: request.url, headers: request.headers, body, raw });
      const index = upstreamRequests.length;
      const payload = index === 1
        ? {
          id: 'fake-upstream-1',
          model: body && body.model ? body.model : 'deepseek-chat',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_real_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"src/app.js"}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        }
        : {
          id: 'fake-upstream-2',
          model: body && body.model ? body.model : 'deepseek-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'PSEUDO_UPSTREAM_DONE' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 },
        };
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

  // ---------------------------------------------------------------- 真实服务
  const port = 20000 + Math.floor(Math.random() * 20000);
  const origin = `http://127.0.0.1:${port}`;
  const serverLogs = [];
  const server = spawn(process.execPath, [DIST_MAIN], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(port),
      SERVER_HOST: '127.0.0.1',
      DATABASE_URL,
      CACHE_DRIVER: 'memory',
      // 伪上游：受控本地服务，不是真实模型。
      DEEPSEEK_API_BASE_URL: upstreamOrigin,
      DEEPSEEK_API_KEY: FAKE_UPSTREAM_KEY,
      DEEPSEEK_MODEL: 'deepseek-chat',
      DEEPSEEK_VISION_MODEL: 'deepseek-flash',
      DEEPSEEK_TIMEOUT_MS: '15000',
      CLOUD_ADMIN_DIST_DIR: path.join(ROOT, 'cloud-admin'),
      CLOUD_DEMO_DIST_DIR: '',
      AGENT_REQUIRE_AUTH: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => serverLogs.push(String(chunk)));
  server.stderr.on('data', (chunk) => serverLogs.push(String(chunk)));

  const userId = ulidLike();
  const adminUserId = ulidLike();
  const sessionId = ulidLike();
  const adminSessionId = ulidLike();
  const token = `c5a2-session-${randomUUID()}`;
  const adminToken = `c5a2-admin-session-${randomUUID()}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

  try {
    await waitForHealth(origin);

    // ------------------------------------------------------------ 真实会话（项目自己的 Bearer Session）
    await prisma.$executeRawUnsafe(
      'INSERT INTO `users` (`id`,`open_id`,`display_name`,`created_at`,`updated_at`,`is_platform_admin`) VALUES (?,?,?,?,?,0)',
      userId, `c5a2-open-${userId}`, 'C5A2 普通用户', now, now,
    );
    await prisma.$executeRawUnsafe(
      'INSERT INTO `users` (`id`,`open_id`,`display_name`,`created_at`,`updated_at`,`is_platform_admin`) VALUES (?,?,?,?,?,1)',
      adminUserId, `c5a2-open-${adminUserId}`, 'C5A2 平台管理员', now, now,
    );
    await prisma.$executeRawUnsafe(
      'INSERT INTO `sessions` (`id`,`user_id`,`token_hash`,`expires_at`,`created_at`) VALUES (?,?,?,?,?)',
      sessionId, userId, sha256Hex(token), expiresAt, now,
    );
    await prisma.$executeRawUnsafe(
      'INSERT INTO `sessions` (`id`,`user_id`,`token_hash`,`expires_at`,`created_at`) VALUES (?,?,?,?,?)',
      adminSessionId, adminUserId, sha256Hex(adminToken), expiresAt, now,
    );

    // ------------------------------------------------------------ 桌面端：真实 model:chat + 真实云代理 transport
    const { createCloudModelTransport } = require(path.join(ROOT, 'desktop', 'model-cloud-transport.cjs'));
    const { createModelTransportSelector } = require(path.join(ROOT, 'desktop', 'model-transport.cjs'));
    const { createModelIpc } = require(path.join(ROOT, 'desktop', 'model-ipc.cjs'));

    const desktopRequests = [];
    const cloudTransport = createCloudModelTransport({
      getSession: () => ({ ok: true, origin, authorization: `Bearer ${token}` }),
      invalidateSession: () => {},
      // 本地集成只走回环 HTTP；生产路径的 HTTPS 强制由单元测试覆盖。
      allowInsecureOrigin: true,
      fetchImpl: async (url, init) => {
        desktopRequests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return fetch(url, init);
      },
    });

    let directCalls = 0;
    const selector = createModelTransportSelector({
      direct: async () => {
        directCalls += 1;
        return { model: 'local', content: '本机结果（不应出现）', toolCalls: [] };
      },
      cloud: cloudTransport,
      getMode: () => 'cloud-proxy',
    });

    const ipc = createModelIpc({
      credentials: {
        chat: async () => {
          directCalls += 1;
          return { model: 'local', content: '本机结果（不应出现）', toolCalls: [] };
        },
        test: async () => ({ ok: true }),
      },
      settings: { loadConfig: async () => ({ config: { modelTransport: 'cloud-proxy' } }) },
      transport: selector,
      cloudStatus: () => ({ environment: origin, signedIn: true }),
    });
    const modelChat = (payload) => ipc.handlers['settings:model:chat']({}, payload);

    // ------------------------------------------------------------ 本地工具与候选验证（全部在桌面端）
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c5a2-project-'));
    const sourceFile = path.join(projectDir, 'src', 'app.js');
    fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
    const original = 'const value = 1;\nmodule.exports = { value };\n';
    fs.writeFileSync(sourceFile, original, 'utf8');

    const tools = [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: '读取项目内文件',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      },
    ];

    // 第 1 轮：桌面 model:chat → 云代理 → 伪上游返回 tool_calls
    const first = await modelChat({
      // 本机参数：云代理模式下绝不能发往服务端。
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      apiKey: LOCAL_KEY_SENTINEL,
      timeoutMs: 30000,
      messages: [{ role: 'user', content: '读取 src/app.js 并把 value 改成 2' }],
      tools,
      tool_choice: 'auto',
    });
    assert.equal(first.ok, true, `第 1 轮应成功：${JSON.stringify(first)}`);
    assert.equal(first.data.transport, 'cloud-proxy');
    assert.equal(first.data.toolCalls.length, 1);
    const toolCall = first.data.toolCalls[0];
    assert.equal(toolCall.id, 'call_real_1', 'tool_call_id 必须原样带回');
    assert.equal(toolCall.name, 'read_file');
    assert.deepEqual(JSON.parse(toolCall.arguments), { path: 'src/app.js' });

    // 本地执行工具：真实读盘
    const toolArgs = JSON.parse(toolCall.arguments);
    const toolResult = fs.readFileSync(path.join(projectDir, toolArgs.path), 'utf8');
    assert.equal(toolResult, original);

    // 本地应用候选 + diff + 本地校验（node --check）
    const candidate = original.replace('const value = 1;', 'const value = 2;');
    const candidateFile = path.join(projectDir, '.candidates', 'app.js');
    fs.mkdirSync(path.dirname(candidateFile), { recursive: true });
    fs.writeFileSync(candidateFile, candidate, 'utf8');
    const diff = simpleDiff(original, candidate);
    assert.match(diff, /- const value = 1;/);
    assert.match(diff, /\+ const value = 2;/);
    fs.writeFileSync(sourceFile, candidate, 'utf8');
    const check = spawnSync(process.execPath, ['--check', sourceFile], { encoding: 'utf8' });
    assert.equal(check.status, 0, `本地校验应通过：${check.stderr}`);
    const verified = fs.readFileSync(sourceFile, 'utf8').includes('const value = 2;');
    assert.equal(verified, true);

    // 第 2 轮：assistant.tool_calls + role=tool 原样带回
    const second = await modelChat({
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      apiKey: LOCAL_KEY_SENTINEL,
      timeoutMs: 30000,
      messages: [
        { role: 'user', content: '读取 src/app.js 并把 value 改成 2' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: toolCall.arguments } },
          ],
        },
        { role: 'tool', tool_call_id: toolCall.id, name: toolCall.name, content: toolResult },
      ],
      tools,
    });
    assert.equal(second.ok, true, `第 2 轮应成功：${JSON.stringify(second)}`);
    assert.equal(second.data.transport, 'cloud-proxy');
    assert.equal(second.data.content, 'PSEUDO_UPSTREAM_DONE', '这是伪上游结果，不是真实模型输出');

    // ------------------------------------------------------------ 证据断言
    assert.equal(directCalls, 0, '云代理路径不允许调用本机 direct');
    assert.equal(desktopRequests.length, 2, '两次云代理请求，没有回退重试');
    for (const sent of desktopRequests) {
      const serialized = JSON.stringify(sent.body);
      for (const forbidden of ['baseUrl', 'apiKey', 'provider', '"model"', '"url"', '"headers"', LOCAL_KEY_SENTINEL]) {
        assert.equal(serialized.includes(forbidden), false, `桌面→服务端请求体不应包含 ${forbidden}`);
      }
      assert.equal(sent.headers.Authorization, `Bearer ${token}`);
    }

    assert.equal(upstreamRequests.length, 2, '伪上游只收到两次请求');
    const upstreamSecond = upstreamRequests[1].body;
    assert.equal(upstreamSecond.messages[1].tool_calls[0].id, 'call_real_1', 'tool_call_id 必须原样到达上游');
    assert.equal(upstreamSecond.messages[1].tool_calls[0].function.name, 'read_file');
    assert.equal(upstreamSecond.messages[2].role, 'tool');
    assert.equal(upstreamSecond.messages[2].tool_call_id, 'call_real_1');
    assert.equal(upstreamSecond.messages[2].content, original);
    assert.equal(upstreamRequests[0].headers.authorization, `Bearer ${FAKE_UPSTREAM_KEY}`, '上游 Key 由服务端控制');

    // 真实数据库台账
    const logs = await prisma.$queryRawUnsafe(
      'SELECT `operation`,`route`,`provider`,`status`,`total_tokens`,`error_code` FROM `model_call_logs`' +
        ' WHERE `user_id` = ? ORDER BY `created_at` ASC',
      userId,
    );
    assert.equal(logs.length, 2, '两次调用都应进入真实台账');
    for (const row of logs) {
      assert.equal(row.operation, 'model-proxy-chat');
      assert.equal(row.route, '/api/v1/model-proxy/chat');
      assert.equal(row.status, 'success');
    }

    // ------------------------------------------------------------ /admin 与管理 API（真实服务）
    const page = await fetch(`${origin}/admin`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.match(page.headers.get('content-security-policy') || '', /script-src 'self'/);
    const pageText = await page.text();
    assert.match(pageText, /只读管理台/);

    const anonymous = await fetch(`${origin}/api/v1/admin/overview`);
    assert.equal(anonymous.status, 401);

    const normal = await fetch(`${origin}/api/v1/admin/overview`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(normal.status, 403);

    const admin = await fetch(`${origin}/api/v1/admin/overview`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(admin.status, 200);
    const adminBody = await admin.json();
    assert.equal(typeof adminBody.users, 'number');
    assert.equal(typeof adminBody.modelCalls.total, 'number');

    const unknownAdminAsset = await fetch(`${origin}/admin/nope`);
    assert.equal(unknownAdminAsset.status, 404);

    console.log('[c5-a2][real] 真实 NestJS + 真实 MySQL + 真实 model-proxy + 伪上游：通过');
    console.log('[c5-a2][real] 伪上游请求数：' + upstreamRequests.length + '；桌面 direct 调用数：' + directCalls);
    console.log('[c5-a2][real] 本地工具：read_file 已执行；候选已应用并通过 node --check；diff 行数：' + diff.split('\n').length);
    console.log('[c5-a2][real] 真实模型：REAL_MODEL_NOT_RUN（本次上游是伪上游）');
  } catch (error) {
    const tail = serverLogs.join('').split('\n').slice(-25).join('\n')
      .split(FAKE_UPSTREAM_KEY).join('<redacted>')
      .split(token).join('<session>')
      .split(adminToken).join('<session>');
    console.error('[c5-a2][real] 服务端日志尾部（已脱敏）：\n' + tail);
    throw error;
  } finally {
    server.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      await prisma.$executeRawUnsafe('DELETE FROM `model_call_logs` WHERE `user_id` IN (?,?)', userId, adminUserId);
      await prisma.$executeRawUnsafe('DELETE FROM `sessions` WHERE `id` IN (?,?)', sessionId, adminSessionId);
      await prisma.$executeRawUnsafe('DELETE FROM `users` WHERE `id` IN (?,?)', userId, adminUserId);
    } catch (error) {
      /* 清理失败不影响结论 */
    }
    await prisma.$disconnect();
    await new Promise((resolve) => upstream.close(resolve));
  }
});
