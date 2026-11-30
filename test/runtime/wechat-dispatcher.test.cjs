'use strict';

/**
 * E-CLOSE P1：固定运行器分发器的两个真实回归点。
 *
 * 1) 分发器必须接受并透传 wechat.verify 的证据参数（`--json/--shots/--baseline-root/--baseline-shots`），
 *    但**只**对 wechat.verify 生效；其它 check 传了必须拒绝（不新增任意路径入口）。
 * 2) 运行器自报状态必须透传：它的 FAIL/BLOCKED 是设计值（退出码非 0），
 *    分发器不能因为退出码就把「真的跑完了一次」降级成空 BLOCKED（也不许把 stderr 噪声当结论）。
 *
 * 全部为本地用例：不启动开发者工具、不花上游预算。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const REPO = path.join(__dirname, '..', '..');
const DISPATCHER = path.join(REPO, 'scripts', 'agent-checks', 'run-check.cjs');
const checksMod = require(path.join(REPO, 'desktop', 'agent-workspace', 'checks.cjs'));

function runDispatcher(argv) {
  const result = spawnSync(process.execPath, [DISPATCHER, ...argv], {
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const text = String(result.stdout || '').trim();
  const lastLine = text.split(/\r?\n/).filter(Boolean).pop();
  let report = null;
  try {
    report = JSON.parse(lastLine);
  } catch (error) {
    report = null;
  }
  return { exitCode: result.status, report, stdout: text, stderr: String(result.stderr || '') };
}

test('分发器：wechat 证据参数只对 wechat.verify 生效（其它 check 一律拒绝，不留任意路径入口）', () => {
  const shots = path.join(os.tmpdir(), 'wx-shots-should-be-rejected');
  for (const flag of ['--json', '--shots', '--baseline-root', '--baseline-shots']) {
    const value = flag === '--json' ? path.join(os.tmpdir(), 'e.json') : shots;
    const result = runDispatcher(['--check', 'mini.check', '--root', path.join(REPO, 'miniprogram'), flag, value]);
    assert.equal(result.report.status, 'BLOCKED', flag + ' 必须被拒绝');
    assert.match(result.report.issues[0].message, /不接受/, flag + ' 的拒绝原因必须可读');
  }
});

test('分发器：证据参数必须是绝对路径，AppID 必须合法（都在白名单之后校验）', () => {
  const relative = runDispatcher([
    '--check', 'wechat.verify',
    '--root', path.join(REPO, 'miniprogram'),
    '--json', 'relative/evidence.json',
  ]);
  assert.equal(relative.report.status, 'BLOCKED');
  assert.match(relative.report.issues[0].message, /绝对路径/);

  const badAppid = runDispatcher([
    '--check', 'wechat.verify',
    '--root', path.join(REPO, 'miniprogram'),
    '--appid', 'wx3b1c04f63cf6cfd',
  ]);
  assert.equal(badAppid.report.status, 'BLOCKED');
  assert.match(badAppid.report.issues[0].message, /appid/);
});

test('分发器：运行器摘要按自报状态透传（退出码 1 是 FAIL 的设计值，不得退化成空 BLOCKED）', () => {
  const source = fs.readFileSync(DISPATCHER, 'utf8');
  // 关键行：有摘要就透传（此前写成 `result.ok || result.code === 1`，而 execFile 给的是字符串 '1'，
  // 于是真实 FAIL 被判成「工具不可用」，页面/交互/证据全部丢失）。
  assert.match(source, /const runnerReported = Boolean\(report\);/);
  assert.ok(!/result\.code === 1\b/.test(source), '不得再用退出码数字比较判定「跑没跑完」');
  // 失败原因取运行器自报（verdict/blocked），不把 stderr（开发者工具会打 libpng 警告）当结论。
  assert.match(source, /report\.verdict && report\.verdict\.reason/);
  assert.match(source, /const WECHAT_TIMEOUT_FLOOR_MS = 900000;/);
});

test('分发器与 checks：Electron 宿主下 spawn 子 node 脚本必须显式声明 node 语义', () => {
  const dispatcher = fs.readFileSync(DISPATCHER, 'utf8');
  assert.match(dispatcher, /ELECTRON_RUN_AS_NODE = '1'/, '分发器 spawn 运行器时要带 node 语义');
  assert.match(dispatcher, /function fixedEnv\(\)/, '分发器仍用白名单 env');

  const checks = fs.readFileSync(path.join(REPO, 'desktop', 'agent-workspace', 'checks.cjs'), 'utf8');
  assert.match(checks, /const NODE_CHILD_ENV = Object\.freeze\(/, 'checks 需要显式声明子进程 node 语义');
  assert.match(checks, /env: NODE_CHILD_ENV/, 'dispatcher 请求必须带上该 env');
  assert.match(checks, /\.\.\.\(request\.env \|\| \{\}\)/, 'defaultRunner 必须透传 request.env');

  // 微信 CLI 子进程不能再继承这个变量（继承会让开发者工具自己退化成 node）。
  const runner = fs.readFileSync(path.join(REPO, 'scripts', 'wechat-devtools-run.cjs'), 'utf8');
  assert.match(runner, /delete env\.ELECTRON_RUN_AS_NODE;/, 'CLI 子进程必须剔除该变量');
});

test('商品详情交互：如实接受本项目真实形态（页面内浮层），不能只认路由跳转', () => {
  const runner = fs.readFileSync(path.join(REPO, 'scripts', 'wechat-devtools-run.cjs'), 'utf8');
  // menu 页 onOpenDetail 是 detailVisible=true 浮层，不是 navigateTo；只断言路由会把真实点击判成 FAIL。
  assert.match(runner, /const overlayOpen = detailData\.detailVisible === true && overlayId === product\.id;/);
  assert.match(runner, /\(routed \|\| overlayOpen\) \? 'PASS' : 'FAIL'/);
  // 断言文案必须把两种形态都摆出来，便于人读证据。
  assert.match(runner, /菜单浮层 detailVisible=/);
});

test('before 基线截图数量：运行器摘要给数字，checks 侧不得只认数组（否则恒为 0）', () => {
  const checks = fs.readFileSync(path.join(REPO, 'desktop', 'agent-workspace', 'checks.cjs'), 'utf8');
  assert.ok(
    !/Array\.isArray\(report\.baseline\.shots\)\) \? report\.baseline\.shots\.length : 0,/.test(checks),
    '旧的「只认数组」写法会把 shots 恒算成 0',
  );
  assert.match(checks, /typeof report\.baseline\.shots === 'number'/);
});
async function runWithBaseline(t, baseline, runnerReport) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-baseline-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exportRoot = path.join(root, 'exported');
  fs.mkdirSync(exportRoot);
  const calls = [];
  const registry = checksMod.createCheckRegistry({
    baselineBuilder: async () => baseline,
    runner: async (request) => {
      calls.push(request.args);
      return { ok: true, code: 'OK', stdout: JSON.stringify(runnerReport), stderr: '' };
    },
  });
  const result = await registry.runCheck({ checkId: 'wechat.verify', exportRoot });
  return { result, calls };
}

test('before 构建失败：after 自报 PASS 也必须降为 BLOCKED', async (t) => {
  const { result, calls } = await runWithBaseline(t,
    { ok: false, code: 'BASELINE_COMPOSE_FAILED', message: 'fixture failed' },
    { status: 'PASS', pages: [], requiredInteractions: [], screenshots: [] });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.baseline.status, 'NOT_RUN');
  assert.ok(result.issues.some((item) => item.code === 'BASELINE_UNAVAILABLE'));
  assert.ok(!calls[0].includes('--baseline-root'));
});

test('before 运行证据 FAIL：after 自报 PASS 也必须降为 BLOCKED', async (t) => {
  const baselineRoot = path.join(os.tmpdir(), 'baseline-before');
  const { result, calls } = await runWithBaseline(t,
    { ok: true, root: baselineRoot, treeDigest: 'sha256:before' },
    { status: 'PASS', pages: [], requiredInteractions: [], screenshots: [], baseline: { status: 'FAIL', shots: 0 } });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.baseline.status, 'FAIL');
  assert.ok(result.issues.some((item) => item.code === 'BASELINE_UNAVAILABLE'));
  assert.ok(calls[0].includes('--baseline-root'));
});

test('before 构建与运行证据都 PASS：after PASS 可保持 PASS', async (t) => {
  const baselineRoot = path.join(os.tmpdir(), 'baseline-before');
  const { result } = await runWithBaseline(t,
    { ok: true, root: baselineRoot, treeDigest: 'sha256:before' },
    { status: 'PASS', pages: [], requiredInteractions: [], screenshots: [], baseline: { status: 'PASS', shots: 1 } });
  assert.equal(result.status, 'PASS');
  assert.equal(result.baseline.status, 'PASS');
});
