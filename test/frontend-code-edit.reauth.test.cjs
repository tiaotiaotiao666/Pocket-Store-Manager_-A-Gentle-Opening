/*
 * 401 → 重新申请本地会话 → 只重试一次（2026-12-07 真实事故的守卫）。
 *
 * 事故：服务端的桌面短期会话是进程内内存表，服务端一重启旧 token 立即失效。
 * 旧实现把凭证固定在传输层闭包里，遇到 401 只会上报 AUTH_INVALID，
 * 用户看到「编辑—验证循环未通过」却不知道是凭证问题，只能手动重启桌面。
 *
 * 这里钉住三件事：
 *   1. 第一次 401 → invalidate() 被调用 → 用新凭证重试 → 拿到提案；
 *   2. 第二次仍 401 → 不再重试，如实上报（防无限重试风暴）；
 *   3. 200 路径不触发任何 invalidate（不能为了自愈而每次都重新申请会话）。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const ipc = require('../desktop/frontend-reconstruct-ipc.cjs');
const defaultReconstruct = require('../desktop/frontend-reconstruct/index.cjs');

const CHANNEL = 'frontend:run-code-loop';
const CANDIDATE_RELATIVE = 'pages/home/index.wxml';

function tempUserData(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-loop-reauth-' + prefix + '-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });
  return dir;
}

function trustedEvent() {
  return {
    senderFrame: { url: 'http://127.0.0.1:5173/' },
    sender: { send: () => {} },
  };
}

/** 会记录调用次数的凭证：第 N 次返回第 N 个 token。 */
function rotatingCredentials() {
  const state = { calls: 0, invalidated: 0 };
  return {
    state,
    getAuthorization: async () => {
      state.calls += 1;
      return { ok: true, authorization: 'Bearer token-' + state.calls, expiresAt: null };
    },
    invalidate: () => { state.invalidated += 1; },
    describe: () => ({ hasToken: true, expiresAt: null, lastFailureCode: null }),
  };
}

function proposal() {
  return {
    contractVersion: 'frontend-code-edit.v1',
    requestId: 'fr-reauth-r1',
    baseTurn: 0,
    operations: [{ op: 'write', path: CANDIDATE_RELATIVE, content: '<view class="hero">ok</view>' }],
    summary: 'reauth',
    expectedChecks: [],
  };
}

function makeHarness(t, { credentials, responder }) {
  const userDataDir = tempUserData(t, 'h');
  const { handlers } = ipc.createFrontendReconstructIpc({
    userDataDir,
    enableCodeLoop: true,
    codeLoopDeps: {
      listFiles: () => ({ ok: true, files: [{ path: CANDIDATE_RELATIVE, bytes: 40 }] }),
      applyEdit: async () => ({
        ok: true,
        applied: true,
        rejected: [],
        files: [{ path: CANDIDATE_RELATIVE, op: 'write', action: 'written', bytes: 40 }],
        snapshot: { id: 'snap-1', snapshotDir: path.join(userDataDir, 'snap-1') },
        stats: { operations: 1, written: 1, deleted: 0, bytes: 40 },
      }),
      rollback: async () => ({ ok: true }),
      reproject: async ({ attemptDir, round }) => {
        const overlayDir = path.join(attemptDir, 'code-edit-overlays', 'overlay-' + round);
        return { ok: true, overlayDir, overlayRegistryRoot: overlayDir, assetRoots: [overlayDir], integrity: 'sha256:' + '0'.repeat(64) };
      },
      dryRun: async () => ({ ok: true, code: 'OK', summary: 'ok', checks: [{ id: 'mini-check', status: 'pass' }], issues: [] }),
      compare: async () => ({ ok: true, checks: [], issues: [] }),
    },
    // dry-run 走新注入点，避免真跑 mini:check
    codeEditDryRun: async () => ({ ok: true, code: 'OK', summary: 'ok', checks: [{ id: 'mini-check', status: 'pass' }], issues: [] }),
    codeLoopTransport: null,
    loadSettings: async () => ({ config: { apiBaseUrl: 'http://127.0.0.1:3999/api/v1' } }),
    credentials,
    fetchImpl: async (url, init) => {
      const reply = responder(url, init);
      const status = reply.status || 200;
      return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(reply.body || {}) };
    },
    reconstruct: Object.assign({}, defaultReconstruct, {
      // verify 走 IPC 层自己的 verifyFor → reconstruct.verifyRuntimeCandidate，
      // 不在 codeLoopDeps 里；这里替身掉，避免真跑微信开发者工具。
      verifyRuntimeCandidate: async () => ({
        status: 'PASS',
        code: 'OK',
        summary: 'ok',
        artifacts: { screenshots: [] },
        pages: [],
        interactions: [],
      }),
    }),
  });
  return { handler: handlers[CHANNEL], userDataDir };
}

test('401 → 重新申请本地会话 → 重试一次拿到提案', async (t) => {
  const credentials = rotatingCredentials();
  const seenAuth = [];
  let httpCalls = 0;

  const { handler } = makeHarness(t, {
    credentials,
    responder: (_url, init) => {
      httpCalls += 1;
      seenAuth.push(init.headers.Authorization);
      // 第一次用旧 token → 401；第二次（重连后）→ 200
      if (httpCalls === 1) {
        return { status: 401, body: { code: 'AUTH_INVALID', message: 'Authorization 头格式无效' } };
      }
      return { status: 200, body: { proposal: proposal(), requestId: 'fr-reauth-r1', turn: 1 } };
    },
  });

  const result = await handler(trustedEvent(), { projectId: 'p_reauth1', targetPages: ['home'] });

  // 关键断言：第一次 401 后必须换新凭证再发，且之后所有轮次都用新凭证。
  assert.equal(seenAuth[0], 'Bearer token-1', '第一次用初始凭证');
  assert.equal(seenAuth[1], 'Bearer token-2', '401 后必须换新凭证重试');
  for (let i = 2; i < seenAuth.length; i += 1) {
    assert.equal(seenAuth[i], 'Bearer token-2', `第 ${i + 1} 次仍用旧凭证 —— 新 token 必须回写 context：${seenAuth[i]}`);
  }
  assert.equal(credentials.state.invalidated, 1, '必须调用 invalidate 让凭证失效');
  assert.equal(credentials.state.calls, 2, '只应重新申请一次凭证');
  assert.equal(result.ok, false, '凭证问题不得被谎报成 PASS');
  assert.notEqual(result.code, 'CODE_LOOP_TRANSPORT_FAILED', '重连后不应再因 AUTH_INVALID 上报传输失败：' + result.summary);
});

test('连续 401 只重试一次，第二次如实上报（防无限重试风暴）', async (t) => {
  const credentials = rotatingCredentials();
  let httpCalls = 0;

  const { handler } = makeHarness(t, {
    credentials,
    responder: () => {
      httpCalls += 1;
      return { status: 401, body: { code: 'AUTH_INVALID', message: 'Authorization 头格式无效' } };
    },
  });

  const result = await handler(trustedEvent(), { projectId: 'p_reauth2', targetPages: ['home'] });

  // 每轮最多 2 次 HTTP（原始 + 重连一次），3 轮最多 6 次；关键是不得无限重试。
  assert.ok(httpCalls <= 6, '连续 401 时每轮最多重试一次，不得无限重试风暴：实际 ' + httpCalls);
  assert.equal(result.ok, false);
  assert.equal(result.status !== 'PASS', true, '不得因为重试而谎报 PASS');
  assert.equal(result.code, 'CODE_LOOP_TRANSPORT_FAILED', '第二次仍 401 必须如实上报传输失败');
});

test('200 路径不触发 invalidate（不能为了自愈而每次都重新申请会话）', async (t) => {
  const credentials = rotatingCredentials();
  const seenAuth = [];

  const { handler } = makeHarness(t, {
    credentials,
    responder: (_url, init) => {
      seenAuth.push(init.headers.Authorization);
      return { status: 200, body: { proposal: proposal(), requestId: 'fr-reauth-r1', turn: 1 } };
    },
  });

  const result = await handler(trustedEvent(), { projectId: 'p_reauth3', targetPages: ['home'] });

  assert.equal(credentials.state.invalidated, 0, '正常路径不得 invalidate');
  assert.equal(credentials.state.calls, 1, '正常路径只取一次凭证');
  for (const auth of seenAuth) {
    assert.equal(auth, 'Bearer token-1', '正常路径全程用同一凭证');
  }
  assert.equal(result.ok, false, '未跑微信验证不得 PASS');
});
