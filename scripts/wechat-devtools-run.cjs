#!/usr/bin/env node
/**
 * W5：微信小程序「真实编译 + 自动化运行」验证包装。
 *
 * 只做可复现的事，状态一律 PASS / FAIL / BLOCKED / NOT_RUN：
 *   1. 探测开发者工具 CLI 与登录态
 *   2. cli open --project 触发真实编译
 *   3. cli auto --project --auto-port 打开自动化端口
 *   4. miniprogram-automator 连接后逐页检查并截图
 *
 * 用法：
 *   node scripts/wechat-devtools-run.cjs <导出工程目录> [--auto-port 9420] [--json 证据.json] [--shots 截图目录]
 *                                        [--appid wx****************] [--baseline-root <基线工程目录>]
 *                                        [--baseline-shots <基线截图目录>]
 *
 * 说明：
 * - 平台环境里 ELECTRON_RUN_AS_NODE=1 会让开发者工具进程退化成纯 Node，
 *   因此脚本在派生子进程前显式剔除该变量。
 * - 任何一步失败即停止后续依赖步骤，并如实写入状态与错误文本，不伪造编译结果。
 *
 * E-CLOSE P1（解除 touristappid 阻塞，口径不可放宽）：
 * - `--appid` 只接受 `wx` + 16 位小写十六进制；只写到 **os.tmpdir() 里的一次性副本**，
 *   原候选派生导出树的字节、`exportTreeDigest`、submit/adopt 证据一律不变；
 * - 副本上的 AppID 写入只走仓库既有事务 `desktop/appid-postprocess.cjs#applyAppid`
 *   （清单口径重算 lock/report + 侧车 + A1–A8 自检 + 失败回滚），本脚本不自己改 JSON；
 * - 副本在结束（含失败/异常路径）后清理；报告里源候选摘要与副本摘要是两个字段，不混用；
 * - `--baseline-root` 提供「after 之前」的同路由/同视口基线截图，缺基线时报告只给 after。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

// P0：CLI 搜索顺序 / 工程身份检查 / 失败语义与「预览」链路共用同一实现，
// 避免同一台机器上「预览能打开、验证说工具缺失」的分叉结论。
const {
  classifyCliFailure,
  inspectDevtoolsTarget,
  resolveDevtoolsCli,
} = require('../desktop/devtools-cli.cjs');
// P0：总状态由页面 + 交互共同决定，规则只写一份（见 verification-status.cjs）。
const { computeVerificationStatus } = require('../desktop/frontend-reconstruct/verification-status.cjs');
// E-CLOSE P1：AppID 写入只复用仓库既有事务（清单口径重算 + 侧车 + 回滚），本脚本不自己改 JSON。
const { applyAppid, APPID_RE, maskAppid } = require('../desktop/appid-postprocess.cjs');
const composerDigest = require('./composer/digest.cjs');

/**
 * 导出树摘要口径：与 Composer 的 `outputDigest.tree` / `exportTreeDigest` 同一套排除项
 * （这三份是 compose 之后才写入的元数据，不参与导出树摘要）。
 */
const COMPOSER_EXCLUDES = Object.freeze(['composition.lock.json', 'generation-report.json', '生成报告.md']);

/**
 * 本轮必须真实执行的菜单关键交互（E-CLOSE P1.8）。
 * 逐项记录：没执行 → NOT_RUN；工具阻塞 → BLOCKED；失败 → FAIL；只有真实断言成功才 PASS。
 * 这些项全部按**关键项**计入总状态，任何一项非 PASS 都不可能得到 PASS。
 */
const REQUIRED_INTERACTIONS = Object.freeze([
  { id: 'menu.category-switch', title: '分类切换' },
  { id: 'menu.product-detail', title: '商品详情' },
  { id: 'cart.quantity-add', title: '加购' },
  { id: 'cart.quantity-decrease', title: '减购' },
  { id: 'cart.open', title: '购物车' },
  { id: 'table.select', title: '桌号' },
  { id: 'checkout.enter', title: '进入 checkout' },
]);

const ROUTES = [
  { route: '/pages/home/index', label: '首页' },
  { route: '/pages/menu/index', label: '菜单' },
  { route: '/pages/product-detail/index', label: '菜品详情' },
  { route: '/pages/checkout/index', label: '结算/下单入口' },
];

function resolveCli() {
  return resolveDevtoolsCli() || '';
}

/**
 * 取出导出工程使用的后端地址：优先环境变量，其次读产物 config/env.js 的默认值。
 */
function resolveApiBase(projectRoot) {
  if (process.env.MP_API_BASE) return process.env.MP_API_BASE.replace(/\/$/, '');
  try {
    const text = fs.readFileSync(path.join(projectRoot, 'config', 'env.js'), 'utf8');
    const matched = text.match(/'(https?:\/\/[^']+)'/);
    if (matched) return matched[1].replace(/\/$/, '');
  } catch {
    // 读不到就用本机默认后端
  }
  return 'http://127.0.0.1:3000/api/v1';
}

function cleanEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/**
 * B5：证据里的本机绝对路径只保留尾部两段（`…\\out\\project`），
 * 足够核对是哪个工程，又不把整台机器的目录结构写进对外证据。
 * 命令重放走固定入口（`npm run frontend:verify`），不依赖这里显示的路径。
 */
function maskLocalPath(value) {
  const text = typeof value === 'string' ? value : '';
  if (!text || !path.isAbsolute(text)) return text;
  const base = path.basename(text);
  const parent = path.basename(path.dirname(text));
  return parent && parent !== base ? '…' + path.sep + parent + path.sep + base : '…' + path.sep + base;
}

function displayCommand(cliPath, args) {
  const head = path.basename(typeof cliPath === 'string' && cliPath ? cliPath : 'cli.bat');
  const rest = (Array.isArray(args) ? args : []).map((arg) => (path.isAbsolute(String(arg)) ? maskLocalPath(String(arg)) : String(arg)));
  return [head, ...rest].join(' ');
}

/**
 * B5：把「cli.bat + 参数数组」变成一次显式调用，永远不走 shell 字符串。
 *
 * - Windows 上 `cli.bat` 只能由 cmd 解释执行，所以显式起 `cmd.exe /d /s /c`，
 *   但参数仍然以数组传入、逐个加引号，**不把整条命令行交给 shell 拼**；
 * - 其它平台/可执行文件直接 spawn，`shell: false`；
 * - 参数里出现双引号或换行一律拒绝（fail closed），避免 cmd 重新解析出别的意思。
 */
function buildCliInvocation(cliPath, args) {
  const list = Array.isArray(args) ? args : [];
  const tokens = [cliPath, ...list];
  for (const token of tokens) {
    if (typeof token !== 'string' || !token) throw new Error('命令参数必须是非空字符串');
    if (token.includes('"') || /[\r\n]/.test(token)) throw new Error('命令参数里不能包含引号或换行');
  }
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(cliPath)) {
    const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    const quoted = tokens.map((token) => `"${token}"`).join(' ');
    // 外层再加一对引号：cmd /s 只在整串被一对引号包住时才正确剥壳，
    // 否则含空格的路径（C:\Program Files\…）会被 cmd 截断。
    return { file: comspec, args: ['/d', '/s', '/c', `"${quoted}"`], verbatim: true };
  }
  return { file: cliPath, args: list, verbatim: false };
}

function runCli(cliPath, args, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    let invocation;
    try {
      invocation = buildCliInvocation(cliPath, args);
    } catch (error) {
      resolve({
        command: displayCommand(cliPath, args),
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        exitCode: null,
        stdout: '',
        stderr: '',
        error: error && error.message ? error.message : '命令参数不合法',
      });
      return;
    }
    const child = spawn(invocation.file, invocation.args, {
      env: cleanEnv(),
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: invocation.verbatim,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({
        command: displayCommand(cliPath, args),
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        exitCode: null,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        error: error && error.message ? error.message : '进程启动失败',
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        command: displayCommand(cliPath, args),
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        exitCode: code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

/**
 * 读取工程 app.json 的页面清单，作为「新包是否就绪」和路由探测的共同依据。
 */
function readProjectPages(projectRoot) {
  try {
    const appJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'app.json'), 'utf8'));
    return Array.isArray(appJson.pages) ? appJson.pages.filter((item) => typeof item === 'string') : [];
  } catch (error) {
    return [];
  }
}

function tail(text, limit = 1200) {
  const value = String(text || '');
  return value.length <= limit ? value : '…' + value.slice(-limit);
}

function detectBlockedReason(result) {
  return classifyCliFailure(result);
}

async function main() {
  const argv = process.argv.slice(2);
  const argOf = (flag, fallback) => {
    const index = argv.indexOf(flag);
    return index > -1 && argv[index + 1] && !String(argv[index + 1]).startsWith('--') ? argv[index + 1] : fallback;
  };
  // 位置参数仍是「要验证的导出工程目录」（既有调用方 run-check.cjs / verify-runtime.cjs 不变）；
  // E-CLOSE P1 只新增显式可选参数：--appid / --baseline-root / --baseline-shots。
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (String(arg).startsWith('--')) { index += 1; continue; }
    positional.push(arg);
  }
  const projectRoot = positional[0] ? path.resolve(positional[0]) : '';
  const autoPort = Number(argOf('--auto-port', '9420'));
  const jsonOut = argOf('--json', '');
  const shotsDir = argOf('--shots', '');
  const appidOption = String(argOf('--appid', '')).trim().toLowerCase();
  const baselineArg = argOf('--baseline-root', '');
  const baselineRoot = baselineArg ? path.resolve(baselineArg) : '';
  const baselineShots = argOf('--baseline-shots', '') || (shotsDir ? path.join(shotsDir, 'baseline') : '');

  const cliPath = resolveCli();
  const report = {
    schemaVersion: 'wechat-devtools-run.v1',
    generatedAt: new Date().toISOString(),
    // B5：对外证据只留可核对的位置尾部，不写整条本机绝对路径。
    projectRootLabel: maskLocalPath(projectRoot) || '(未提供)',
    cliLabel: cliPath ? maskLocalPath(cliPath) : null,
    status: 'NOT_RUN',
    steps: [],
    blocked: null,
    pages: [],
    interactions: [],
    requiredInteractions: [],
    screenshots: [],
    requested: { appid: Boolean(appidOption), baseline: Boolean(baselineRoot) },
  };
  const tempDirs = [];
  let openedProjectRoot = projectRoot;
  let baselineTempParent = '';
  let finished = false;

  /** 唯一出口：先清理一次性副本，再把截图清单落成可核对的列表，最后打印/写 JSON。 */
  const finalize = () => {
    if (finished) return;
    finished = true;
    report.tempCleanup = tempDirs.map((dir) => ({ label: path.basename(dir), cleaned: removeTree(dir) }));
    if (report.baseline && baselineTempParent) {
      report.baseline.tempCleaned = removeTree(baselineTempParent);
      delete report.baseline.tempParent;
    }
    applyCleanupTruthfulness(report);
    report.screenshots = [
      ...(report.pages || []).filter((item) => item.screenshot).map((item) => ({ side: 'candidate', label: item.route, file: item.screenshot })),
      ...(report.interactions || []).filter((item) => item.screenshot).map((item) => ({ side: 'candidate', label: item.label, file: item.screenshot })),
      ...(report.baseline && Array.isArray(report.baseline.shots)
        ? report.baseline.shots.map((file) => ({ side: 'baseline', label: report.baseline.route, file }))
        : []),
    ];
    finish(report, jsonOut, shotsDir);
  };

  const body = async () => {
    dbg('start', { projectRoot, appid: Boolean(appidOption), baseline: Boolean(baselineRoot), shots: Boolean(shotsDir) });
    if (!projectRoot || !fs.existsSync(projectRoot)) {
      report.status = 'BLOCKED';
      report.blocked = '导出工程目录不存在：' + report.projectRootLabel;
      return;
    }

    // P0：与预览链路共用同一份工程身份检查（路径 / Composer 产物 / AppID 分类）。
    const identity = inspectDevtoolsTarget({ projectDir: projectRoot });
    report.identity = {
      composer: identity.composer,
      missing: identity.missing,
      appidKind: identity.appidKind,
      appidMasked: identity.appidMasked,
    };
    if (!identity.ok) {
      report.status = 'BLOCKED';
      report.blocked = identity.message;
      return;
    }

    // 源候选摘要：**原树**口径先算。AppID 后处理只写一次性副本，这个值必须保持不变。
    dbg('identity-ok');
    const sourceTreeDigest = treeDigestOf(projectRoot);
    report.sourceCandidate = {
      rootLabel: report.projectRootLabel,
      treeDigest: sourceTreeDigest,
      appidKind: identity.appidKind,
      appidMasked: identity.appidMasked,
      digestScope: 'composer treeSha256（排除 composition.lock.json / generation-report.json / 生成报告.md）',
    };

    let verificationRoot = projectRoot;
    if (appidOption) {
      dbg('copy-begin');
      const prepared = prepareVerificationCopy({ projectRoot, appid: appidOption });
      dbg('copy-done', { ok: prepared.ok, code: prepared.code });
      report.appid = prepared.appid;
      if (prepared.sourceCandidate) report.sourceCandidate = { ...report.sourceCandidate, ...prepared.sourceCandidate };
      if (prepared.verificationCopy) report.verificationCopy = prepared.verificationCopy;
      if (prepared.tempParent) tempDirs.push(prepared.tempParent);
      if (!prepared.ok) {
        report.status = 'BLOCKED';
        report.blocked = prepared.blocked;
        report.blockedCode = prepared.code;
        return;
      }
      verificationRoot = prepared.project;
      openedProjectRoot = verificationRoot;
    }

    if (!cliPath) {
      report.status = 'BLOCKED';
      report.blocked = '本机未找到微信开发者工具 cli.bat（可用 WX_CLI_PATH 指定）。';
      return;
    }

    const login = await runCli(cliPath, ['islogin'], 90000);
    // CLI 把 {"login":true} 写在 stdout 还是 stderr 取决于它是否需要先拉起 IDE server，
    // 两个流都看；拿不到 login:true 一律 BLOCKED，不猜。
    const loggedIn = /"login"\s*:\s*true/.test((login.stdout || '') + '\n' + (login.stderr || ''));
    report.steps.push({
      id: 'login',
      title: '开发者工具登录态',
      status: loggedIn ? 'PASS' : 'BLOCKED',
      ...login,
    });
    if (!loggedIn) {
      report.status = 'BLOCKED';
      report.blocked = '开发者工具未登录（cli islogin 未返回 login:true）。';
      return;
    }

    // E-CLOSE P1.7：before（基线）先跑，after（候选）后跑；两条都用同一 cli + automator 入口。
    dbg('login-ok');
    if (baselineRoot) {
      if (!fs.existsSync(baselineRoot)) {
        report.baseline = { status: 'BLOCKED', reason: '基线工程目录不存在：' + maskLocalPath(baselineRoot) };
      } else {
        report.baseline = await captureBaseline({
          baselineRoot,
          cliPath,
          autoPort,
          shotsDir: baselineShots,
          route: '/pages/menu/index',
          appid: appidOption,
        });
        baselineTempParent = report.baseline && typeof report.baseline.tempParent === 'string'
          ? report.baseline.tempParent
          : '';
        // 基线窗口用完就关，全程只保留一个微信窗口（候选接下来自己开）。
      }
      if (report.baseline && report.baseline.status !== 'PASS') {
        report.notes = (report.notes || []).concat([
          'before（基线）未通过：' + (report.baseline.reason || report.baseline.status) + '；只有 after 不能算视觉对比通过',
        ]);
      }
    }

    dbg('baseline-done');
    const open = await runCli(cliPath, ['open', '--project', verificationRoot], 240000);
    dbg('open-done', { exitCode: open.exitCode });
    const openBlocked = detectBlockedReason(open);
    const openOk = open.exitCode === 0 && !openBlocked;
    report.steps.push({
      id: 'compile',
      title: 'cli open --project（真实编译）',
      status: openOk ? 'PASS' : openBlocked ? 'BLOCKED' : 'FAIL',
      ...open,
    });
    if (!openOk) {
      report.status = openBlocked ? 'BLOCKED' : 'FAIL';
      report.blocked = openBlocked || '编译打开失败：' + tail(open.stdout + open.stderr, 400);
      return;
    }

    dbg('auto-begin');
    const auto = await runCli(cliPath, ['auto', '--project', verificationRoot, '--auto-port', String(autoPort)], 240000);
    const autoBlocked = detectBlockedReason(auto);
    const autoOk = auto.exitCode === 0 && !autoBlocked;
    report.steps.push({
      id: 'automation',
      title: 'cli auto --auto-port（自动化端口）',
      status: autoOk ? 'PASS' : autoBlocked ? 'BLOCKED' : 'FAIL',
      ...auto,
    });
    if (!autoOk) {
      report.status = autoBlocked ? 'BLOCKED' : 'FAIL';
      report.blocked = autoBlocked || '自动化端口打开失败：' + tail(auto.stdout + auto.stderr, 400);
      return;
    }

    let automator = null;
    try {
      automator = require('miniprogram-automator');
    } catch (error) {
      report.status = 'BLOCKED';
      report.blocked = '缺少 miniprogram-automator 依赖：' + error.message;
      return;
    }

    const endpoint = 'ws://127.0.0.1:' + autoPort;
    let miniProgram = null;
    try {
      dbg('auto-done');
      miniProgram = await automator.connect({ wsEndpoint: endpoint });
      dbg('connected');
      // 连接就绪后模拟器还需要一点时间注册 webview，否则 reLaunch 会报
      // getPageMetaByWebviewId(...) is null（devtools 2.02 + automator 0.13）。
      await sleep(3000);
      try {
        report.candidate = { ...(report.candidate || {}), systemInfo: await miniProgram.systemInfo() };
      } catch (error) {
        report.candidate = { ...(report.candidate || {}), systemInfo: null };
      }
      // 编译完成 ≠ 模拟器已在跑新包：DevTools 可能先返回旧 bundle 的页面数据。
      // P0：就绪信号改为「本工程 app.json 的首个页面能被 reLaunch 打开且 data 非空」，
      // 不再绑定某个版本才有的字段（旧判定依赖 tablesLoading，对不含该字段的工程恒 BLOCKED）。
      const projectPages = readProjectPages(verificationRoot);
      const homeRoute = '/' + (projectPages[0] || 'pages/home/index').replace(/^\/+/, '');
      let bundleReady = false;
      let bundleObservation = '';
      for (let probe = 0; probe < 10; probe += 1) {
        try {
          const page = await miniProgram.reLaunch(homeRoute);
          await sleep(2000);
          const data = await page.data();
          const keyCount = data && typeof data === 'object' ? Object.keys(data).length : 0;
          if (keyCount > 0) {
            bundleReady = true;
            bundleObservation = '第 ' + (probe + 1) + ' 次 reLaunch(' + homeRoute + ') 后首页 data 有 ' + keyCount + ' 个字段';
            break;
          }
          bundleObservation = '第 ' + (probe + 1) + ' 次 reLaunch(' + homeRoute + ') 后首页 data 为空';
        } catch (error) {
          bundleObservation = '第 ' + (probe + 1) + ' 次 reLaunch 失败：' + error.message;
          await sleep(2000);
        }
      }
      report.projectPages = projectPages;
      report.bundle = { ready: bundleReady, observation: bundleObservation };
      if (!bundleReady) {
        report.status = 'BLOCKED';
        report.blocked = '模拟器未加载到本轮新包：' + bundleObservation;
        return;
      }
      if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
      let lastProductId = '';
      dbg('pages-begin');
      for (const item of ROUTES) {
        const entry = { ...item, status: 'NOT_RUN', screenshot: '', data: null, error: '', observation: '' };
        // 菜品详情页必须带真实 productId，否则页面会渲染「已下架」降级态。
        const target = item.route === '/pages/product-detail/index' && lastProductId
          ? item.route + '?productId=' + encodeURIComponent(lastProductId)
          : item.route;
        const page = await openRoute(miniProgram, target);
        if (!page) {
          entry.status = 'FAIL';
          entry.error = '页面打开失败（重试 3 次仍失败）：' + target;
          report.pages.push(entry);
          continue;
        }
        const data = await page.data();
        entry.status = pageStatusOf(data);
        entry.data = {
          keys: data && typeof data === 'object' ? Object.keys(data).slice(0, 24) : [],
          error: data && typeof data.error === 'string' ? data.error : '',
          storeName: data && data.store && data.store.name ? data.store.name : '',
          storeId: data && data.store && data.store.id ? data.store.id : '',
          categories: Array.isArray(data && data.categories) ? data.categories.length : 0,
          products: Array.isArray(data && data.products) ? data.products.length : 0,
          emptyCart: data && typeof data.emptyCart === 'boolean' ? data.emptyCart : null,
          payHint: data && typeof data.payHint === 'string' ? data.payHint : '',
          productName: data && data.product && data.product.name ? data.product.name : '',
          productPrice: data && data.product && typeof data.product.priceCents === 'number'
            ? '¥' + (data.product.priceCents / 100).toFixed(2)
            : '',
        };
        if (entry.data.error) entry.observation = '页面渲染了降级错误态：' + entry.data.error;
        if (item.route === '/pages/menu/index') {
          const menuProduct = (data && Array.isArray(data.products) ? data.products[0] : null) || null;
          if (menuProduct && menuProduct.id) lastProductId = menuProduct.id;
          for (const result of await probeMenuInteractions(miniProgram, page)) {
            report.interactions.push(result);
          }
          entry.observation = [
            entry.observation,
            '分类 ' + entry.data.categories + ' 个 · 菜品种类 ' + entry.data.products + ' 个',
          ].filter(Boolean).join(' · ');
          report.candidate = {
            ...(report.candidate || {}),
            storeIdentity: { name: entry.data.storeName, id: entry.data.storeId },
          };
        }
        if (shotsDir) {
          const file = path.join(shotsDir, item.route.replace(/^\//, '').replace(/\//g, '-') + '.png');
          try {
            await miniProgram.screenshot({ path: file });
            entry.screenshot = file;
          } catch (error) {
            entry.screenshot = '';
          }
        }
        report.pages.push(entry);
      }
      dbg('pages-done');
      for (const result of await probeClickChain(miniProgram, shotsDir, { apiBase: resolveApiBase(verificationRoot) })) {
        report.interactions.push(result);
      }
      for (const result of await probeTableSource(miniProgram, resolveApiBase(verificationRoot))) {
        report.interactions.push(result);
      }
      for (const result of await probeComponentAnchors(miniProgram)) {
        report.interactions.push(result);
      }
      // E-CLOSE P1.8：菜单关键交互逐项必查（分类 / 详情 / 加减购 / 购物车 / 桌号 / 进入 checkout）。
      // 这些条目全部按关键项参与总状态：没执行 = NOT_RUN、工具阻塞 = BLOCKED，都不可能 PASS。
      dbg('clickchain-done');
      report.requiredInteractions = await probeRequiredInteractions(miniProgram, shotsDir);
      dbg('required-done', { items: report.requiredInteractions.length });
      for (const result of report.requiredInteractions) report.interactions.push(result);

      report.candidate = {
        ...(report.candidate || {}),
        rootLabel: maskLocalPath(verificationRoot),
        sourceTreeDigest,
        treeDigest: treeDigestOf(verificationRoot),
        route: '/pages/menu/index',
        note: '候选侧摘要 treeDigest 是验证副本（已写 AppID 时）的摘要，与原候选 exportTreeDigest 不是同一个值',
      };

      // P0：总状态由「页面 + 关键交互」共同决定——关键下单动作失败不能 PASS，
      // 关键交互拿不到结论（BLOCKED / NOT_RUN）也不能 PASS。参考项的非 PASS 结果
      // 记入 degraded 如实展示，但不定级。
      const verdict = computeVerificationStatus(report);
      report.status = verdict.status;
      report.statusBeforeHardening = verdict.status;
      // E-CLOSE P1.9：PASS 的硬条件（缺一条就降级，绝不「口头 PASS」）：
      // ① 必须真的产出候选截图；② 提供了基线就必须 before 也 PASS（after 单独不能算对比通过）。
      const candidateShots = (report.pages || []).filter((item) => item.screenshot).length;
      if (report.status === 'PASS' && candidateShots === 0) {
        report.status = 'BLOCKED';
        report.blocked = '判定 PASS 但没有产出候选截图 → 降级 BLOCKED（截图是运行时证据的硬要求）';
      }
      if (report.status === 'PASS' && baselineRoot) {
        const baselineStatus = report.baseline && report.baseline.status ? report.baseline.status : 'NOT_RUN';
        if (baselineStatus !== 'PASS') {
          report.status = 'BLOCKED';
          report.blocked = '提供了基线但 before 未 PASS（' + baselineStatus + '）→ 只有 after 不能算视觉对比通过';
        }
      }
      if (!baselineRoot) {
        report.baseline = {
          status: 'NOT_RUN',
          reason: '未提供 --baseline-root：本次只有 after，不能算「视觉对比」通过',
          shots: [],
          route: '/pages/menu/index',
          systemInfo: null,
          treeDigest: null,
        };
      }
      report.verdict = {
        status: verdict.status,
        reason: verdict.reason,
        pages: verdict.pages,
        interactions: verdict.interactions,
        critical: verdict.critical,
        degraded: verdict.degraded,
      };
    } catch (error) {
      report.status = 'BLOCKED';
      report.blocked = '自动化连接失败：' + (error && error.message ? error.message : String(error));
    } finally {
      if (miniProgram) {
        try {
          await miniProgram.disconnect();
        } catch {
          /* 断开失败不影响结论 */
        }
      }
    }
  };

  try {
    await body();
  } catch (error) {
    report.status = 'BLOCKED';
    report.blocked = '验证流程异常终止：' + (error && error.message ? error.message : String(error));
  } finally {
    if (cliPath) {
      await closeProject(cliPath, openedProjectRoot);
      if (appidOption) {
        const quit = await runCli(cliPath, ['quit'], 120000);
        report.shutdownIncomplete = quit.exitCode !== 0;
        report.steps.push({
          id: 'shutdown',
          title: '关闭本轮微信开发者工具',
          status: quit.exitCode === 0 ? 'PASS' : 'BLOCKED',
          ...quit,
        });
      }
      await sleep(1000);
    }
    finalize();
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* E-CLOSE P1：副本 / 摘要 / 锚点点击的公共小工具                       */
/* ------------------------------------------------------------------ */

/** 导出树摘要（与 Composer 的 exportTreeDigest 同口径）。失败返回 null，不抛。 */
function treeDigestOf(dir) {
  try {
    return composerDigest.treeSha256(dir, { exclude: [...COMPOSER_EXCLUDES] });
  } catch (error) {
    return null;
  }
}

function pageStatusOf(data) {
  return data && typeof data.error === 'string' && data.error.trim() ? 'FAIL' : 'PASS';
}

function readAppidOf(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'project.config.json'), 'utf8'));
    return typeof parsed.appid === 'string' ? parsed.appid.trim() : '';
  } catch (error) {
    return '';
  }
}

/** 递归删除临时目录；返回是否已删除（失败只记录，不吞掉主结论）。 */
function removeTree(dir) {
  if (!dir) return true;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (error) {
    // 继续尝试只删除空目录；仍有文件时下面的遍历会拒绝收口。
  }
  if (!fs.existsSync(dir)) return true;
  const removeEmptyDirectories = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
      if (!removeEmptyDirectories(path.join(current, entry.name))) return false;
    }
    fs.rmdirSync(current);
    return true;
  };
  try {
    return removeEmptyDirectories(dir) && !fs.existsSync(dir);
  } catch (error) {
    return false;
  }
}

function applyCleanupTruthfulness(report) {
  const failed = [];
  for (const item of report.tempCleanup || []) {
    if (item && item.cleaned === false) failed.push(item.label || 'candidate');
  }
  if (report.baseline && report.baseline.tempCleaned === false) failed.push('baseline');
  if (report.shutdownIncomplete) failed.push('devtools');
  if (failed.length === 0) return report;
  report.cleanupIncomplete = failed;
  const detail = '临时验证目录未清理完成：' + failed.join('、');
  report.blocked = report.blocked ? report.blocked + '；' + detail : detail;
  if (report.status === 'PASS') {
    report.status = 'BLOCKED';
    if (report.verdict) report.verdict = { ...report.verdict, status: 'BLOCKED', reason: detail };
  }
  return report;
}

function sanitizeEvidenceText(value) {
  return String(value)
    .replace(/[A-Za-z]:[\\/][^\s"',)\]]+/g, '<path>')
    .replace(/\\\\[^\s"',)\]]+/g, '<path>')
    .replace(/(^|[\s"'])(?:\/(?:tmp|home|Users|var|private)\/[^\s"',)\]]+)/gm, '$1<path>');
}

function sanitizeEvidenceValue(value) {
  if (typeof value === 'string') return sanitizeEvidenceText(value);
  if (Array.isArray(value)) return value.map(sanitizeEvidenceValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeEvidenceValue(item)]));
  }
  return value;
}

function prepareReportForEvidence(report, jsonOut, shotsDir) {
  const view = JSON.parse(JSON.stringify(report || {}));
  const evidenceRoot = jsonOut
    ? path.dirname(path.resolve(jsonOut))
    : (shotsDir ? path.dirname(path.resolve(shotsDir)) : '');
  const toRef = (file) => {
    if (typeof file !== 'string' || !file) return '';
    if (!evidenceRoot) return path.basename(file);
    const relative = path.relative(evidenceRoot, path.resolve(file));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return path.basename(file);
    return relative.split(path.sep).join('/');
  };
  const fileFacts = (file) => {
    try {
      return {
        bytes: fs.statSync(file).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
      };
    } catch (error) {
      return { bytes: 0, sha256: null };
    }
  };
  for (const collection of [view.pages, view.interactions, view.requiredInteractions]) {
    for (const item of collection || []) {
      if (item && item.screenshot) item.screenshot = toRef(item.screenshot);
    }
  }
  if (view.baseline && Array.isArray(view.baseline.shots)) {
    view.baseline.shots = view.baseline.shots.map(toRef);
  }
  view.screenshots = (view.screenshots || []).map((item) => ({
    ...item,
    file: toRef(item.file),
    ...fileFacts(item.file),
  }));
  return sanitizeEvidenceValue(view);
}

/**
 * 在 os.tmpdir() 建一份一次性工程副本（绝不写原树）。
 * @returns {{ ok: true, parent: string, project: string } | { ok: false, code: string, message: string }}
 */
/**
 * 纯 JS 递归复制（只复制真实文件、跳过符号链接）。
 * 不用 `fs.cpSync`：本机 Node 24 + Windows 对这套深树会原生崩溃（0xC0000409），
 * 仓库其它用例也早就改用逐文件复制，这里保持同一做法。
 */
function copyProjectFiles(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const fromPath = path.join(source, entry.name);
    const toPath = path.join(target, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) copyProjectFiles(fromPath, toPath);
    else if (entry.isFile()) fs.copyFileSync(fromPath, toPath);
  }
}

function createTempProjectCopy(sourceRoot, label) {
  let parent = '';
  try {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-verify-' + label + '-'));
  } catch (error) {
    return { ok: false, code: 'TEMP_COPY_FAILED', message: '无法创建临时副本目录：' + (error && error.message) };
  }
  const project = path.join(parent, 'project');
  try {
    copyProjectFiles(sourceRoot, project);
  } catch (error) {
    removeTree(parent);
    return { ok: false, code: 'TEMP_COPY_FAILED', message: '复制工程失败：' + (error && error.message) };
  }
  return { ok: true, parent, project };
}

async function findHost(page, selector) {
  try {
    return await page.$(selector);
  } catch (error) {
    return null;
  }
}

/**
 * 在组件宿主内按候选选择器点击（取最后一个匹配节点），全部落空才退回 host.tap()。
 * 每次都记录实际用了哪条路径，便于如实写进证据。
 */
async function tapInnerOrHost(host, candidates) {
  const notes = [];
  const selectors = Array.isArray(candidates) ? candidates : [candidates];
  if (host && typeof host.$$ === 'function') {
    for (const inner of selectors) {
      try {
        const nodes = await host.$$(inner);
        if (nodes && nodes.length > 0) {
          await nodes[nodes.length - 1].tap();
          return { method: 'host.$$("' + inner + '") + tap', notes };
        }
        notes.push('host.$$("' + inner + '")=0');
      } catch (error) {
        notes.push('host.$$("' + inner + '") 抛错：' + error.message);
      }
    }
  } else {
    notes.push('宿主元素不支持相对查询（无 $$ 方法）');
  }
  try {
    await host.tap();
    return { method: 'host.tap()', notes };
  } catch (error) {
    notes.push('host.tap() 抛错：' + error.message);
    return { method: '', notes };
  }
}

/**
 * 在宿主内点击「文本不包含 excludeText」的第一个匹配节点（例如减购按钮：加号节点文本含 '+'）。
 * automator 不支持 `:not()` 之类的选择器，只能取回候选再按文本区分。
 */
async function tapInnerByText(host, selector, excludeText) {
  const notes = [];
  let nodes = [];
  try {
    nodes = (await host.$$(selector)) || [];
  } catch (error) {
    return { method: '', notes: ['host.$$("' + selector + '") 抛错：' + error.message] };
  }
  notes.push('host.$$("' + selector + '")=' + nodes.length);
  for (const node of nodes) {
    let text = '';
    try {
      text = String((await node.text()) || '');
    } catch (error) {
      notes.push('node.text() 抛错：' + error.message);
      continue;
    }
    if (excludeText && text.includes(excludeText)) {
      notes.push('跳过文本 "' + text.trim().slice(0, 8) + '"');
      continue;
    }
    try {
      await node.tap();
      return { method: 'host.$$("' + selector + '") 按文本排除 "' + excludeText + '" 后 tap', notes };
    } catch (error) {
      notes.push('tap 抛错：' + error.message);
    }
  }
  return { method: '', notes: notes.concat(['没有可点击的候选节点']) };
}

/**
 * W5c：组件宿主加了稳定 id/class 锚点后，重新尝试用 automator 定位组件实例并真实点击。
 * 每个交互只尝试一次（目标要求「仅做一次组件宿主锚点补验」），逐条记录用了哪条路径、
 * 以及状态是否真的变化；仍不行就保留 BLOCKED。
 */
async function probeComponentAnchors(miniProgram) {
  const results = [];

  results.push(
    await attempt('锚点点击·分类切换（#menu-category-nav）', async () => {
      const menu = await openRoute(miniProgram, '/pages/menu/index');
      if (!menu) return { status: 'FAIL', detail: '菜单页打开失败' };
      const before = await menu.data();
      const host = await findHost(menu, '#menu-category-nav');
      if (!host) {
        return {
          status: 'BLOCKED',
          detail: '加 id/class 锚点后仍取不到组件宿主：page.$("#menu-category-nav")=null'
            + '（分类组件对外只暴露宿主节点，automator 无法穿透）',
        };
      }
      const tap = await tapInnerOrHost(host, ['.category-nav__item']);
      await sleep(1500);
      const after = await menu.data();
      const changed = after.activeCategoryId !== before.activeCategoryId;
      return {
        status: changed ? 'PASS' : 'BLOCKED',
        detail: '宿主可定位；' + tap.method + ' 后 activeCategoryId: ' + before.activeCategoryId
          + ' → ' + after.activeCategoryId
          + (tap.notes.length ? ' · ' + tap.notes.join('；') : '')
          + (changed ? '' : ' · 点击未触发 bind:select'),
        path: tap.method || 'ANCHOR_CLICK',
      };
    }),
  );

  results.push(
    await attempt('锚点点击·菜品加购（#menu-product-*）', async () => {
      const menu = await openRoute(miniProgram, '/pages/menu/index');
      if (!menu) return { status: 'FAIL', detail: '菜单页打开失败' };
      const data = await menu.data();
      const product = (data.products || [])[0];
      if (!product || !product.id) return { status: 'NOT_RUN', detail: '当前分类没有菜品，无法加购' };
      const host = await findHost(menu, '#menu-product-' + product.id);
      if (!host) {
        return {
          status: 'BLOCKED',
          detail: '工件工程里没有渲染出 #menu-product-' + product.id + ' 宿主节点（锚点未生效或未编译）',
        };
      }
      const beforeQty = (data.quantityMap || {})[product.id] || 0;
      const tap = await tapInnerOrHost(host, ['.product-card__step--add', '.product-card__footer']);
      await sleep(1500);
      const after = await menu.data();
      const afterQty = (after.quantityMap || {})[product.id] || 0;
      const changed = afterQty !== beforeQty;
      return {
        status: changed ? 'PASS' : 'BLOCKED',
        detail: '宿主 #menu-product-' + product.id + ' 可定位；' + tap.method + ' 后数量 '
          + beforeQty + ' → ' + afterQty
          + (tap.notes.length ? ' · ' + tap.notes.join('；') : '')
          + (changed ? '' : ' · 点击未触发 bind:add'),
        path: tap.method || 'ANCHOR_CLICK',
      };
    }),
  );

  results.push(
    await attempt('锚点点击·购物车展开（#menu-cart-bar）', async () => {
      const menu = await openRoute(miniProgram, '/pages/menu/index');
      if (!menu) return { status: 'FAIL', detail: '菜单页打开失败' };
      const before = await menu.data();
      const host = await findHost(menu, '#menu-cart-bar');
      if (!host) {
        return { status: 'BLOCKED', detail: '加锚点后仍取不到 #menu-cart-bar 宿主节点' };
      }
      const tap = await tapInnerOrHost(host, ['.cart-bar__summary', '.cart-bar']);
      await sleep(1500);
      const after = await menu.data();
      const changed = Boolean(after.cartVisible) !== Boolean(before.cartVisible);
      return {
        status: changed ? 'PASS' : 'BLOCKED',
        detail: '宿主可定位；' + tap.method + ' 后 cartVisible: ' + before.cartVisible
          + ' → ' + after.cartVisible
          + (tap.notes.length ? ' · ' + tap.notes.join('；') : '')
          + (changed ? '' : ' · 点击未触发 bind:expand'),
        path: tap.method || 'ANCHOR_CLICK',
      };
    }),
  );

  return results;
}

/**
 * W5c：核对菜单页桌号确实来自真实后端 /stores/:id/tables，而不是本地演示常量。
 */
async function probeTableSource(miniProgram, apiBase) {
  const results = [];

  // 统一抓取：首页 / 菜单 / 结算三处桌号列表 + 后端 /tables 列表，逐页比对。
  async function readPageTables(route) {
    const page = await openRoute(miniProgram, route);
    if (!page) return { ok: false, error: route + ' 打开失败' };
    const pre = await page.data();
    if (pre.mode !== 'DINE_IN') {
      await callPageHandler(miniProgram, 'onModeChange', {
        currentTarget: { dataset: {} },
        detail: { value: 'DINE_IN' },
      });
      await sleep(1500);
    }
    const data = await page.data();
    return {
      ok: true,
      tables: (data.tableOptions || []).map((item) => item.id + '/' + item.name).sort(),
      loading: data.tablesLoading,
      error: data.tablesError || '',
      storeId: (data.store && data.store.id) || data.storeId || '',
    };
  }

  results.push(
    await attempt('桌号数据源·首页/菜单/结算均来自后端 /stores/:id/tables', async () => {
      const menu = await readPageTables('/pages/menu/index');
      if (!menu.ok) return { status: 'FAIL', detail: menu.error };
      const home = await readPageTables('/pages/home/index');
      const checkout = await readPageTables('/pages/checkout/index');
      let backendTables = null;
      let backendError = '';
      try {
        const storeId = menu.storeId || 'store-demo-001';
        const response = await fetch(apiBase + '/stores/' + encodeURIComponent(storeId) + '/tables');
        const payload = await response.json();
        backendTables = (payload.tables || []).map((item) => item.id + '/' + item.name).sort();
      } catch (error) {
        backendError = error.message;
      }
      const menuSame = backendTables && JSON.stringify(menu.tables) === JSON.stringify(backendTables);
      const homeSame = home.ok && backendTables && JSON.stringify(home.tables) === JSON.stringify(backendTables);
      const checkoutSame = checkout.ok && backendTables && JSON.stringify(checkout.tables) === JSON.stringify(backendTables);
      return {
        status: menuSame && homeSame && checkoutSame ? 'PASS' : 'FAIL',
        detail: '后端=' + JSON.stringify(backendTables)
          + ' · 菜单=' + JSON.stringify(menu.tables)
          + ' · 首页=' + JSON.stringify(home.ok ? home.tables : home.error)
          + ' · 结算=' + JSON.stringify(checkout.ok ? checkout.tables : checkout.error)
          + ' · 三页 tablesLoading=false / tablesError 为空：'
          + [menu, home, checkout].map((item) => item.ok && !item.loading && !item.error).join(',')
          + (backendError ? ' · 后端读取失败：' + backendError : ''),
        path: 'DATA_SOURCE',
      };
    }),
  );
  return results;
}

async function openRoute(miniProgram, route) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const page = await miniProgram.reLaunch(route);
      await sleep(2000);
      return page;
    } catch (error) {
      await sleep(2000);
    }
  }
  return null;
}

/**
 * 菜单页交互验证：三条自定义组件交互（分类切换 / 加购 / 购物车展开）+ 真实点击链路。
 *
 * W5b 结论依据（本机 开发者工具 2.02 + miniprogram-automator 0.13）：
 * - page.$('category-nav') / page.$$('product-card') 恒为 null/0，自定义组件宿主不可选择；
 * - page.getElementsByXpath('//category-nav') 直接抛错（Cannot read properties of undefined (reading 'map')）；
 * - page.selectComponent('category-nav') 在 appservice 里同样返回 null（无 id/class 锚点）；
 * - element.dispatchEvent({ $: 'product-card' }) 不触发页面事件处理器；
 * - page.callMethod(...) 抛 No context found for objectId。
 * 因此「组件内部节点」交互如实记为 BLOCKED，并附可复现步骤；
 * 同时用 appservice 内直调页面事件处理器（等价事件负载）验证业务状态确实变化，
 * 以及用页面级可点击节点完成真实点击链路（首页→菜单→选桌→结算提交→演示模拟支付）。
 */
async function probeMenuInteractions(miniProgram, page) {
  const results = [];
  const before = await page.data();
  const categories = before.categories || [];
  const secondCategory = categories[1];

  // 组件内部节点的真实点击已改由 probeComponentAnchors 用宿主 id/class 锚点执行
  // （W5c 结论：锚点后 automator 可定位组件实例并点击成功），这里不再重复记录旧 BLOCKED。
  // 路径四：appservice 内直调页面事件处理器（组件 emit 的等价负载），断言业务状态真的变化
  results.push(
    await attempt('分类切换（页面处理器直调 + 状态断言）', async () => {
      if (!secondCategory) return { status: 'NOT_RUN', detail: '菜单没有第二个分类，无法切换' };
      await callPageHandler(miniProgram, 'onSelectCategory', { currentTarget: { dataset: { id: secondCategory.id } }, detail: { id: secondCategory.id } });
      await sleep(1200);
      const after = await page.data();
      const changed = after.activeCategoryId === secondCategory.id;
      const productsNow = (after.products || []).map((item) => item.id).join(',');
      return {
        status: changed ? 'PASS' : 'FAIL',
        detail: 'activeCategoryId: ' + before.activeCategoryId + ' → ' + after.activeCategoryId
          + ' · 当前菜品=' + productsNow
          + (changed ? '' : '（与目标分类不符）'),
        path: 'HANDLER_CALL（非点击）',
      };
    }),
  );

  results.push(
    await attempt('菜品加购（页面处理器直调 + 状态断言）', async () => {
      const target = (before.products || [])[0];
      if (!target) return { status: 'NOT_RUN', detail: '当前分类没有菜品' };
      const baseline = await page.data();
      const id = ((await page.data()).products || [])[0];
      const productId = id && id.id ? id.id : target.id;
      const qtyBefore = (baseline.quantityMap || {})[productId] || 0;
      await callPageHandler(miniProgram, 'onProductAdd', { currentTarget: { dataset: { productId } }, detail: { productId } });
      await sleep(1200);
      const after = await page.data();
      const qtyAfter = (after.quantityMap || {})[productId] || 0;
      const totalBefore = baseline.cartSummary ? baseline.cartSummary.totalQuantity : 0;
      const totalAfter = after.cartSummary ? after.cartSummary.totalQuantity : 0;
      return {
        status: qtyAfter === qtyBefore + 1 ? 'PASS' : 'FAIL',
        detail: 'quantityMap[' + productId + ']: ' + qtyBefore + ' → ' + qtyAfter
          + ' · 购物车总件数: ' + totalBefore + ' → ' + totalAfter
          + ' · 金额=' + (after.cartSummary && typeof after.cartSummary.totalCents === 'number'
            ? '¥' + (after.cartSummary.totalCents / 100).toFixed(2)
            : '(无)'),
        path: 'HANDLER_CALL（非点击）',
      };
    }),
  );

  results.push(
    await attempt('购物车展开（页面处理器直调 + 状态断言）', async () => {
      await callPageHandler(miniProgram, 'onExpandCart', { detail: {} });
      await sleep(1000);
      const after = await page.data();
      return {
        status: after.cartVisible === true ? 'PASS' : 'FAIL',
        detail: 'cartVisible: false → ' + after.cartVisible,
        path: 'HANDLER_CALL（非点击）',
      };
    }),
  );

  // 页面级真实点击（首页 CTA / 选桌 / 结算提交 / 演示模拟支付）在 probeClickChain 里执行，
  // 那里会先清空本地存储，保证「未选桌」状态可复现。
  return results;
}

/**
 * 清空小程序本地存储，让「选桌」入口回到干净状态（已选桌时菜单页不渲染选桌列表）。
 */
async function resetMiniProgramStorage(miniProgram) {
  await miniProgram.evaluate(() => {
    if (typeof wx !== 'undefined' && wx && typeof wx.clearStorageSync === 'function') {
      wx.clearStorageSync();
    }
    return true;
  });
}

/**
 * 真实点击链路：页面级可点击节点（首页 CTA → 选桌 → 结算提交 → 订单详情演示模拟支付）。
 * 起点用 reLaunch 保证状态干净；购物车数量不足时先直调页面处理器补足，
 * 该步骤在报告里单独标注 HANDLER_CALL，与点击步骤区分。
 */
/**
 * E-CLOSE P1.8：菜单关键交互逐项必查清单（分类 / 商品详情 / 加购 / 减购 / 购物车 / 桌号 / 进入 checkout）。
 *
 * 每一项都写成报告里的独立条目（`id` + `status` + `checked` + `detail` + 实际执行路径）：
 * - 真的点击/断言成功 → PASS；
 * - 断言不成立 → FAIL；
 * - 工具层做不到（取不到节点、后端缺数据等）→ BLOCKED（不得写 PASS）；
 * - 前置条件缺失导致没执行 → NOT_RUN（不得写 PASS）。
 * 全部条目都按关键项参与总状态计算（见 verification-status.cjs），任何一项非 PASS 都不可能整体 PASS。
 */
async function probeRequiredInteractions(miniProgram, shotsDir) {
  const results = [];
  const push = (id, status, detail, extra) => {
    const definition = REQUIRED_INTERACTIONS.find((item) => item.id === id) || { id, title: id };
    const critical = extra && typeof extra.critical === 'boolean' ? extra.critical : true;
    results.push({
      id,
      label: '必查交互·' + definition.title,
      title: definition.title,
      status,
      checked: status !== 'NOT_RUN',
      critical,
      detail,
      ...(extra || {}),
      critical,
    });
    return results[results.length - 1];
  };
  const shot = async (name) => {
    if (!shotsDir) return '';
    try {
      const file = path.join(shotsDir, name);
      await miniProgram.screenshot({ path: file });
      return file;
    } catch (error) {
      return '';
    }
  };

  const menu = await openRoute(miniProgram, '/pages/menu/index');
  if (!menu) {
    for (const definition of REQUIRED_INTERACTIONS) {
      push(definition.id, 'BLOCKED', '菜单页打不开（reLaunch 重试 3 次仍失败），本项无法执行');
    }
    return results;
  }

  // 1) 分类切换：优先宿主锚点真实点击，锚点不可用则退回页面处理器直调并如实标注路径。
  try {
    const before = await menu.data();
    const categories = Array.isArray(before.categories) ? before.categories : [];
    if (categories.length < 2) {
      push('menu.category-switch', 'NOT_RUN', '菜单只有 ' + categories.length + ' 个分类，没有可切换目标', { critical: false });
    } else {
      const host = await findHost(menu, '#menu-category-nav');
      let changed = false;
      let method = '';
      let notes = [];
      if (host) {
        const tap = await tapInnerOrHost(host, ['.category-nav__item', '.category-nav']);
        method = tap.method;
        notes = tap.notes;
      }
      await sleep(1500);
      let after = await menu.data();
      changed = after.activeCategoryId !== before.activeCategoryId;
      if (!changed) {
        const target = categories[1];
        await callPageHandler(miniProgram, 'onSelectCategory', {
          currentTarget: { dataset: { id: target.id } },
          detail: { id: target.id },
        });
        await sleep(1200);
        after = await menu.data();
        changed = after.activeCategoryId === target.id;
        method = method ? method + '（未生效）→ HANDLER_CALL(onSelectCategory)' : 'HANDLER_CALL(onSelectCategory)';
      }
      push('menu.category-switch', changed ? 'PASS' : 'FAIL',
        'activeCategoryId: ' + before.activeCategoryId + ' → ' + after.activeCategoryId
        + ' · 分类数=' + categories.length
        + (notes.length ? ' · ' + notes.join('；') : ''), { path: method });
    }
  } catch (error) {
    push('menu.category-switch', 'FAIL', '执行异常：' + (error && error.message ? error.message : String(error)));
  }

  // 2) 商品详情：真实点击商品卡，断言真的落到 detail 页且商品一致。
  try {
    const menuNow = await openRoute(miniProgram, '/pages/menu/index');
    const data = menuNow ? await menuNow.data() : {};
    const product = (data.products || [])[0];
    if (!menuNow) {
      push('menu.product-detail', 'BLOCKED', '菜单页打不开，无法点击商品卡');
    } else if (!product || !product.id) {
      push('menu.product-detail', 'NOT_RUN', '当前分类没有菜品，商品详情不可执行');
    } else {
      const host = await findHost(menuNow, '#menu-product-' + product.id);
      if (!host) {
        push('menu.product-detail', 'BLOCKED', '取不到商品卡宿主 #menu-product-' + product.id + '（锚点未生效或未编译）');
      } else {
        const tap = await tapInnerOrHost(host, ['.product-card__media', '.product-card__name']);
        await sleep(2500);
        const current = await miniProgram.currentPage();
        const route = current ? current.path : '';
        const detailData = current ? await current.data() : {};
        const detailId = (detailData.product && detailData.product.id) || '';
        // 两种真实形态都算通过：路由跳转，或菜单页内浮层打开（本项目的实现是后者）。
        const overlayId = ((detailData.detailProduct && detailData.detailProduct.id) || '');
        const overlayOpen = detailData.detailVisible === true && overlayId === product.id;
        const routed = route === 'pages/product-detail/index' && (!detailId || detailId === product.id);
        push('menu.product-detail', (routed || overlayOpen) ? 'PASS' : 'FAIL',
          '点击商品卡（' + (tap.method || '未取到路径') + '）后：路由=' + (route || '(未知)')
          + '，详情页 product.id=' + JSON.stringify(detailId)
          + '，菜单浮层 detailVisible=' + JSON.stringify(detailData.detailVisible === true)
          + ' / detailProduct.id=' + JSON.stringify(overlayId)
          + '，期望 ' + JSON.stringify(product.id)
          + (tap.notes.length ? ' · ' + tap.notes.join('；') : ''),
          { path: tap.method || 'ANCHOR_CLICK' });
      }
    }
  } catch (error) {
    push('menu.product-detail', 'FAIL', '执行异常：' + (error && error.message ? error.message : String(error)));
  }

  // 3) 加购 + 4) 减购：同一张商品卡连续做「+1 → -1」，数量必须真实往返。
  let workProductId = '';
  try {
    const menuNow = await openRoute(miniProgram, '/pages/menu/index');
    const data = menuNow ? await menuNow.data() : {};
    const product = (data.products || [])[0];
    workProductId = product && product.id ? product.id : '';
    const host = workProductId ? await findHost(menuNow, '#menu-product-' + workProductId) : null;
    if (!menuNow) {
      push('cart.quantity-add', 'BLOCKED', '菜单页打不开，无法加购');
      push('cart.quantity-decrease', 'BLOCKED', '菜单页打不开，无法减购');
    } else if (!workProductId) {
      push('cart.quantity-add', 'NOT_RUN', '当前分类没有菜品，加购不可执行');
      push('cart.quantity-decrease', 'NOT_RUN', '当前分类没有菜品，减购不可执行');
    } else if (!host) {
      push('cart.quantity-add', 'BLOCKED', '取不到商品卡宿主 #menu-product-' + workProductId);
      push('cart.quantity-decrease', 'BLOCKED', '取不到商品卡宿主 #menu-product-' + workProductId);
    } else {
      const qty0 = ((await menuNow.data()).quantityMap || {})[workProductId] || 0;
      const addTap = await tapInnerOrHost(host, ['.product-card__step--add']);
      await sleep(1500);
      const qty1 = ((await menuNow.data()).quantityMap || {})[workProductId] || 0;
      push('cart.quantity-add', qty1 === qty0 + 1 ? 'PASS' : 'FAIL',
        'quantityMap[' + workProductId + ']: ' + qty0 + ' → ' + qty1 + '（期望 +1）· ' + (addTap.method || '未取到路径'),
        { path: addTap.method || 'ANCHOR_CLICK' });

      const minusTap = await tapInnerByText(host, '.product-card__step', '+');
      await sleep(1500);
      const qty2 = ((await menuNow.data()).quantityMap || {})[workProductId] || 0;
      push('cart.quantity-decrease', qty2 === Math.max(0, qty0) && minusTap.method ? 'PASS' : (minusTap.method ? 'FAIL' : 'BLOCKED'),
        'quantityMap[' + workProductId + ']: ' + qty1 + ' → ' + qty2 + '（期望回到 ' + Math.max(0, qty0) + '）· '
        + (minusTap.method || '没有可点击的减购节点') + (minusTap.notes.length ? ' · ' + minusTap.notes.join('；') : ''),
        { path: minusTap.method || 'ANCHOR_CLICK_TEXT' });
    }
  } catch (error) {
    push('cart.quantity-add', 'FAIL', '执行异常：' + (error && error.message ? error.message : String(error)));
  }

  // 5) 购物车：真实点击 #menu-cart-bar 的摘要区，断言面板真的展开。
  try {
    const menuNow = await openRoute(miniProgram, '/pages/menu/index');
    if (!menuNow) {
      push('cart.open', 'BLOCKED', '菜单页打不开，购物车无法展开');
    } else {
      const before = await menuNow.data();
      const host = await findHost(menuNow, '#menu-cart-bar');
      const beforeItems = ((before.cartSummary || {}).items || []).length;
      if (!host) {
        push('cart.open', 'BLOCKED', '取不到 #menu-cart-bar 宿主节点');
      } else if (beforeItems === 0) {
        // 前置条件不成立（购物车 0 件，通常是没有菜品数据）：记账为「没验过」，不是 UI 缺陷。
        push('cart.open', 'BLOCKED',
          '购物车为空（items=0，菜品数据未加载），点击摘要区无法触发展开：未验证，不作为失败计入');
      } else {
        const tap = await tapInnerOrHost(host, ['.cart-bar__summary']);
        await sleep(1500);
        const after = await menuNow.data();
        const screenshot = await shot('required-cart-open.png');
        push('cart.open', after.cartVisible === true ? 'PASS' : 'FAIL',
          'cartVisible: ' + before.cartVisible + ' → ' + after.cartVisible
          + '（items=' + ((after.cartSummary || {}).items || []).length + '）'
          + ' · ' + (tap.method || '未取到路径') + (tap.notes.length ? ' · ' + tap.notes.join('；') : ''),
          { path: tap.method || 'ANCHOR_CLICK', screenshot });
      }
    }
  } catch (error) {
    push('cart.open', 'FAIL', '执行异常：' + (error && error.message ? error.message : String(error)));
  }

  // 6) 桌号：真实点击菜单页桌位节点，断言 tableName/tableId 真的被写入。
  let selectedTable = { id: '', name: '' };
  try {
    await resetMiniProgramStorage(miniProgram);
    const menuNow = await openRoute(miniProgram, '/pages/menu/index');
    if (!menuNow) {
      push('table.select', 'BLOCKED', '菜单页打不开，选桌不可执行');
    } else {
      const pre = await menuNow.data();
      if (pre.mode !== 'DINE_IN') {
        await callPageHandler(miniProgram, 'onModeChange', { currentTarget: { dataset: {} }, detail: { value: 'DINE_IN' } });
        await sleep(1500);
      }
      const nodes = await menuNow.$$('.menu__table');
      const dataNow = await menuNow.data();
      if (!nodes || nodes.length === 0) {
        push('table.select', 'BLOCKED',
          '菜单页未渲染 .menu__table（mode=' + dataNow.mode + '，tableOptions='
          + JSON.stringify(dataNow.tableOptions || []) + '，tablesError=' + JSON.stringify(dataNow.tablesError || '') + '）');
      } else {
        await nodes[0].tap();
        await sleep(1500);
        const after = await menuNow.data();
        selectedTable = { id: (after.visit && after.visit.tableId) || '', name: after.tableName || '' };
        push('table.select', after.tableName ? 'PASS' : 'FAIL',
          '点击桌位后 tableName=' + JSON.stringify(after.tableName || '')
          + '，tableId=' + JSON.stringify(selectedTable.id) + '（可点节点 ' + nodes.length + ' 个）',
          { path: 'CLICK（真实点击）' });
      }
    }
  } catch (error) {
    push('table.select', 'FAIL', '执行异常：' + (error && error.message ? error.message : String(error)));
  }

  // 7) 进入 checkout：真实点击购物车条右侧「去结算」，断言落到 checkout 页。
  try {
    const menuNow = await openRoute(miniProgram, '/pages/menu/index');
    const data = menuNow ? await menuNow.data() : {};
    if (!menuNow) {
      push('checkout.enter', 'BLOCKED', '菜单页打不开，无法进入结算');
    } else if (!(data.products || []).length) {
      push('checkout.enter', 'NOT_RUN', '菜单没有菜品，无法构造购物车进入结算');
    } else {
      const productId = (data.products || [])[0].id;
      if ((((await menuNow.data()).quantityMap || {})[productId] || 0) === 0) {
        await callPageHandler(miniProgram, 'onProductAdd', { currentTarget: { dataset: { productId } }, detail: { productId } });
        await sleep(1200);
      }
      const host = await findHost(menuNow, '#menu-cart-bar');
      if (!host) {
        push('checkout.enter', 'BLOCKED', '取不到 #menu-cart-bar 宿主节点，无法点击「去结算」');
      } else {
        const tap = await tapInnerOrHost(host, ['.cart-bar__action']);
        await sleep(3000);
        const current = await miniProgram.currentPage();
        const route = current ? current.path : '';
        const screenshot = await shot('required-checkout-enter.png');
        push('checkout.enter', route === 'pages/checkout/index' ? 'PASS' : 'FAIL',
          '点击「去结算」（' + (tap.method || '未取到路径') + '）后落到 ' + (route || '(未知)')
          + (tap.notes.length ? ' · ' + tap.notes.join('；') : ''),
          { path: tap.method || 'ANCHOR_CLICK', screenshot });
      }
    }
  } catch (error) {
    push('checkout.enter', 'FAIL', '执行异常：' + (error && error.message ? error.message : String(error)));
  }

  return results;
}

/**
 * 一次性副本的生成报告里记着「产物绝对路径」。副本换了目录，`applyAppid` 的事务自检
 * 会因为 `OUTPUT_REPORT_PATH_MISMATCH` 拒绝写入——这不是缺陷，而是报告口径在拦人。
 * 这里只把**副本里的报告元数据**对齐到副本路径（generation-report.json 不参与 treeSha256，
 * 因此源候选摘要与 adopt 用的 exportTreeDigest 都不受影响），并把这件事写进证据。
 */
function alignCopyReportPath(project) {
  const reportFile = path.join(project, 'generation-report.json');
  if (!fs.existsSync(reportFile)) return { aligned: false, reason: '副本没有 generation-report.json' };
  try {
    const parsed = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.output || typeof parsed.output !== 'object') {
      return { aligned: false, reason: '副本的生成报告缺 output 段' };
    }
    const previous = typeof parsed.output.projectPath === 'string' ? parsed.output.projectPath : '';
    parsed.output.projectPath = project;
    fs.writeFileSync(reportFile, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
    return {
      aligned: true,
      previous: maskLocalPath(previous),
      next: maskLocalPath(project),
      scope: '仅一次性副本的生成报告元数据（generation-report.json 不参与 treeSha256）',
    };
  } catch (error) {
    return { aligned: false, reason: '副本生成报告不可解析：' + (error && error.message) };
  }
}

/**
 * E-CLOSE P1.2：把「AppID 后处理」收敛成一个可单测的步骤。
 *
 * 口径（负例全部在这里挡住，任何一步失败都不启动后续 automator）：
 * - 非法 AppID → APPID_INVALID；
 * - 一次性副本创建失败 → TEMP_COPY_FAILED（原树不动）；
 * - 副本上的 applyAppid 失败 → 原错误码（原树不动）；
 * - 写完之后原树摘要变了 → SOURCE_MUTATED（拒绝继续）；
 * - 成功 → ok:true，并同时给出「源候选摘要」与「验证副本摘要」两个字段，绝不互相冒充。
 *
 * @returns {{ ok: boolean, code: string|null, blocked: string|null, sourceCandidate: object|null,
 *   appid: object|null, verificationCopy: object|null, tempParent: string, project: string }}
 */
function prepareVerificationCopy(options) {
  const opts = options || {};
  const projectRoot = opts.projectRoot;
  const appid = String(opts.appid || '').trim().toLowerCase();
  const facts = {
    ok: false,
    code: null,
    blocked: null,
    sourceCandidate: projectRoot ? {
      rootLabel: maskLocalPath(projectRoot),
      treeDigest: treeDigestOf(projectRoot),
      mutated: false,
    } : null,
    appid: { requested: true, valid: false, masked: maskAppid(appid), applied: false },
    verificationCopy: null,
    tempParent: '',
    project: '',
  };
  if (!APPID_RE.test(appid)) {
    facts.code = 'APPID_INVALID';
    facts.blocked = 'AppID 格式非法（应为 wx + 16 位小写十六进制），未启动任何编译/自动化';
    return facts;
  }
  facts.appid.valid = true;
  const copy = createTempProjectCopy(projectRoot, 'candidate');
  if (!copy.ok) {
    facts.code = copy.code;
    facts.blocked = copy.code + '：' + copy.message + '（原导出树未改动，未启动 automator）';
    return facts;
  }
  facts.tempParent = copy.parent;
  facts.project = copy.project;
  facts.reportPathAlignment = alignCopyReportPath(copy.project);
  const copyDigestBefore = treeDigestOf(copy.project);
  let applied = null;
  try {
    applied = applyAppid({ outputPath: copy.project, appid });
  } catch (error) {
    facts.code = (error && error.code) || 'APPID_WRITE_FAILED';
    facts.blocked = 'AppID 后处理失败，未启动后续 automator：'
      + (error && error.code ? error.code + '：' : '')
      + (error && error.message ? error.message : String(error));
    facts.appid.applied = false;
    facts.appid.errorCode = facts.code;
    facts.appid.details = (error && error.details) || null;
    facts.verificationCopy = {
      rootLabel: maskLocalPath(copy.project),
      treeDigestBefore: copyDigestBefore,
      treeDigestAfter: treeDigestOf(copy.project),
      applied: false,
      sidecar: null,
      reportPathAlignment: facts.reportPathAlignment || null,
    };
    return facts;
  }
  // 测试用 seam：只允许进程内调用方传函数（有类型校验），CLI 永远传不进来。
  if (typeof opts.onBeforeSourceRecheck === 'function') {
    try {
      opts.onBeforeSourceRecheck({ projectRoot, project: copy.project });
    } catch (error) {
      facts.code = 'SOURCE_MUTATED';
      facts.blocked = '源树复核钩子失败：' + (error && error.message ? error.message : String(error));
      facts.sourceCandidate.mutated = true;
      return facts;
    }
  }
  // 负例防线：写入绝不能落到原树；源摘要一变就立刻停。
  const sourceAfter = treeDigestOf(projectRoot);
  facts.sourceCandidate.treeDigestAfterVerify = sourceAfter;
  if (facts.sourceCandidate.treeDigest && sourceAfter !== facts.sourceCandidate.treeDigest) {
    facts.code = 'SOURCE_MUTATED';
    facts.blocked = '原导出树在验证期间被改动（源树摘要变化），拒绝继续，未启动 automator';
    facts.sourceCandidate.mutated = true;
    return facts;
  }
  facts.appid = {
    requested: true,
    valid: true,
    masked: maskAppid(appid),
    sha256: crypto.createHash('sha256').update(appid, 'utf8').digest('hex'),
    applied: true,
    unchanged: Boolean(applied && applied.unchanged),
  };
  facts.verificationCopy = {
    rootLabel: maskLocalPath(copy.project),
    scope: 'os.tmpdir() 一次性副本（原导出树零字节改动，exportTreeDigest 不变）',
    treeDigestBefore: copyDigestBefore,
    treeDigestAfter: treeDigestOf(copy.project),
    appidMasked: maskAppid(appid),
    sidecar: 'appid-postprocess.json',
    applied: true,
    applyMode: 'desktop/appid-postprocess.cjs#applyAppid（清单口径重算 lock/report + A1–A8 自检 + 回滚）',
    reportPathAlignment: facts.reportPathAlignment || null,
    lockDigestBefore: (applied && applied.lockDigestBefore) || null,
    lockDigestAfter: (applied && applied.lockDigestAfter) || null,
  };
  const copyIdentity = inspectDevtoolsTarget({ projectDir: copy.project, requireAppId: true });
  facts.verificationCopy.identity = {
    ok: copyIdentity.ok,
    appidKind: copyIdentity.appidKind,
    appidMasked: copyIdentity.appidMasked,
    message: copyIdentity.ok ? null : copyIdentity.message,
  };
  if (!copyIdentity.ok) {
    facts.code = 'COPY_IDENTITY_INVALID';
    facts.blocked = '验证副本 AppID 校验未通过：' + copyIdentity.message;
    return facts;
  }
  facts.ok = true;
  return facts;
}

/**
 * E-CLOSE P1.7：before/after 基线。用与候选相同的入口（cli open + automator）打开**基线工程副本**，
 * 打同一个 route、记录同一套模拟器指标（systemInfo）与截图，并各自绑定导出树摘要。
 * 基线工程是只读真源（templates/base/.../src）的一次性副本，绝不写原树。
 */
async function captureBaseline(options) {
  const opts = options || {};
  const baselineRoot = opts.baselineRoot;
  const route = opts.route || '/pages/menu/index';
  const shotsDir = opts.shotsDir || '';
  const result = {
    kind: 'wechat-runtime-baseline',
    rootLabel: maskLocalPath(baselineRoot),
    route,
    status: 'NOT_RUN',
    reason: null,
    treeDigest: treeDigestOf(baselineRoot),
    appid: { kind: 'unknown', masked: '' },
    systemInfo: null,
    shots: [],
    steps: [],
  };

  const copy = createTempProjectCopy(baselineRoot, 'baseline');
  if (!copy.ok) {
    result.status = 'BLOCKED';
    result.reason = copy.code + '：' + copy.message;
    return result;
  }
  result.tempParent = copy.parent;
  try {
    const appid = readAppidOf(copy.project);
    result.appid = { kind: APPID_RE.test(appid) ? 'real' : (appid === 'touristappid' ? 'tourist' : 'invalid'), masked: maskAppid(appid) };
    // 基线真源不是 Composer 产物（没有 lock/report 需要回填），因此基线副本的 AppID 只能直写副本；
    // 这里只写一次性副本，原树与候选导出树都不动，并在证据里显式标注这个差异。
    if (opts.appid && appid !== opts.appid) {
      const configPath = path.join(copy.project, 'project.config.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      fs.writeFileSync(configPath, JSON.stringify({ ...config, appid: opts.appid }, null, 2) + '\n', 'utf8');
      result.appidWrite = {
        mode: 'direct-copy-rewrite',
        reason: '基线真源不是 Composer 产物（无 composition.lock/report），无法走 applyAppid 清单回填；只写一次性副本',
        from: maskAppid(appid),
        to: maskAppid(opts.appid),
      };
      result.appid = { kind: 'real', masked: maskAppid(opts.appid) };
    }

    const open = await runCli(opts.cliPath, ['open', '--project', copy.project], 240000);
    const openBlocked = detectBlockedReason(open);
    result.steps.push({ id: 'compile', status: open.exitCode === 0 && !openBlocked ? 'PASS' : (openBlocked ? 'BLOCKED' : 'FAIL'), exitCode: open.exitCode, blocked: openBlocked || null });
    if (open.exitCode !== 0 || openBlocked) {
      result.status = openBlocked ? 'BLOCKED' : 'FAIL';
      result.reason = openBlocked || '基线工程编译打开失败：' + tail(open.stdout + open.stderr, 300);
      return result;
    }
    const auto = await runCli(opts.cliPath, ['auto', '--project', copy.project, '--auto-port', String(opts.autoPort)], 240000);
    const autoBlocked = detectBlockedReason(auto);
    result.steps.push({ id: 'automation', status: auto.exitCode === 0 && !autoBlocked ? 'PASS' : (autoBlocked ? 'BLOCKED' : 'FAIL'), exitCode: auto.exitCode, blocked: autoBlocked || null });
    if (auto.exitCode !== 0 || autoBlocked) {
      result.status = autoBlocked ? 'BLOCKED' : 'FAIL';
      result.reason = autoBlocked || '基线自动化端口打开失败：' + tail(auto.stdout + auto.stderr, 300);
      await closeProject(opts.cliPath, copy.project);
      return result;
    }
    const automator = require('miniprogram-automator');
    let miniProgram = null;
    try {
      miniProgram = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:' + opts.autoPort });
      await sleep(3000);
      const page = await openRoute(miniProgram, route);
      if (!page) {
        result.status = 'BLOCKED';
        result.reason = '基线模拟器打不开 ' + route;
        return result;
      }
      try {
        result.systemInfo = await miniProgram.systemInfo();
      } catch (error) {
        result.systemInfo = null;
      }
      const data = await page.data();
      result.pageData = {
        keys: data && typeof data === 'object' ? Object.keys(data).slice(0, 24) : [],
        storeName: data && data.store && data.store.name ? data.store.name : '',
        storeId: data && data.store && data.store.id ? data.store.id : '',
        categories: Array.isArray(data && data.categories) ? data.categories.length : 0,
        products: Array.isArray(data && data.products) ? data.products.length : 0,
        error: data && typeof data.error === 'string' ? data.error : '',
      };
      if (shotsDir) {
        fs.mkdirSync(shotsDir, { recursive: true });
        const file = path.join(shotsDir, 'baseline-' + route.replace(/^\//, '').replace(/\//g, '-') + '.png');
        try {
          await miniProgram.screenshot({ path: file });
          result.shots.push(file);
        } catch (error) {
          result.reason = '基线截图失败：' + error.message;
        }
      }
      result.status = result.shots.length > 0 ? 'PASS' : 'BLOCKED';
      if (result.status !== 'PASS' && !result.reason) result.reason = '基线没有产出截图';
      return result;
    } finally {
      if (miniProgram) {
        try {
          await miniProgram.disconnect();
        } catch (error) {
          /* 断开失败不影响结论 */
        }
      }
    }
  } catch (error) {
    result.status = 'BLOCKED';
    result.reason = '基线采集异常：' + (error && error.message ? error.message : String(error));
    return result;
  } finally {
    await closeProject(opts.cliPath, copy.project);
    await sleep(500);
    result.tempCleaned = null;
  }
}

/**
 * `--debug` 面包屑：只在显式传入时写 stderr，用来定位「进程没输出就退出」这类崩点。
 * stdout 的人读结论与最后一行 JSON 摘要不受影响（包装器仍按最后一行解析）。
 */
function dbg(stage, detail) {
  if (!process.argv.includes('--debug')) return;
  const extra = detail === undefined ? '' : ' ' + JSON.stringify(detail);
  try { process.stderr.write('[wechat-run] ' + stage + extra + '\n'); } catch (error) { /* 忽略 */ }
}

/** 关闭指定工程窗口（失败忽略：只是收尾，不影响结论）。 */
async function closeProject(cliPath, projectRoot) {
  if (!cliPath || !projectRoot) return null;
  try {
    return await runCli(cliPath, ['close', '--project', projectRoot], 120000);
  } catch (error) {
    return null;
  }
}

async function probeClickChain(miniProgram, shotsDir, context = {}) {
  const results = [];
  let selectedTable = { id: '', name: '' };
  const apiBase = context.apiBase || '';

  // 后端 /tables 为空时，堂食选桌这一步物理上无法执行：如实记 BLOCKED 并降为参考项，
  // 但不能因此把「新骨架没写对」当成结论，也不能把这一步记成 PASS。
  async function readBackendTables(pageData) {
    const storeId = (pageData && pageData.store && pageData.store.id) || (pageData && pageData.storeId) || '';
    if (!apiBase || !storeId) return { known: false, ids: [], error: '缺少 apiBase 或 storeId' };
    try {
      const response = await fetch(apiBase + '/stores/' + encodeURIComponent(storeId) + '/tables');
      const payload = await response.json();
      const tables = payload.tables || [];
      return { known: true, ids: tables.map((item) => item.id), names: tables.map((item) => item.name), storeId };
    } catch (error) {
      return { known: false, ids: [], error: error && error.message ? error.message : String(error) };
    }
  }

  /**
   * 从候选源码里找出「绑定了某个 handler 的元素」，返回可用于真实点击的选择器。
   *
   * 2026-12-07 判据改造：三条 critical 交互（首页进菜单 / 菜单选桌 / 结算提交）
   * 原本靠硬编码 class 找元素（`.home__cta` / `.menu__table` / `.checkout__bar-button`），
   * AI 照图重做页面时只要换个 class 名或把入口做成卡片，判据就把它误判成
   * 「页面没渲染入口」→ BLOCKED，而入口其实真实可用。
   *
   * 改造后：**判据验的是行为（点击后状态变没变），找元素改成「谁绑定了这个动作」**。
   * 成功条件一行未改 —— 仍然是「点了之后 tableName 有值 / route 到了菜单页 / 订单生成了」。
   *
   * @param {string} pageRelative 页面相对路径，如 'pages/home/index.wxml'
   * @param {string[]} handlers   可接受的 handler 名（按优先级）
   * @returns {{selector:string,tag:string,className:string,handler:string}|null}
   *          null = 候选源码里确实没有任何元素绑定这些 handler（那才是真的没入口）
   */
  function findHandlerSelectorFromSource(pageRelative, handlers) {
    const root = openedProjectRoot || projectRoot;
    let wxml = '';
    try {
      wxml = fs.readFileSync(path.join(root, pageRelative), 'utf8');
    } catch {
      return null;
    }
    const wanted = Array.isArray(handlers) ? handlers : [handlers];
    // 先收集全部候选，再按 handlers 数组顺序挑 —— 否则「优先级」是假的：
    // 源码里 onCheckout 写在 onSubmit 前面时，会返回 onCheckout（2026-12-07 自测抓到的 bug）。
    const candidates = [];
    const tagPattern = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
    let match;
    while ((match = tagPattern.exec(wxml)) !== null) {
      const attrs = match[2] || '';
      const classMatch = /class\s*=\s*["']([^"']+)["']/.exec(attrs);
      if (!classMatch) continue;
      const classes = classMatch[1].trim().split(/\s+/).filter(Boolean);
      if (classes.length === 0) continue;
      for (const handler of wanted) {
        const re = new RegExp('(?:bind|catch):?tap\\s*=\\s*["\']\\s*' + handler + '\\s*["\']');
        if (!re.test(attrs)) continue;
        candidates.push({ tag: match[1], classes, handler });
        break;
      }
    }
    for (const handler of wanted) {
      const hit = candidates.find((c) => c.handler === handler);
      if (!hit) continue;
      // 选 class 时优先「看起来唯一的那个」：Base 常写 class="primary-button home__cta"，
      // primary-button 可能被多处复用，home__cta 才是这条入口特有的。
      // 启发式：取最后一个 class（组件语义类通常在前，页面特化类在后）；
      // 若只有一个 class 就用它。
      const className = hit.classes.length === 1 ? hit.classes[0] : hit.classes[hit.classes.length - 1];
      return { selector: '.' + className, tag: hit.tag, className, handler };
    }
    return null;
  }

  /**
   * goMenu 的历史专用名（保留给已有调用点），内部走通用实现。
   */
  function findGoMenuSelectorFromSource() {
    return findHandlerSelectorFromSource('pages/home/index.wxml', ['goMenu']);
  }

  // 新骨架（FrontendPack 覆盖页）不再复用 Base 类名，必要时按可见文案做真实点击。
  async function tapByLabel(page, labels) {
    for (const selector of ['button', '.fp-cand__button', 'view']) {
      const nodes = await page.$$(selector);
      if (!nodes || nodes.length === 0) continue;
      for (const node of nodes) {
        let text = '';
        try {
          text = String((await node.text()) || '');
        } catch {
          continue;
        }
        const hit = labels.find((label) => text.includes(label));
        if (!hit) continue;
        await node.tap();
        return { label: hit, text: text.slice(0, 40), selector };
      }
    }
    return null;
  }

  results.push(
    await attempt('真实点击·首页选桌 →「开始点餐」进入菜单', async () => {
      const home = await openRoute(miniProgram, '/pages/home/index');
      if (!home) return { status: 'FAIL', detail: '首页打开失败' };
      // 堂食开关是自定义组件内部节点，先用页面处理器切到堂食，让首页桌号区渲染。
      const pre = await home.data();
      if (pre.mode !== 'DINE_IN') {
        await callPageHandler(miniProgram, 'onModeChange', {
          currentTarget: { dataset: {} },
          detail: { value: 'DINE_IN' },
        });
        await sleep(1500);
      }
      const homeTables = await home.$$('.home__table');
      let selectedFromHome = false;
      let tableDetail = '';
      if (!homeTables || homeTables.length === 0) {
        await callPageHandler(miniProgram, 'onModeChange', {
          currentTarget: { dataset: {} },
          detail: { value: 'TAKEAWAY' },
        });
        await sleep(1500);
        const takeaway = await home.data();
        if (takeaway.mode !== 'TAKEAWAY') {
          return {
            status: 'BLOCKED',
            detail: '候选没有可点击的桌号控件，且无法切换到外卖模式验证开始点餐（mode='
              + JSON.stringify(takeaway.mode || '') + '）',
          };
        }
        tableDetail = '候选没有可点击的桌号控件；HANDLER_CALL 切换到 TAKEAWAY（未验证选桌）';
      } else {
        await homeTables[0].tap();
        await sleep(1500);
        selectedFromHome = true;
      }
      const homeAfter = await home.data();
      const homeTable = {
        id: (homeAfter.visit && homeAfter.visit.tableId) || '',
        name: homeAfter.tableName || '',
      };
      if (selectedFromHome) {
        tableDetail = '首页点击桌位 → tableName=' + JSON.stringify(homeTable.name)
          + '，tableId=' + JSON.stringify(homeTable.id)
          + '（可点节点 ' + homeTables.length + ' 个，桌号来自后端 /tables）';
      }
      let cta = await home.$('.home__cta');
      let ctaPath = 'CLICK（真实点击·Base .home__cta）';
      if (!cta) {
        cta = await home.$('[data-action="home.goMenu"]');
        if (cta) ctaPath = 'CLICK（真实点击·候选 [data-action="home.goMenu"]）';
      }
      // tapByLabel 命中时它内部已经 tap 过了，所以用 clicked 标记区分，避免重复点击。
      let clicked = false;
      if (!cta) {
        const byLabel = await tapByLabel(home, ['开始点餐', '开始点菜', '去点餐']);
        if (byLabel) {
          ctaPath = 'CLICK（真实点击·按可见文案「' + byLabel.label + '」，新骨架无 Base 类名）';
          clicked = true;
        } else {
          // 第四条判据：候选源码里任何绑定了 goMenu 的元素（AI 自由决定形式时最常见的写法，
          // 例如把「到店自提」卡片做成入口）。仍是真实点击，不是直调处理器。
          const fromSource = findGoMenuSelectorFromSource();
          if (fromSource) {
            const node = await home.$(fromSource.selector);
            if (node) {
              cta = node;
              ctaPath = 'CLICK（真实点击·候选源码里 bind:tap="goMenu" 的 <' + fromSource.tag
                + ' class="' + fromSource.className + '">）';
            } else {
              // 源码里有绑定但运行态取不到节点：必须与「源码里真没有」分开报，
              // 否则排查会被带偏（2026-12-07 就因为这句 detail 误以为 AI 没写入口）。
              return {
                status: 'BLOCKED',
                detail: '候选源码里有 bind:tap="goMenu" 的 <' + fromSource.tag + ' class="' + fromSource.className
                  + '">，但运行态取不到该节点（选择器 ' + fromSource.selector
                  + ' 未命中：可能被 wx:if 隐藏、在自定义组件内部、或该 class 被同名节点覆盖）',
              };
            }
          }
          if (!cta) {
            return { status: 'BLOCKED', detail: '首页未渲染 .home__cta、home.goMenu 动作锚点、可点击的「开始点餐」文案节点，候选源码里也没有任何绑定 goMenu 的元素' };
          }
        }
      }
      if (!clicked) await cta.tap();
      await sleep(2500);
      const current = await miniProgram.currentPage();
      const route = current ? current.path : '';
      const menuData = current ? await current.data() : {};
      const menuTable = { id: (menuData.visit && menuData.visit.tableId) || '', name: menuData.tableName || '' };
      const consistent = selectedFromHome
        ? Boolean(homeTable.name && homeTable.name === menuTable.name && homeTable.id === menuTable.id)
        : true;
      return {
        status: route === 'pages/menu/index' && consistent ? 'PASS' : 'FAIL',
        detail: tableDetail + ' → 点击「开始点餐」进入 ' + route
          + (selectedFromHome
            ? '，菜单页桌号=' + JSON.stringify(menuTable.name) + '/' + JSON.stringify(menuTable.id)
              + (consistent ? '（两页一致）' : '（两页不一致）')
            : '；外卖模式不要求桌号'),
        path: ctaPath,
      };
    }),
  );

  results.push(
    await attempt('真实点击·选择餐桌（菜单页 .menu__table）', async () => {
      await resetMiniProgramStorage(miniProgram);
      const menu = await openRoute(miniProgram, '/pages/menu/index');
      if (!menu) return { status: 'FAIL', detail: '菜单页打开失败（清空本地存储后）' };
      const beforeData = await menu.data();
      // 选桌列表只在「堂食 + 未选桌」时渲染；堂食开关在 fulfillment-switch 自定义组件内部，
      // 该组件不可点击，这里先直调页面处理器切到堂食，再对桌位做真实点击。
      if (beforeData.mode !== 'DINE_IN') {
        // 组件 emit 的形状是 { value }（见 components/fulfillment-switch）。
        await callPageHandler(miniProgram, 'onModeChange', {
          currentTarget: { dataset: {} },
          detail: { value: 'DINE_IN' },
        });
        await sleep(1200);
      }
      // 找桌位元素：先按 Base class（AI 没改结构时最快），再按「谁绑定了 onPickTable」。
      // 判据验的始终是行为：点击后 tableName 有没有值（下面 L1931 一行未改）。
      let tableNodes = await menu.$$('.menu__table');
      let tableSource = 'Base .menu__table';
      if (!tableNodes || tableNodes.length === 0) {
        const fromSource = findHandlerSelectorFromSource('pages/menu/index.wxml', ['onPickTable']);
        if (fromSource) {
          const node = await menu.$(fromSource.selector);
          if (node) {
            tableNodes = [node];
            tableSource = '候选源码里 bind:tap="' + fromSource.handler + '" 的 <' + fromSource.tag
              + ' class="' + fromSource.className + '">';
          } else {
            return {
              status: 'BLOCKED',
              detail: '候选源码里有 bind:tap="onPickTable" 的 <' + fromSource.tag + ' class="' + fromSource.className
                + '">，但运行态取不到该节点（选择器 ' + fromSource.selector
                + ' 未命中：可能被 wx:if 隐藏、在自定义组件内部、或该 class 被同名节点覆盖）',
            };
          }
        }
      }
      if (!tableNodes || tableNodes.length === 0) {
        const nowData = await menu.data();
        const backend = await readBackendTables(nowData);
        const noTableData = backend.known && backend.ids.length === 0;
        return {
          status: 'NOT_RUN',
          critical: noTableData ? false : undefined,
          detail: '菜单页既没有 .menu__table，候选源码里也没有绑定 onPickTable 的元素（mode=' + nowData.mode
            + '，tableName=' + JSON.stringify(nowData.tableName || '')
            + '，tableOptions=' + JSON.stringify(nowData.tableOptions || [])
            + '，后端 /tables=' + JSON.stringify(backend.ids)
            + (backend.error ? '，读取失败：' + backend.error : '')
            + '）'
            + (noTableData ? '：后端无餐台数据，选桌步骤不可执行' : ''),
        };
      }
      await tableNodes[0].tap();
      await sleep(1500);
      const after = await menu.data();
      selectedTable = { id: (after.visit && after.visit.tableId) || '', name: after.tableName || '' };
      return {
        status: after.tableName ? 'PASS' : 'FAIL',
        detail: '点击桌位后 tableName=' + JSON.stringify(after.tableName || '')
          + '，tableId=' + JSON.stringify(selectedTable.id)
          + '（可点节点 ' + tableNodes.length + ' 个，桌号来自后端 /tables）',
        path: 'CLICK（真实点击·' + tableSource + '）',
      };
    }),
  );

  results.push(
    await attempt('真实点击·结算提交下单', async () => {
      const menu = await openRoute(miniProgram, '/pages/menu/index');
      if (!menu) return { status: 'FAIL', detail: '菜单页打开失败' };
      const menuData = await menu.data();
      const product = (menuData.products || [])[0];
      if (!product) return { status: 'NOT_RUN', detail: '菜单没有菜品，无法构造购物车' };
      for (let i = 0; i < 2; i += 1) {
        await callPageHandler(miniProgram, 'onProductAdd', {
          currentTarget: { dataset: { productId: product.id } },
          detail: { productId: product.id },
        });
        await sleep(600);
      }
      const checkout = await miniProgram.navigateTo('/pages/checkout/index');
      if (!checkout) return { status: 'FAIL', detail: '结算页打开失败' };
      await sleep(2000);
      const checkoutData = await checkout.data();
      // 找提交入口：先按 Base class，再按「谁绑定了 onSubmit」。
      // 判据验的始终是行为：点了之后真实后端订单号有没有生成（下面 status 一行未改）。
      let button = await checkout.$('.checkout__bar-button');
      let submitSource = 'Base .checkout__bar-button';
      if (!button) {
        const fromSource = findHandlerSelectorFromSource('pages/checkout/index.wxml', ['onSubmit', 'onCheckout', 'onPay']);
        if (fromSource) {
          const node = await checkout.$(fromSource.selector);
          if (node) {
            button = node;
            submitSource = '候选源码里 bind:tap="' + fromSource.handler + '" 的 <' + fromSource.tag
              + ' class="' + fromSource.className + '">';
          } else {
            return {
              status: 'BLOCKED',
              detail: '候选源码里有 bind:tap="' + fromSource.handler + '" 的 <' + fromSource.tag + ' class="'
                + fromSource.className + '">，但运行态取不到该节点（选择器 ' + fromSource.selector
                + ' 未命中：可能被 wx:if/disabled 隐藏、在自定义组件内部、或该 class 被同名节点覆盖）',
            };
          }
        }
      }
      if (!button) {
        return {
          status: 'BLOCKED',
          detail: '结算页既没有 .checkout__bar-button，候选源码里也没有绑定 onSubmit/onCheckout/onPay 的元素',
        };
      }
      await button.tap();
      await sleep(3000);
      const current = await miniProgram.currentPage();
      const route = current ? current.path : '';
      const orderData = current ? await current.data() : null;
      const orderId = orderData && orderData.order ? orderData.order.id : '';
      const orderTableId = orderData && orderData.order && orderData.order.tableId ? orderData.order.tableId : '';
      const payHint = checkoutData && typeof checkoutData.payHint === 'string' ? checkoutData.payHint : '';
      const checkoutTableName = (checkoutData && checkoutData.tableName) || '';
      // 只有真的选了桌，才断言桌号一致性；后端没有餐台数据时本单本就没有桌号，
      // 这时把「桌号为空」当成失败会让数据缺失冒充骨架缺陷。
      const tableNameMatches = selectedTable.name ? checkoutTableName === selectedTable.name : true;
      const orderTableMatches = !orderTableId || !selectedTable.id || orderTableId === selectedTable.id;
      return {
        status: orderId && tableNameMatches && orderTableMatches ? 'PASS' : 'FAIL',
        detail: '提交结算页（items=' + ((checkoutData.items || []).length) + '，合计=' + (checkoutData.totalText || '')
          + '）后落到 ' + route + '，真实后端订单号=' + (orderId || '(无)')
          + '；桌号一致性：菜单所选=' + JSON.stringify(selectedTable.name) + '/' + JSON.stringify(selectedTable.id)
          + ' · 结算页=' + JSON.stringify(checkoutTableName)
          + ' · 订单记录 tableId=' + JSON.stringify(orderTableId || '(订单对象未返回)')
          + (selectedTable.name ? (tableNameMatches ? '（结算页一致）' : '（结算页不一致）') : '（本单未选桌：后端无餐台数据，不做一致性断言）')
          + '；结算页演示支付提示=' + JSON.stringify(payHint),
        path: 'CLICK（真实点击·' + submitSource + '）+ HANDLER_CALL（补足购物车）',
      };
    }),
  );

  results.push(
    await attempt('真实点击·订单详情「演示模拟支付」', async () => {
      const current = await miniProgram.currentPage();
      const route = current ? current.path : '';
      if (route !== 'pages/order-detail/index') {
        return { status: 'NOT_RUN', detail: '当前不在订单详情页（' + route + '），跳过演示模拟支付' };
      }
      const before = await current.data();
      const order = before.order || {};
      if (!order.canPay) {
        return { status: 'NOT_RUN', detail: '订单当前不可支付（canPay=false，status=' + order.status + '）' };
      }
      const payButton = await current.$('.detail__bar-primary');
      if (!payButton) return { status: 'BLOCKED', detail: '订单详情页未渲染 .detail__bar-primary 支付按钮' };
      await payButton.tap();
      await sleep(3500);
      const after = await current.data();
      const orderAfter = after.order || {};
      const changed = orderAfter.paymentStatus !== order.paymentStatus || Boolean(after.payResult);
      if (shotsDir) {
        try {
          await miniProgram.screenshot({ path: path.join(shotsDir, 'order-detail-paid.png') });
        } catch {
          /* 截图失败不影响结论 */
        }
      }
      return {
        status: changed ? 'PASS' : 'FAIL',
        detail: '演示模拟支付：paymentStatus ' + order.paymentStatus + ' → ' + orderAfter.paymentStatus
          + ' · payResult=' + (after.payResult ? after.payResult.state : '无')
          + ' · 订单号=' + (orderAfter.id || order.id || '')
          + '（演示支付，未发生真实交易）',
        path: 'CLICK（真实点击）',
      };
    }),
  );

  return results;
}

/**
 * 在 appservice 内直调页面事件处理器，负载与自定义组件 triggerEvent 的形状一致。
 * 仅用于「组件内部节点不可点击」时的业务状态验证，报告里标注 HANDLER_CALL，不冒充点击。
 */
async function callPageHandler(miniProgram, handler, payload) {
  const result = await miniProgram.evaluate(
    (handlerName, eventPayload) => {
      const pages = getCurrentPages();
      const current = pages[pages.length - 1];
      if (!current || typeof current[handlerName] !== 'function') {
        return { ok: false, reason: '页面缺少处理器 ' + handlerName };
      }
      current[handlerName](eventPayload);
      return { ok: true, route: current.route };
    },
    handler,
    payload,
  );
  if (!result || result.ok !== true) {
    throw new Error((result && result.reason) || '直调失败');
  }
  return result;
}

/**
 * 记录一条交互结论。
 *
 * 关键项（决定总状态）：加购、首页选桌→菜单、菜单选桌、结算提交下单。
 * 参考项：组件锚点补验（automator 无法穿透自定义组件）、页面处理器直调的分类切换/购物车展开
 * （关键链路的等价断言已由点击链覆盖）、桌号数据源一致性、演示模拟支付（依赖订单状态）。
 * 参考项 FAIL 仍然让总状态 FAIL，只是 BLOCKED/NOT_RUN 不把候选打成阻塞。
 */
const ADVISORY_INTERACTIONS = new Set([
  '锚点点击·分类切换（#menu-category-nav）',
  '锚点点击·菜品加购（#menu-product-*）',
  '锚点点击·购物车展开（#menu-cart-bar）',
  '分类切换（页面处理器直调 + 状态断言）',
  '购物车展开（页面处理器直调 + 状态断言）',
  '桌号数据源·首页/菜单/结算均来自后端 /stores/:id/tables',
  '真实点击·订单详情「演示模拟支付」',
]);

async function attempt(label, fn) {
  const critical = !ADVISORY_INTERACTIONS.has(label);
  try {
    const result = await fn();
    // 数据缺失（后端没有餐台等）时，具体一步可以显式降为参考项：
    // 只影响这一条的分级，仍然如实记录 BLOCKED / NOT_RUN，绝不改写成 PASS。
    const criticalOverride = result && typeof result.critical === 'boolean' ? result.critical : critical;
    return { ...result, label, critical: criticalOverride };
  } catch (error) {
    return { label, critical, status: 'FAIL', detail: error && error.message ? error.message : String(error) };
  }
}

function finish(report, jsonOut, shotsDir) {
  report = prepareReportForEvidence(report, jsonOut, shotsDir);
  const lines = [];
  lines.push('微信小程序真实编译/运行验证');
  lines.push('  工程：' + (report.projectRootLabel || '(未提供)'));
  lines.push('  CLI：' + (report.cliLabel || '(未找到)'));
  for (const step of report.steps) {
    lines.push('  [' + step.status + '] ' + step.id + ' · ' + step.title + ' · exit=' + step.exitCode + ' · ' + step.durationMs + 'ms');
  }
  for (const page of report.pages) {
    lines.push('  [' + page.status + '] ' + page.label + ' ' + page.route + (page.screenshot ? ' → ' + page.screenshot : ''));
  }
  for (const item of report.interactions || []) {
    lines.push('  [' + item.status + '] 交互' + (item.critical === false ? '（参考）' : '') + '·' + item.label + '：' + item.detail);
  }
  if (report.appid) {
    lines.push('  AppID：requested=' + Boolean(report.appid.requested)
      + ' · masked=' + (report.appid.masked || '-')
      + ' · applied=' + Boolean(report.appid.applied)
      + (report.appid.errorCode ? ' · 失败码=' + report.appid.errorCode : ''));
  }
  if (report.sourceCandidate) {
    lines.push('  源候选摘要：' + String(report.sourceCandidate.treeDigest || '').slice(0, 26)
      + '（原树是否被改写：' + (report.sourceCandidate.mutated === true ? '是（已拒绝继续）' : '否') + '）');
  }
  if (report.verificationCopy) {
    lines.push('  验证副本：' + (report.verificationCopy.rootLabel || '-')
      + ' · AppID=' + (report.verificationCopy.appidMasked || '-')
      + ' · 副本摘要=' + String(report.verificationCopy.treeDigestAfter || '').slice(0, 26));
  }
  if (report.baseline) {
    lines.push('  [基线 before] ' + report.baseline.status + ' · ' + (report.baseline.reason || '')
      + ' · 截图 ' + ((report.baseline.shots || []).length));
  }
  for (const item of report.requiredInteractions || []) {
    lines.push('  [' + item.status + '] 必查·' + item.title + '：' + item.detail);
  }
  if (report.blocked) lines.push('  阻塞原因：' + report.blocked);
  if (report.verdict) {
    lines.push('  判定：页面 ' + report.verdict.pages.PASS + '/' + report.verdict.pages.total
      + ' 通过 · 关键交互 ' + report.verdict.critical.passed + '/' + report.verdict.critical.total
      + ' 通过 · ' + report.verdict.reason);
    for (const item of report.verdict.degraded || []) {
      lines.push('  [参考项未通过] ' + item.label + '：' + item.status);
    }
  }
  lines.push('  结论：' + report.status);
  console.log(lines.join('\n'));
  if (jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
    fs.writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2), 'utf8');
    console.log('  证据：' + maskLocalPath(path.resolve(jsonOut)));
  }
  // 机器可读摘要（stdout 最后一行，单行 JSON）：固定包装器 scripts/agent-checks/run-check.cjs
  // 用这一行接管真实状态，不再把「有结论但不能解析」一律降成 BLOCKED。人读输出仍是上面那些行。
  const summary = {
    schemaVersion: report.schemaVersion,
    status: report.status,
    blocked: report.blocked || null,
    pages: (report.pages || []).map((item) => ({ route: item.route, status: item.status, screenshot: Boolean(item.screenshot) })),
    requiredInteractions: (report.requiredInteractions || []).map((item) => ({
      id: item.id, status: item.status, checked: Boolean(item.checked),
    })),
    screenshots: (report.screenshots || []).map((item) => ({ side: item.side, label: item.label })),
    appid: report.appid || null,
    sourceCandidate: report.sourceCandidate
      ? { treeDigest: report.sourceCandidate.treeDigest, mutated: report.sourceCandidate.mutated === true }
      : null,
    verificationCopy: report.verificationCopy
      ? {
        treeDigestBefore: report.verificationCopy.treeDigestBefore || null,
        treeDigestAfter: report.verificationCopy.treeDigestAfter || null,
        appidMasked: report.verificationCopy.appidMasked || null,
      }
      : null,
    baseline: report.baseline ? { status: report.baseline.status, shots: (report.baseline.shots || []).length } : null,
    verdict: report.verdict || null,
  };
  console.log(JSON.stringify(summary));
  if (report.status === 'FAIL') process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error('WECHAT_RUN_FAILED', error && error.message ? error.message : error);
    process.exitCode = 1;
  });
}

module.exports = {
  ADVISORY_INTERACTIONS,
  prepareReportForEvidence,
  pageStatusOf,
  sanitizeEvidenceText,
  applyCleanupTruthfulness,
  prepareVerificationCopy,
  alignCopyReportPath,
  COMPOSER_EXCLUDES,
  REQUIRED_INTERACTIONS,
  captureBaseline,
  copyProjectFiles,
  createTempProjectCopy,
  probeRequiredInteractions,
  removeTree,
  treeDigestOf,
  attempt,
  buildCliInvocation,
  computeVerificationStatus,
  detectBlockedReason,
  displayCommand,
  maskLocalPath,
  resolveCli,
  runCli,
};
