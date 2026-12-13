/*
 * T3b：`frontend:run-code-loop` 通道的端到端接线测试。
 *
 * 这里只测「通道」这一层：主进程是否真的开启、启用/未启用两种构造下的通道集合、
 * 请求防护（id / 会话 / 未知键）、真实 HTTP 传输、以及回灌 issues 的契约码归一。
 * 循环本身的策略（轮次、回滚、证据）由 test/frontend-code-edit.loop.test.cjs 负责，
 * 本文件一律用替身注入，不碰真实模型、微信开发者工具或网络。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const ipc = require('../desktop/frontend-reconstruct-ipc.cjs');
const workspace = require('../desktop/frontend-reconstruct/workspace.cjs');
const contract = require('../desktop/frontend-reconstruct/code-edit-contract.generated.cjs');
const defaultReconstruct = require('../desktop/frontend-reconstruct/index.cjs');

const CHANNEL = 'frontend:run-code-loop';
const ERROR_CODE_PATTERN = contract.ERROR_CODE_PATTERN;
const SOURCE_MARKER = 'SECRET_SOURCE_<view class="hero">{{title}}</view>';
const CANDIDATE_RELATIVE = 'pages/home/index.wxml';

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

function tempUserData(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-loop-channel-' + (prefix || 'x') + '-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* 清理失败不影响断言 */
    }
  });
  return dir;
}

function trustedEvent() {
  const sent = [];
  return {
    senderFrame: { url: 'http://127.0.0.1:5173/' },
    sender: { send: (channel, payload) => sent.push({ channel, payload }) },
    sent,
  };
}

function attemptMetaOf(projectId, runId, attempt, candidateId) {
  return {
    schemaVersion: 'frontend-attempt.v1',
    projectId,
    runId,
    attempt,
    createdAt: '2026-12-07T00:00:00.000Z',
    status: 'committed',
    candidate: {
      id: candidateId,
      version: '1.0.0',
      integrity: 'sha256:' + 'a'.repeat(64),
      draftDigest: 'sha256:' + 'b'.repeat(64),
      pages: ['home'],
      requiresSlots: [],
    },
    overlay: { path: 'overlay', registryDigest: 'sha256:' + 'c'.repeat(64), candidatePath: 'frontend-packs/' + candidateId },
    files: ['manifest.json', CANDIDATE_RELATIVE],
    degradations: [],
  };
}

/** 造一个「本应用已创建」的 attempt：workspace + run.json 登记 + attempt.json。 */
function seedOwnedAttempt(t, options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir || tempUserData(t, 'seed');
  const projectId = opts.projectId || 'p_seed1234';
  const runId = opts.runId || 'frun-seed-1';
  const candidateId = opts.candidateId || 'cand-seed';
  const created = workspace.createWorkspace({ userDataDir, projectId, runId });
  assert.equal(created.ok, true, JSON.stringify(created));
  const begun = workspace.beginAttempt(created);
  assert.equal(begun.ok, true, JSON.stringify(begun));
  const attemptDir = begun.attemptDir;
  fs.mkdirSync(path.dirname(path.join(attemptDir, 'candidate', CANDIDATE_RELATIVE)), { recursive: true });
  fs.writeFileSync(path.join(attemptDir, 'candidate', CANDIDATE_RELATIVE), '<view class="hero">旧正文</view>');
  fs.writeFileSync(path.join(attemptDir, 'attempt.json'), JSON.stringify(
    attemptMetaOf(projectId, runId, begun.attempt, candidateId),
    null,
    2,
  ));
  const recorded = workspace.recordAttempt(created, {
    attempt: begun.attempt,
    candidateId,
    status: 'committed',
    createdAt: '2026-12-07T00:00:00.000Z',
  });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  return { userDataDir, projectId, runId, attempt: begun.attempt, attemptDir, candidateId, workspace: created };
}

function stubCredentials() {
  return {
    getAuthorization: async () => ({ ok: true, authorization: 'Bearer ds_stub', expiresAt: null }),
    invalidate: () => {},
    describe: () => ({ hasToken: true, expiresAt: null, lastFailureCode: null }),
  };
}

function countingFetch(responder) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const reply = responder(url, init);
    const status = reply.status || 200;
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(reply.body || {}) };
  };
  impl.calls = calls;
  return impl;
}

/** code-loop 侧依赖替身（落盘/投影/回滚/文件清单），由通道的 codeLoopDeps 注入。 */
function loopDeps(calls) {
  const log = calls || { apply: [], rollback: [] };
  return {
    log,
    deps: {
      listFiles: () => ({
        ok: true,
        files: [{ path: CANDIDATE_RELATIVE, bytes: 64, summary: '首页模板' }],
      }),
      applyEdit: async ({ proposal, attemptDir, round }) => {
        log.apply.push({ round, operations: proposal.operations.length });
        const target = path.join(attemptDir, 'candidate', CANDIDATE_RELATIVE);
        fs.writeFileSync(target, SOURCE_MARKER);
        // 形态对齐 code-edit.applyProposal：applied 是布尔 true，计数在 stats 里。
        return {
          ok: true,
          applied: true,
          rejected: [],
          files: [{ path: CANDIDATE_RELATIVE, op: 'write', action: 'written', bytes: SOURCE_MARKER.length }],
          snapshot: { id: 'snap-' + round, snapshotDir: path.join(attemptDir, '.code-edit-snapshots', 'snap-' + round) },
          stats: { operations: proposal.operations.length, written: 1, deleted: 0, bytes: SOURCE_MARKER.length },
        };
      },
      reproject: async ({ attemptDir, round }) => {
        const overlayDir = path.join(attemptDir, 'code-edit-overlays', 'overlay-' + round);
        return {
          ok: true,
          overlayDir,
          overlayRegistryRoot: overlayDir,
          assetRoots: [overlayDir],
          integrity: 'sha256:' + '0'.repeat(64),
        };
      },
      rollback: async ({ attemptDir, snapshot }) => {
        log.rollback.push({ snapshotId: snapshot && snapshot.id });
        const target = path.join(attemptDir, 'candidate', CANDIDATE_RELATIVE);
        if (fs.existsSync(target)) fs.unlinkSync(target);
        return { ok: true, restored: 1, removed: 0 };
      },
    },
  };
}

function proposalOf(content) {
  return {
    operations: [{ op: 'write', path: CANDIDATE_RELATIVE, content }],
    expectedChecks: [],
  };
}

/* ------------------------------------------------------------------ *
 * 1. main.cjs 真的开了这个通道
 * ------------------------------------------------------------------ */

test('main.cjs：registerFrontendReconstructIpc 显式开启 code-loop（只增不改）', async (t) => {
  const mainText = fs.readFileSync(path.join(REPO, 'desktop', 'main.cjs'), 'utf8');
  const start = mainText.indexOf('registerFrontendReconstructIpc(ipcMain, {');
  assert.ok(start > -1, 'main.cjs 必须调用 registerFrontendReconstructIpc');
  const block = mainText.slice(start, mainText.indexOf('\n});', start) + 4);

  assert.match(block, /enableCodeLoop:\s*true/, '必须显式开启 code-loop 运行时');
  assert.match(block, /userDataDir,/, '既有 userDataDir 参数不得被改动');
  assert.match(block, /loadSettings:\s*\(\)\s*=>\s*settingsStore\.loadConfig\(\)/, '既有 loadSettings 参数不得被改动');

  // 用 main.cjs 里那个真实开关复现构造：开启 → 通道出现（这就是端到端唯一开关）。
  const enabledInMain = /enableCodeLoop:\s*true/.test(block);
  const userDataDir = tempUserData(t, 'main');
  const created = ipc.createFrontendReconstructIpc({ userDataDir, enableCodeLoop: enabledInMain });
  assert.deepStrictEqual(
    Object.keys(created.handlers).includes(CHANNEL),
    true,
    'main.cjs 开启后 createFrontendReconstructIpc 必须真实产出该通道',
  );
});

/* ------------------------------------------------------------------ *
 * 2. 启用态才注册；未启用态 0 新增（不回归冻结断言）；preload 暴露方法
 * ------------------------------------------------------------------ */

test('启用态 handlers 含 frontend:run-code-loop（共 9 个），未启用态仍是 8 个且 0 新增', () => {
  const userDataDir = path.join(os.tmpdir(), 'code-loop-channel-static');
  const off = ipc.createFrontendReconstructIpc({ userDataDir });
  const offChannels = Object.keys(off.handlers);
  assert.equal(offChannels.length, 8, '未启用态必须保持既有 8 个语义通道');
  assert.equal(offChannels.includes(CHANNEL), false);
  assert.deepStrictEqual(Object.keys(off.codeLoopHandlers), [], '未启用时不得凭空多出通道');

  const on = ipc.createFrontendReconstructIpc({ userDataDir, enableCodeLoop: true });
  const onChannels = Object.keys(on.handlers);
  assert.equal(onChannels.length, 9);
  assert.ok(onChannels.includes(CHANNEL), '启用态必须把通道放进 handlers');
  // 既有 8 个通道的顺序/名字不变，新通道只追加在末尾
  assert.deepStrictEqual(onChannels.slice(0, 8), offChannels);
  assert.equal(typeof on.handlers[CHANNEL], 'function');
});

test('registerFrontendReconstructIpc：启用态注册 9 个（含新通道）、未启用态注册 8 个', () => {
  const userDataDir = path.join(os.tmpdir(), 'code-loop-channel-register');
  const collect = (options) => {
    const registered = {};
    ipc.registerFrontendReconstructIpc({ handle: (channel, handler) => { registered[channel] = handler; } }, options);
    return registered;
  };
  const off = collect({ userDataDir });
  assert.equal(Object.keys(off).length, 8);
  assert.equal(off[CHANNEL], undefined);

  const on = collect({ userDataDir, enableCodeLoop: true });
  assert.equal(Object.keys(on).length, 9);
  assert.equal(typeof on[CHANNEL], 'function');
});

test('preload 暴露 runCodeLoop 且指向同一个通道（渲染进程只有这一条入口）', () => {
  const preloadText = fs.readFileSync(path.join(REPO, 'desktop', 'preload.cjs'), 'utf8');
  assert.match(
    preloadText,
    /runCodeLoop:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('frontend:run-code-loop',\s*payload\)/,
    'preload 必须暴露 runCodeLoop 并绑定 frontend:run-code-loop',
  );
});

/* ------------------------------------------------------------------ *
 * 3. 请求防护：id / 会话 / 未知键一律结构化拒绝，且不写盘、不占槽
 * ------------------------------------------------------------------ */

test('防护：缺 projectId/runId/attempt、会话不存在、未知键 → 结构化拒绝且零写入', async (t) => {
  const seeded = seedOwnedAttempt(t);
  const { handlers, state } = ipc.createFrontendReconstructIpc({
    userDataDir: seeded.userDataDir,
    enableCodeLoop: true,
    loadSettings: async () => ({ config: { apiBaseUrl: 'http://127.0.0.1:3999/api/v1' } }),
    credentials: stubCredentials(),
    fetchImpl: countingFetch(() => ({ status: 500, body: { code: 'SHOULD_NOT_BE_CALLED' } })),
  });
  const handler = handlers[CHANNEL];
  assert.equal(typeof handler, 'function');

  const base = { projectId: seeded.projectId, runId: seeded.runId, attempt: seeded.attempt };
  // T7 起：attempt 缺省本身不再是错误（等于「从 Base 真源起跑」）。
  // 所以这里钉的是「显式要求 attempt 模式却没给 attempt」这条仍然必须拒绝的组合。
  const cases = [
    [{ runId: seeded.runId, attempt: seeded.attempt }, ipc.CODES.WORKSPACE_INVALID, '缺 projectId'],
    [{ projectId: seeded.projectId, attempt: seeded.attempt }, ipc.CODES.WORKSPACE_INVALID, '缺 runId'],
    [{ projectId: seeded.projectId, runId: seeded.runId, mode: 'attempt' }, ipc.CODES.ATTEMPT_INVALID, 'mode=attempt 缺 attempt'],
    [{ ...base, attempt: 0 }, ipc.CODES.ATTEMPT_INVALID, 'attempt 越界'],
    [{ ...base, attempt: 42 }, ipc.CODES.ATTEMPT_MISSING, 'attempt 目录不存在'],
    [{ ...base, payloadPath: '/etc/passwd' }, ipc.CODES.PAYLOAD_INVALID, '白名单外键'],
    [{ ...base, dir: 'C:/Windows' }, ipc.CODES.PAYLOAD_INVALID, '不接受目录'],
  ];
  for (const [payload, expected, label] of cases) {
    const result = await handler(trustedEvent(), payload);
    assert.equal(result.ok, false, label + ' 必须拒绝');
    assert.equal(result.code, expected, label);
    assert.equal(typeof result.message, 'string');
  }

  // 手工造一个没有 run.json 登记的 attempt 目录 → 不是本应用创建的会话
  const strangerDir = path.join(seeded.workspace.attemptsDir, 'attempt-9');
  fs.mkdirSync(strangerDir, { recursive: true });
  fs.writeFileSync(path.join(strangerDir, 'attempt.json'), JSON.stringify(
    attemptMetaOf(seeded.projectId, seeded.runId, 9, 'cand-stranger'),
    null,
    2,
  ));
  const notOwned = await handler(trustedEvent(), { ...base, attempt: 9 });
  assert.equal(notOwned.ok, false);
  assert.equal(notOwned.code, ipc.CODES.WORKSPACE_NOT_OWNED);

  // 零写入：候选正文没被动过，且没有任何活动会话残留
  assert.equal(
    fs.readFileSync(path.join(seeded.attemptDir, 'candidate', CANDIDATE_RELATIVE), 'utf8'),
    '<view class="hero">旧正文</view>',
  );
  assert.equal(fs.existsSync(path.join(seeded.attemptDir, 'code-loop')), false, '被拒的请求不得建证据目录');
  assert.equal(state.getActive().runs.length, 0, '不得留下活动会话');
});

/* ------------------------------------------------------------------ *
 * 4. mock 模式：如实不可用，绝不伪造 PASS
 * ------------------------------------------------------------------ */

test('mock 模式：返回 FRONTEND_CODE_LOOP_UNAVAILABLE，不跑验证、不产生 PASS', async (t) => {
  const seeded = seedOwnedAttempt(t);
  let verifyCalls = 0;
  const { handlers, state } = ipc.createFrontendReconstructIpc({
    userDataDir: seeded.userDataDir,
    enableCodeLoop: true,
    loadSettings: async () => ({ config: { agentTransport: 'mock', apiBaseUrl: 'http://127.0.0.1:3999/api/v1' } }),
    credentials: stubCredentials(),
    fetchImpl: countingFetch(() => ({ status: 500, body: {} })),
    reconstruct: Object.assign({}, defaultReconstruct, {
      workspace,
      dryRunCandidate: async () => ({ ok: true, checks: [], issues: [] }),
      verifyRuntimeCandidate: async () => {
        verifyCalls += 1;
        return { status: 'PASS', code: 'OK', summary: '伪造的 PASS 不应被采信', artifacts: { screenshots: [] } };
      },
    }),
  });

  const result = await handlers[CHANNEL](trustedEvent(), {
    projectId: seeded.projectId,
    runId: seeded.runId,
    attempt: seeded.attempt,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, ipc.CODES.CODE_LOOP_UNAVAILABLE);
  assert.equal(result.status, undefined, '不可用时不得给出任何终态 status');
  assert.equal(verifyCalls, 0, '模拟模式下不得进入真实验证');
  assert.equal(state.getActive().runs.length, 0, '失败必须释放会话槽');
});

/* ------------------------------------------------------------------ *
 * 5. 返回体回传 runId：base 模式拿到 frun-base-*，可用 runId+attempt 重跑同一 attempt
 * ------------------------------------------------------------------ */

test('返回体回传 runId：base 模式给出 frun-base-*，用 runId+attempt 再调一次命中同一 attempt（重跑路径）', async (t) => {
  const userDataDir = tempUserData(t, 'runid');
  // base 骨架构件里页面在 pages/<id>/（没有 src/ 前缀），这里给一份对得上的落盘替身。
  const BASE_PAGE = 'pages/home/index.wxml';
  const { handlers, state } = ipc.createFrontendReconstructIpc({
    userDataDir,
    enableCodeLoop: true,
    codeLoopTransport: async () => ({ ok: false, code: 'CODE_TURN_MODEL_UNAVAILABLE', message: '模型不可用' }),
    loadSettings: async () => ({ config: { apiBaseUrl: 'http://127.0.0.1:3999/api/v1' } }),
    credentials: stubCredentials(),
    fetchImpl: countingFetch(() => ({ status: 500, body: {} })),
    codeLoopDeps: {
      listFiles: () => ({ ok: true, files: [{ path: BASE_PAGE, bytes: 48 }] }),
      applyEdit: async ({ attemptDir, round }) => {
        fs.writeFileSync(path.join(attemptDir, 'candidate', BASE_PAGE), '<view class="hero"/>');
        return {
          ok: true,
          applied: true,
          rejected: [],
          files: [{ path: BASE_PAGE, op: 'write', action: 'written', bytes: 20 }],
          snapshot: { id: 'snap-' + round, snapshotDir: path.join(attemptDir, '.code-edit-snapshots', 'snap-' + round) },
          stats: { operations: 1, written: 1, deleted: 0, bytes: 20 },
        };
      },
      reproject: async ({ attemptDir, round }) => {
        const overlayDir = path.join(attemptDir, 'code-edit-overlays', 'overlay-' + round);
        return { ok: true, overlayDir, overlayRegistryRoot: overlayDir, assetRoots: [overlayDir], integrity: 'sha256:' + '0'.repeat(64) };
      },
      rollback: async () => ({ ok: true, restored: 0, removed: 0 }),
    },
  });
  const handler = handlers[CHANNEL];

  const first = await handler(trustedEvent(), { projectId: 'p_base1234', targetPages: ['home'] });
  assert.equal(first.mode, 'base');
  assert.equal(first.attempt, 1, 'Base 起跑由主进程分配 attempt-1');
  assert.equal(typeof first.runId, 'string', '返回体必须回传 runId');
  assert.notEqual(first.runId, '');
  assert.match(first.runId, /^frun-/, 'runId 形如 frun-*');
  assert.match(first.runId, workspace.RUN_ID_PATTERN);
  assert.equal(first.ok, false, '模型不可用不得给 ok:true');
  assert.equal(first.status, 'BLOCKED');

  // 返回键集合固定：只比 t20 多 candidateGenerated/staticOk/runId，没有夹带别的字段
  assert.deepEqual(Object.keys(first).sort(), [
    'attempt', 'candidateGenerated', 'code', 'evidenceRelative', 'issues', 'message', 'mode', 'ok',
    'rollback', 'rounds', 'runId', 'runtimeStatus', 'staticOk', 'status', 'summary', 'turns',
  ]);
  assert.doesNotMatch(JSON.stringify(first), /[A-Za-z]:[\\/]/, '返回体不得带绝对路径');
  assert.match(first.evidenceRelative, /^projects\/p_base1234\/frontend-runs\/frun-[^/]+\/attempts\/attempt-1\//);

  // 返回的 runId 就是磁盘上的 run 目录名，attempt 目录就在它下面
  const runsDir = path.join(userDataDir, 'projects', 'p_base1234', 'frontend-runs');
  assert.deepEqual(fs.readdirSync(runsDir), [first.runId], 'run 目录名必须等于返回的 runId');
  const attemptsDir = path.join(runsDir, first.runId, 'attempts');
  assert.deepEqual(fs.readdirSync(attemptsDir), ['attempt-1']);

  // 重跑路径：把 runId + attempt 原样传回 → 命中同一 attempt，不新建 attempt、不新建 run
  const second = await handler(trustedEvent(), {
    projectId: 'p_base1234',
    runId: first.runId,
    attempt: first.attempt,
    mode: 'attempt',
    targetPages: ['home'],
  });
  assert.equal(second.ok, false);
  assert.equal(second.mode, 'attempt');
  assert.equal(second.runId, first.runId, 'attempt 模式必须原样回传传入的 runId');
  assert.equal(second.attempt, first.attempt, '重跑命中同一 attempt');
  assert.ok(
    second.evidenceRelative.startsWith('projects/p_base1234/frontend-runs/' + first.runId + '/attempts/attempt-1/'),
    '证据路径必须落在同一 attempt 下：' + second.evidenceRelative,
  );
  assert.deepEqual(fs.readdirSync(runsDir), [first.runId], '重跑不得新建 run 目录');
  assert.deepEqual(fs.readdirSync(attemptsDir), ['attempt-1'], '重跑不得新建 attempt');
  assert.equal(state.getActive().runs.length, 0, '两次调用后都必须释放会话槽');

  // runId 不是渲染进程能随便塞的：非法形态在入口就被拒
  for (const badRunId of ['../escape', 'not-a-run-id', 'frun-', 'frun-bad/../..']) {
    const rejected = await handler(trustedEvent(), { projectId: 'p_base1234', runId: badRunId });
    assert.equal(rejected.ok, false, 'runId=' + badRunId + ' 必须被拒');
    assert.equal(rejected.code, ipc.CODES.WORKSPACE_INVALID, 'runId=' + badRunId + ' 应被判为工作区非法');
    assert.equal(rejected.runId, undefined, '被拒时不得回传 runId');
  }
  assert.deepEqual(fs.readdirSync(runsDir), [first.runId], '被拒的 runId 不得造出目录');
});

/* ------------------------------------------------------------------ *
 * 6. 默认传输 = 真实 HTTP POST /agent/frontend-reconstruct/code-turn
 * ------------------------------------------------------------------ */

test('默认传输：真实 HTTP 打 /agent/frontend-reconstruct/code-turn，带既有鉴权；502 模型不可用 → BLOCKED', async (t) => {
  const seeded = seedOwnedAttempt(t);
  const fetchImpl = countingFetch(() => ({
    status: 502,
    body: { code: 'CODE_TURN_MODEL_UNAVAILABLE', message: '模型服务不可用' },
  }));
  const { handlers } = ipc.createFrontendReconstructIpc({
    userDataDir: seeded.userDataDir,
    enableCodeLoop: true,
    loadSettings: async () => ({ config: { apiBaseUrl: 'http://127.0.0.1:3999/api/v1' } }),
    credentials: stubCredentials(),
    fetchImpl,
    reconstruct: Object.assign({}, defaultReconstruct, {
      workspace,
      dryRunCandidate: async () => ({ ok: true, checks: [], issues: [] }),
      verifyRuntimeCandidate: async () => ({ status: 'PASS', code: 'OK', summary: '跳过', artifacts: { screenshots: [] } }),
    }),
  });

  const result = await handlers[CHANNEL](trustedEvent(), {
    projectId: seeded.projectId,
    runId: seeded.runId,
    attempt: seeded.attempt,
    targetPages: ['home'],
  });

  assert.equal(fetchImpl.calls.length, 1, '模型不可用不该重试同一提案');
  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'http://127.0.0.1:3999/api/v1/agent/frontend-reconstruct/code-turn');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer ds_stub');
  assert.equal(call.init.headers['X-Agent-Contract'], contract.CONTRACT_VERSION);
  const body = JSON.parse(call.init.body);
  assert.equal(body.contractVersion, contract.CONTRACT_VERSION);
  assert.match(body.requestId, contract.REQUEST_ID_PATTERN);
  assert.equal(body.turn, 1);
  assert.deepStrictEqual(body.targetPages, ['home']);
  assert.equal(body.images, undefined, '没给参考图就不该出现 images 字段');

  assert.equal(result.ok, false);
  assert.equal(result.status, 'BLOCKED', '模型不可用必须如实 BLOCKED');
  assert.notEqual(result.status, 'PASS');
  assert.equal(result.rounds, 1);
  assert.match(JSON.stringify(result), /^.*$/);
  assert.doesNotMatch(JSON.stringify(result), /[A-Za-z]:[\\/]/, '返回体不得带绝对路径');
});

/* ------------------------------------------------------------------ *
 * 6. 回灌 issues 的 code 必须满足契约 errorCode 正则（小写码不得导致 400）
 * ------------------------------------------------------------------ */

test('回灌归一：dry-run/verify 的小写码被映射成 CODE_LOOP_*，回灌 issues 全部符合契约正则', async (t) => {
  const seeded = seedOwnedAttempt(t);
  const requests = [];
  const transport = async (request) => {
    requests.push(request);
    return { ok: true, proposal: proposalOf(SOURCE_MARKER) };
  };
  const loop = loopDeps();
  const fetchImpl = countingFetch(() => ({ status: 500, body: {} }));
  const { handlers } = ipc.createFrontendReconstructIpc({
    userDataDir: seeded.userDataDir,
    enableCodeLoop: true,
    codeLoopTransport: transport,
    codeLoopDeps: loop.deps,
    // 2026-12-07（B 方案）：code-edit 链路的 dry-run 已换成「工程自身校验」，
    // 不再走 reconstruct.dryRunCandidate（那是 DSL 链路的 Composer 编排）。
    // 这里注入 stub 以便制造「第 1 轮失败 → 第 2 轮带 issues 回灌」的场景。
    codeEditDryRun: async ({ round }) => (round === 1
      ? {
        ok: false,
        code: 'invalid',
        summary: 'wxml 编译失败',
        checks: [],
        issues: [{ code: 'invalid', path: CANDIDATE_RELATIVE, message: '标签未闭合 missing closing tag' }],
      }
      : { ok: true, code: 'OK', summary: 'dry-run 通过', checks: [{ id: 'mini-check', status: 'pass' }], issues: [] }),
    loadSettings: async () => ({ config: { apiBaseUrl: 'http://127.0.0.1:3999/api/v1' } }),
    credentials: stubCredentials(),
    fetchImpl,
    reconstruct: Object.assign({}, defaultReconstruct, {
      workspace,
      // dryRunCandidate 已不再被 code-edit 链路调用（B 方案改走 codeEditDryRun 注入），
      // 这里保留 stub 只是为了让 reconstruct 对象结构完整；真正生效的是上面的 codeEditDryRun。
      dryRunCandidate: async () => ({ ok: true, code: 'OK', summary: 'unused', checks: [], issues: [] }),
      // 第 2 轮微信工具不可用：code 也是小写
      verifyRuntimeCandidate: async () => ({
        status: 'BLOCKED',
        code: 'wechat-tool-missing',
        summary: '微信开发者工具未安装',
        artifacts: { screenshots: [] },
        pages: [],
        interactions: [],
      }),
    }),
  });

  const result = await handlers[CHANNEL](trustedEvent(), {
    projectId: seeded.projectId,
    runId: seeded.runId,
    attempt: seeded.attempt,
    targetPages: ['home'],
    previewOnly: false, // 仅覆盖历史重放分支；生产不传时始终跳过微信验收。
  });

  assert.equal(requests.length, 2, '第 1 轮编译失败后必须进第 2 轮：' + JSON.stringify(result));
  const replayed = requests[1].issues;
  assert.ok(replayed.length >= 1, '第 2 轮必须带上上一轮的结构化 issues');
  for (const issue of replayed) {
    assert.equal(ERROR_CODE_PATTERN.test(issue.code), true, '回灌码必须满足契约 errorCode：' + issue.code);
    assert.deepStrictEqual(Object.keys(issue).filter((key) => ['code', 'path', 'message'].includes(key)), Object.keys(issue));
  }
  assert.equal(replayed[0].code, 'CODE_LOOP_INVALID', '小写 invalid 归一成 CODE_LOOP_*');
  assert.match(replayed[0].message, /原码 invalid/, '原文码只留在脱敏 message 里');
  assert.equal(replayed[0].path, CANDIDATE_RELATIVE);

  assert.equal(result.status, 'BLOCKED', '微信不可用必须如实 BLOCKED');
  for (const issue of result.issues) {
    assert.equal(ERROR_CODE_PATTERN.test(issue.code), true, '终态 issues 同样必须满足契约：' + issue.code);
  }
  assert.ok(result.issues.some((issue) => issue.code === 'CODE_LOOP_WECHAT_TOOL_MISSING'));
  assert.equal(loop.log.rollback.length, 1, 'BLOCKED 必须回滚本轮写入');
});

test('归一规则：合规码原样保留，非法码映射成稳定大写码，空码降级成通用码', () => {
  const one = ipc.normalizeCodeLoopIssues([
    { code: 'CODE_EDIT_SCHEMA_INVALID', path: 'pages/home/index.wxml' },
    { code: 'invalid', message: '缺字段' },
    { code: 'missing.slot' },
    { code: '', message: '没码' },
    { code: 'x'.repeat(90) },
    'not-an-object',
  ]);
  const codes = one.map((issue) => issue.code);
  assert.deepStrictEqual(codes, [
    'CODE_EDIT_SCHEMA_INVALID',
    'CODE_LOOP_INVALID',
    'CODE_LOOP_MISSING_SLOT',
    'CODE_LOOP_ISSUE_UNCLASSIFIED',
    ('CODE_LOOP_' + 'X'.repeat(90)).slice(0, 64).slice(0, 64),
  ]);
  for (const code of codes) assert.equal(ERROR_CODE_PATTERN.test(code), true, code);
  assert.match(one[1].message, /^原码 invalid：缺字段$/);
  for (const issue of one) {
    for (const key of Object.keys(issue)) assert.ok(['code', 'path', 'message'].includes(key), '只允许 code/path/message');
  }
});
