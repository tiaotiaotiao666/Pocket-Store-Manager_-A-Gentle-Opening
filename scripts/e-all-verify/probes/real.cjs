'use strict';

/**
 * V 组：真实能力面（`--mode real`）。
 *
 * 硬规则：**没有真实能力就 BLOCKED，绝不静默退化成 fake**。
 * 本组只做能力探测与如实标注，不在离线套件里伪装"真实链已验收"：
 *
 *  - 模型能力：只读判断"是否配置了密钥存储"，**不读密钥、不打印长度、不发上游请求**
 *    （真实调用属于 t7，需 captain 单独批预算）；
 *  - 微信能力：只判断开发者工具 CLI 是否可用，不启动它；
 *  - 真实视觉：依赖上面两项，任一项缺失即 BLOCKED。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual, blocked, STATUS } = require('../lib/harness.cjs');

const GROUP = 'real';

function userDataCandidates() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return [
    path.join(appData, 'smart-store-generator'),
    path.join(appData, '源麦甜'),
    path.join(appData, 'smart-store'),
  ];
}

/** 只回答"有没有密钥存储"，绝不读取内容。 */
function keyStoreProbe() {
  const found = [];
  for (const dir of userDataCandidates()) {
    for (const name of ['model-key.bin', 'credentials.json']) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) {
        const stat = fs.statSync(file);
        found.push({ name, bytes: stat.size });
      }
    }
  }
  return { present: found.length > 0, files: found };
}

function wechatCliProbe() {
  const candidates = [
    'E:\\微信web开发者工具\\cli.bat',
    path.join(process.env.LOCALAPPDATA || '', '微信web开发者工具', 'cli.bat'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Tencent', '微信web开发者工具', 'cli.bat'),
  ].filter(Boolean);
  const found = candidates.filter((file) => fs.existsSync(file));
  return { present: found.length > 0, count: found.length };
}

function runnerProbe() {
  return fs.existsSync(path.join(fixture.REPO, 'scripts', 'wechat-devtools-run.cjs'));
}

const CASES = [
  {
    id: 'V01',
    group: GROUP,
    title: '真实模型链授权：无密钥存储 → BLOCKED；有密钥也只能由 t7 在获批预算内发起（本组绝不发上游请求）',
    expected: '本用例永不发起上游调用；缺能力时 status=BLOCKED 且给出明确原因',
    run: async ({ log }) => {
      const keys = keyStoreProbe();
      log.step('密钥存储探测', keys);
      if (!keys.present) {
        throw blocked('未配置模型密钥存储（model-key.bin / credentials.json 均不存在），真实模型链不可用；'
          + '离线用例已覆盖全部负例，不做任何假调用');
      }
      throw blocked('密钥存储存在，但真实上游调用属 t7 且需 captain 批准预算；本套件坚持「没有真实结果就标 BLOCKED」，'
        + '不会用替身冒充真实链');
    },
  },
  {
    id: 'V02',
    group: GROUP,
    title: '真实微信验证：开发者工具 CLI 不可用 → BLOCKED；可用也只标注待 t7 执行（不启动 GUI/CLI）',
    expected: '缺 CLI 或缺少 scripts/wechat-devtools-run.cjs → BLOCKED；本用例不启动任何外部进程',
    run: async ({ log }) => {
      const cli = wechatCliProbe();
      const runner = runnerProbe();
      log.step('微信能力探测', { cli, runner });
      if (!cli.present) throw blocked('未找到微信开发者工具 CLI（cli.bat），微信运行时验证不可用');
      if (!runner) throw blocked('缺少 scripts/wechat-devtools-run.cjs，无法执行微信运行时验证');
      throw blocked('微信 CLI 与运行器都在位，但真实截图验证属 t7（需确认开发者工具已登录并获批执行）；'
        + '本套件不启动 GUI，也不把 dry-run 当成微信运行时证据');
    },
  },
  {
    id: 'V03',
    group: GROUP,
    title: '真实多模态单次调用（参考图 → 模型看到图）：无真实能力 → BLOCKED，且从不使用替身',
    expected: '永远不会用 fixture 的 direct 替身冒充真实视觉；缺能力时 BLOCKED',
    run: async ({ log }) => {
      const keys = keyStoreProbe();
      const runner = runnerProbe();
      log.step('依赖探测', { keys: keys.present, runner });
      if (!keys.present) throw blocked('没有模型密钥存储 → 无法发起真实多模态调用（离线用例 N01–N06 已覆盖图片面负例）');
      throw blocked('真实多模态调用需真实密钥 + 上游预算，属 t7；本套件不在本轮发起请求，也不伪造 multimodal=true');
    },
  },
  {
    id: 'V04',
    group: GROUP,
    title: 'real 模式自检：能力探测不泄漏密钥/路径，且本组永不构造替身 runtime（不许静默退化为 fake）',
    expected: 'keyStoreProbe 只返回存在性与字节数；real 组不用 createDirectHarness/createFakeChecks',
    run: async ({ log }) => {
      const keys = keyStoreProbe();
      const text = JSON.stringify(keys);
      assertEqual(/sk-[A-Za-z0-9_-]{8,}/.test(text), false, '探测结果不得包含密钥形状');
      assertEqual(/[A-Za-z]:[\\/]/.test(text), false, '探测结果不得包含本机绝对路径');
      log.step('探测结果（脱敏后）', keys);

      const source = fs.readFileSync(__filename, 'utf8');
      const body = source.slice(source.indexOf('const CASES = ['));
      assertEqual(/\bcreateDirectHarness\s*\(/.test(body), false,
        'real 组不得使用离线 direct 替身，否则等于把 fake 当真实链');
      assertEqual(/\bcreateFakeChecks\s*\(/.test(body), false, 'real 组不得使用检查替身');
      assert(STATUS.PASS === 'PASS' && STATUS.BLOCKED === 'BLOCKED', '状态词固定');
      return {
        detail: '探测只暴露存在性/字节数；real 组不含任何替身构造，结论只能是 PASS/BLOCKED',
        observed: { keyFiles: keys.files.length },
      };
    },
  },
];

module.exports = { GROUP, CASES, keyStoreProbe, wechatCliProbe };
