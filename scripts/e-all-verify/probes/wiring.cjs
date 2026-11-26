'use strict';

/**
 * W 组：接线自检（**零上游调用**）。
 *
 * 目的：在花真实上游额度之前，先把「真实链的失败分支」全部钉死——
 * 没有密钥、上游断网/报错、参考图资产缺失、微信运行时不具备，都必须**如实失败**，
 * 绝不能静默降级成假成功。本组用产品真实装配（createRunCoordinator + agent-runtime 的
 * createDirectWorkspaceRuntime + agent-tools-ipc facade），只把模型传输换成桩/故障注入，
 * 因此离线可跑、零上游，不允许被当成真实链证据。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixture = require('../lib/fixture.cjs');
const { createRealWiring } = require('../lib/real-wiring.cjs');
const { runWechat } = require('../real-chain.cjs');
const { assert, assertEqual, assertCode, blocked, STATUS } = require('../lib/harness.cjs');

const GROUP = 'wiring';
const PROJECT_ID = 'p_eallwire01';

function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'e-all-wire-'));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    /* 清理失败不影响判定 */
  }
}

const CASES = [
  {
    id: 'W01',
    group: GROUP,
    title: '没有模型凭据：真实入口 agent:run-turn 必须 AGENT_RUNTIME_TOOL_MISSING（零上游、零候选写入）',
    expected: 'code=AGENT_RUNTIME_TOOL_MISSING；budget.calls=0；describe().ready=false',
    run: async ({ log }) => {
      const userDataDir = tempUserData();
      let real = null;
      try {
        real = createRealWiring({ userDataDir, projectId: PROJECT_ID, credentials: null, chat: null, vision: true });
        real.initProject();
        assertEqual(typeof real.describe(), 'object', 'directRuntime.describe() 必须可读（只读自检，不含密钥/路径）');
        assertEqual(real.modelChat.describe().wired, false, '没有凭据时 modelChat 必须报未接线');
        const result = await real.ipc.invoke('agent:run-turn', {
          projectId: PROJECT_ID, targetPage: 'menu', utterance: '没有密钥时必须如实失败',
        });
        assertCode(result, 'AGENT_RUNTIME_TOOL_MISSING');
        assertEqual(real.budget.calls.length, 0, '缺凭据时绝不能发起上游调用');
        log.step('失败信封', { code: result.code, calls: real.budget.calls.length });
        return { detail: '缺凭据 → AGENT_RUNTIME_TOOL_MISSING，零上游调用', observed: { code: result.code } };
      } finally {
        if (real) real.dispose(); else cleanup(userDataDir);
      }
    },
  },
  {
    id: 'W02',
    group: GROUP,
    title: '上游断网/报错：必须 AGENT_TXN_ABORTED 并保留真实 trace（不得返回假成功）',
    expected: 'code=AGENT_TXN_ABORTED；上游调用 1 次；候选树无新增文件',
    run: async ({ log }) => {
      const userDataDir = tempUserData();
      let real = null;
      try {
        real = createRealWiring({
          userDataDir,
          projectId: PROJECT_ID,
          vision: true,
          chat: async () => {
            const error = new Error('network unreachable (probe)');
            error.code = 'DEEPSEEK_NETWORK';
            throw error;
          },
        });
        real.initProject();
        const result = await real.ipc.invoke('agent:run-turn', {
          projectId: PROJECT_ID, targetPage: 'menu', utterance: '断网时必须如实失败',
        });
        assertCode(result, 'AGENT_TXN_ABORTED');
        assertEqual(real.budget.calls.length, 1, '应当只发起 1 次上游调用（失败不重试烧额度）');
        assertEqual(real.budget.calls[0].ok, false, '预算台账要记下这次失败调用');
        log.step('失败信封', { code: result.code, calls: real.budget.calls.length });
        return { detail: '上游故障 → AGENT_TXN_ABORTED，调用台账记 1 次失败', observed: { code: result.code } };
      } finally {
        if (real) real.dispose(); else cleanup(userDataDir);
      }
    },
  },
  {
    id: 'W03',
    group: GROUP,
    title: '参考图资产缺失：必须 AGENT_IMAGE_INVALID，且**不发起上游调用**（绝不降级成纯文本生成）',
    expected: 'code=AGENT_IMAGE_INVALID；budget.calls=0',
    run: async ({ log }) => {
      const userDataDir = tempUserData();
      let real = null;
      try {
        real = createRealWiring({
          userDataDir,
          projectId: PROJECT_ID,
          vision: true,
          chat: async () => { throw new Error('不该被调用'); },
        });
        real.initProject();
        const result = await real.ipc.invoke('agent:run-turn', {
          projectId: PROJECT_ID,
          targetPage: 'menu',
          utterance: '参考图缺失时必须如实失败',
          imageAssetIds: ['a_00000000000000ff'],
        });
        assertCode(result, 'AGENT_IMAGE_INVALID');
        assertEqual(real.budget.calls.length, 0, '图片解析失败必须发生在调用前，不能先发请求');
        log.step('失败信封', { code: result.code, calls: real.budget.calls.length });
        return { detail: '资产缺失 → AGENT_IMAGE_INVALID，零上游调用', observed: { code: result.code } };
      } finally {
        if (real) real.dispose(); else cleanup(userDataDir);
      }
    },
  },
  {
    id: 'W04',
    group: GROUP,
    title: '微信运行时不具备（没有导出树）：判定必须 BLOCKED 且带真实原因，绝不冒充 PASS',
    expected: 'status=BLOCKED；reason 非空；shots 为空；不因缺能力就报 PASS',
    run: async ({ log }) => {
      const missing = path.join(os.tmpdir(), 'e-all-no-export-' + Date.now());
      const result = await runWechat(missing, {});
      log.step('微信判定', { status: result.status, reason: result.reason, shots: result.shots.length });
      assertEqual(result.status, 'BLOCKED', '没有导出树时必须 BLOCKED');
      assert(typeof result.reason === 'string' && result.reason.length > 0, 'BLOCKED 必须给出真实原因');
      assertEqual(result.shots.length, 0, '没有真实截图就不能有截图条目');
      assertEqual(/[A-Za-z]:[\\/]/.test(JSON.stringify(result.reason)), false, '原因文本不得含本机绝对路径');
      return { detail: '缺导出树 → BLOCKED（带原因），不会冒充 PASS', observed: { status: result.status } };
    },
  },
];

module.exports = { GROUP, CASES };
