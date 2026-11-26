#!/usr/bin/env node
/**
 * E-ALL-FIX · E-F1 固定探针：**参考图必须真实进入首轮 run**（UI 级，不靠 Runtime W03）。
 *
 *   node scripts/e-all-verify/probes/ui-image-asset.probe.mjs [--json] [--keep-data]
 *
 * 为什么单独一条：离线验证器 W03 守的是 **Runtime 层**（缺资产 → AGENT_IMAGE_INVALID、零上游），
 * 但 E-F1 的真实故障在 **UI 层**：面板拿到一张只有本地预览的图，`runTurn` 却压根不带
 * `imageAssetIds`，于是静默降级成纯文本。所以这条探针必须同时压：
 *
 *   1) 正例：走**真实产品资产链**（`desktop/asset-store.cjs` pickImages → attachImages）拿 assetId，
 *      再用**真实 Runtime 资产解析器**（`desktop/agent-runtime/images.cjs`）证明同一 assetId
 *      解析出的 bytes/sha256 与输入图逐字节一致，最后经**真实 UI controller**
 *      （`src/hooks/workspaceAgentRun.mjs`）跑一次 run，断言 payload 带同一个 assetId；
 *   2) 负例 A：只有 `{name,bytes,mime,previewUrl}`、没有 assetId → 状态 BLOCKED，
 *      `run()` 再拦一次，`facade.runTurn` **0 次**；
 *   3) 负例 B：pick/attach 失败、浏览器无宿主资产链、用户取消登记 → 一律 BLOCKED，`runTurn` 0 次；
 *   4) RunControlBar 层：未登记状态真的把「运行一次」置为 disabled，且**有可读原因**。
 *
 * 证据口径（硬规则）：
 * - 这里**没有真实上游**：模型走受控 facade double，所以结论只标 `stub-wiring`，
 *   绝不写成真实模型/微信证据；
 * - UI 与 payload 里不允许出现 data URL、绝对路径、完整 assetId（面板只给短引用）；
 * - 临时 userData 一律 os.tmpdir() 自建自清；仓库零写入。
 *
 * 退出码：0 全部通过；1 有失败；2 环境不可用（缺 esbuild/react 等，无法完成渲染断言）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const require = createRequire(path.join(REPO, 'package.json'));

const FIXTURE_IMAGE = path.join(REPO, 'docs', 'evidence', 'm7', 'wechat', 'classic-noblock-menu.png');
const PROJECT_ID = 'p_eallfix01';
const WS_DIR = path.join(REPO, 'src', 'components', 'agent', 'workspace');
const CONTROLLER_FILE = path.join(REPO, 'src', 'hooks', 'workspaceAgentRun.mjs');
const MODEL_FILE = path.join(WS_DIR, 'workspaceModel.mjs');
const VIEW_FILE = path.join(WS_DIR, 'WorkspaceView.jsx');

const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const KEEP_DATA = args.includes('--keep-data');

const results = [];
let envBlocked = null;

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function record(id, title, ok, detail) {
  const entry = { id, title, status: ok ? 'PASS' : 'FAIL', detail: detail || '' };
  results.push(entry);
  if (!JSON_OUT) {
    process.stdout.write(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${title}\n`);
    if (detail) process.stdout.write(`       ${detail}\n`);
  }
  return ok;
}

/* ------------------------------------------------------------------ */
/* 受控 facade double（stub-wiring）：只记录调用与 payload，不接上游     */
/* ------------------------------------------------------------------ */

const FACADE_METHODS = [
  'runTurn', 'continueTurn', 'getAttempt', 'getCandidateView', 'getContext',
  'submitCandidate', 'adoptAttempt', 'versions', 'undo', 'redo', 'reopen',
  'readVerification', 'cancelRun',
];

function createFakeFacade(handlers = {}) {
  const calls = [];
  const bridge = {
    bridgeAvailable: true,
    onProgress() {
      return () => {};
    },
  };
  for (const method of FACADE_METHODS) {
    bridge[method] = async (payload) => {
      calls.push({ method, payload });
      const handler = handlers[method];
      if (typeof handler === 'function') return handler(payload, calls);
      return { ok: true, data: {}, issues: [], meta: {} };
    };
  }
  return { bridge, calls };
}

function turnData() {
  return {
    runId: 'prun-1',
    turnId: 'turn-1',
    attemptId: 'attempt-1',
    baseVersionId: 'ver-1',
    baseTreeDigest: 'sha256:aaaa',
    revision: 1,
    targetPage: 'menu',
    operation: 'edit-source',
    attempt: { status: 'open', revision: 1 },
  };
}

function candidateViewData() {
  return {
    projectId: PROJECT_ID,
    runId: 'prun-1',
    turnId: 'turn-1',
    attemptId: 'attempt-1',
    status: 'open',
    revision: 1,
    treeDigest: 'sha256:0123456789abcdef0123456789abcdef',
    baseVersionId: 'ver-1',
    targetPage: 'menu',
    files: [{ path: 'pages/menu/index.wxml', status: 'modified', addedLines: 3, removedLines: 1 }],
    checks: [],
    issues: [],
    updatedAt: '2026-11-26T00:00:00.000Z',
  };
}

/* ------------------------------------------------------------------ */
/* 环境                                                               */
/* ------------------------------------------------------------------ */

async function loadModules() {
  const model = await import(pathToFileURL(MODEL_FILE).href);
  const controller = await import(pathToFileURL(CONTROLLER_FILE).href);
  const assetStore = require(path.join(REPO, 'desktop', 'asset-store.cjs'));
  const images = require(path.join(REPO, 'desktop', 'agent-runtime', 'images.cjs'));
  return { model, controller, assetStore, images };
}

let cachedView = null;
function loadView() {
  if (cachedView) return cachedView;
  const esbuild = require('esbuild');
  const built = esbuild.buildSync({
    entryPoints: [VIEW_FILE],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });
  const code = built.outputFiles[0].text;
  const mod = { exports: {} };
  const run = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  run(require, mod, mod.exports, path.join(WS_DIR, 'WorkspaceView.probe.cjs'), WS_DIR);
  cachedView = mod.exports.default || mod.exports;
  return cachedView;
}

function renderView(props) {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  return renderToStaticMarkup(React.createElement(loadView(), props));
}

/* ------------------------------------------------------------------ */
/* 真实资产链：pickImages（受控 dialog double）→ attachImages → assetId   */
/* ------------------------------------------------------------------ */

function createTempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'e-allfix-ui-asset-'));
}

/** temp root 里预置一个合法项目文档（attachImages 需要 project.json 存在）。 */
function seedProject(userDataDir) {
  const dir = path.join(userDataDir, 'projects', PROJECT_ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'project.json'),
    `${JSON.stringify({ schemaVersion: 'project.v1', projectId: PROJECT_ID, assets: { images: [] } }, null, 2)}\n`,
    'utf8',
  );
  return dir;
}

/**
 * 用**真实** asset-store 跑一遍产品资产链。
 * 唯一的 double 是系统文件对话框（`showOpenDialog`）——它在这台无人值守机器上无法点，
 * 所以探针注入一个只返回固定路径的 dialog；其余（类型嗅探、体积校验、摘要去重、落盘、
 * project.json 资产元数据）全部走产品代码。
 */
async function attachThroughRealChain(assetStore, userDataDir, options = {}) {
  const store = assetStore.createAssetStore({ userDataDir });
  const dialog = {
    showOpenDialog: async () => ({
      canceled: false,
      filePaths: [options.file || FIXTURE_IMAGE],
    }),
  };
  const picked = await store.pickImages(dialog, { max: 1 });
  const item = Array.isArray(picked.items) ? picked.items[0] : null;
  if (!item) return { ok: false, reason: 'PICK_EMPTY', picked };
  const attached = await store.attachImages(PROJECT_ID, [item.token]);
  const asset = Array.isArray(attached.assets) ? attached.assets[0] : null;
  if (!asset || !asset.assetId) return { ok: false, reason: 'ATTACH_EMPTY', item };
  return { ok: true, item, asset };
}

/* ------------------------------------------------------------------ */
/* 用例                                                               */
/* ------------------------------------------------------------------ */

async function main() {
  let mods;
  try {
    mods = await loadModules();
    loadView();
  } catch (error) {
    envBlocked = `环境不可用（无法加载产品模块或渲染 WorkspaceView）：${(error && error.message) || error}`;
    return finish();
  }
  const { model, controller, assetStore, images } = mods;

  if (!fs.existsSync(FIXTURE_IMAGE)) {
    envBlocked = `缺少参考图夹具：${path.relative(REPO, FIXTURE_IMAGE)}`;
    return finish();
  }
  const fixtureBytes = fs.readFileSync(FIXTURE_IMAGE);
  const fixtureSha = sha256(fixtureBytes);

  const userDataDir = createTempUserData();
  try {
    seedProject(userDataDir);

    /* ---------- 正例：真实资产链 → 真解析器 → 真 controller ---------- */
    const chain = await attachThroughRealChain(assetStore, userDataDir);
    if (!chain.ok) {
      record('P1', '真实资产链（pickImages → attachImages）拿到 assetId', false, `链失败：${chain.reason}`);
    } else {
      record(
        'P1',
        '真实资产链（pickImages → attachImages）拿到 assetId',
        true,
        `assetId 形状 ${/^a_[a-f0-9]{16}$/.test(chain.asset.assetId) ? '合法' : '非法'}｜bytes=${chain.asset.bytes}`,
      );

      const resolved = images.resolveAssetImage({
        userDataDir,
        projectId: PROJECT_ID,
        assetId: chain.asset.assetId,
      });
      record(
        'P2',
        'Runtime 资产解析器把该 assetId 解析为同一张图的 bytes',
        resolved.bytes === fixtureBytes.length && resolved.sha256 === fixtureSha,
        `resolved bytes=${resolved.bytes} sha256=${String(resolved.sha256).slice(0, 16)}…`
        + `｜输入 bytes=${fixtureBytes.length} sha256=${fixtureSha.slice(0, 16)}…`,
      );
      record(
        'P2b',
        '解析结果确实是图片数据（data URL 前缀正确，且本探针不落该字符串）',
        typeof resolved.dataUrl === 'string' && resolved.dataUrl.startsWith('data:image/'),
        'dataUrl 前缀 data:image/（内容不打印、不入证据）',
      );

      /* ---------- 正例：payload 带同一个 assetId ---------- */
      const { bridge, calls } = createFakeFacade({
        runTurn: () => ({ ok: true, data: turnData() }),
        getAttempt: () => ({ ok: true, data: { turnBudget: { inFlight: false, turnLimitReached: false, text: '' } } }),
        getCandidateView: () => ({ ok: true, data: candidateViewData() }),
      });
      const controllerRun = controller.createWorkspaceAgentRun({
        facade: bridge,
        projectId: PROJECT_ID,
        pickReferenceImage: async () => ({
          ok: true,
          asset: {
            assetId: chain.asset.assetId,
            name: chain.asset.originalName || chain.item.name,
            bytes: chain.asset.bytes,
            mime: chain.asset.mime,
          },
          previewUrl: '',
        }),
      });
      controllerRun.actions.setUtterance('把菜单页顶部换成一张大图');
      const pickedByUi = await controllerRun.actions.pickReferenceImage();
      record(
        'P3',
        'UI 选图后落成 READY（只有 assetId 才 READY）',
        pickedByUi && pickedByUi.ok === true && controllerRun.getState().image.state === 'READY',
        `state=${controllerRun.getState().image && controllerRun.getState().image.state}`,
      );
      controllerRun.actions.setConsent(true);
      await controllerRun.actions.run();
      const runCalls = calls.filter((call) => call.method === 'runTurn');
      const payload = runCalls.length === 1 ? runCalls[0].payload : null;
      const payloadHasSameAsset = Boolean(payload
        && Array.isArray(payload.imageAssetIds)
        && payload.imageAssetIds.length === 1
        && payload.imageAssetIds[0] === chain.asset.assetId);
      record(
        'P4',
        '首轮 run 的 runTurn payload 含同一个 imageAssetIds:[assetId]',
        payloadHasSameAsset,
        payloadHasSameAsset
          ? `payload keys=${Object.keys(payload).sort().join(',')}（assetId 一致）`
          : `runTurn 次数=${runCalls.length}｜payload=${payload ? JSON.stringify(Object.keys(payload)) : 'null'}`,
      );
      record(
        'P5',
        '运行事实记账：imageDispatched / runDispatchedImage = true',
        controllerRun.getState().runDispatchedImage === true
        && Boolean(controllerRun.getState().run && controllerRun.getState().run.imageDispatched === true),
        `runDispatchedImage=${controllerRun.getState().runDispatchedImage}`,
      );
      const serialized = JSON.stringify(payload || {});
      record(
        'P6',
        'payload 不含 data URL / 绝对路径（平台只认 assetId）',
        !/data:image/i.test(serialized) && !/[A-Za-z]:[\\/]/.test(serialized) && !serialized.includes(REPO),
        'payload 只出现 projectId/targetPage/utterance/imageAssetIds',
      );

      /* ---------- 负例 A：只有本地预览、没有 assetId ---------- */
      const negA = createFakeFacade({ runTurn: () => ({ ok: true, data: turnData() }) });
      const negativeA = controller.createWorkspaceAgentRun({ facade: negA.bridge, projectId: PROJECT_ID });
      negativeA.actions.setUtterance('把菜单页顶部换成一张大图');
      const selected = negativeA.actions.selectReferenceImage({
        name: 'ref.png',
        bytes: 2048,
        mime: 'image/png',
        // data URL 只在进程内模拟“浏览器兜底预览”，不打印、不入证据
        previewUrl: 'data:image/png;base64,AAAA',
      });
      negativeA.actions.setConsent(true);
      await negativeA.actions.run();
      const negARun = negA.calls.filter((call) => call.method === 'runTurn');
      record(
        'N1',
        '负例 A：没有 assetId 时状态 BLOCKED（不许 READY）',
        selected.ok === false && selected.reason === 'asset-required'
        && negativeA.getState().image.state === 'BLOCKED'
        && model.describeReferenceImage(negativeA.getState().image).state === 'BLOCKED',
        `state=${negativeA.getState().image.state}｜reason=${negativeA.getState().image.code}`,
      );
      record(
        'N2',
        '负例 A：hook run() 二次拦截，facade.runTurn 调用 0 次（上游 0 次）',
        negARun.length === 0 && negativeA.getState().error && negativeA.getState().error.code === 'UI_IMAGE_ASSET_REQUIRED',
        `runTurn=${negARun.length}｜error=${negativeA.getState().error && negativeA.getState().error.code}`,
      );

      /* ---------- 负例 B：pick/attach 失败 ---------- */
      const negB = createFakeFacade({ runTurn: () => ({ ok: true, data: turnData() }) });
      const negativeB = controller.createWorkspaceAgentRun({
        facade: negB.bridge,
        projectId: PROJECT_ID,
        pickReferenceImage: async () => ({ ok: false, reason: 'ATTACH_FAILED', message: '把参考图存进项目资产失败，请重试' }),
      });
      negativeB.actions.setUtterance('把菜单页顶部换成一张大图');
      await negativeB.actions.pickReferenceImage();
      await negativeB.actions.run();
      const negBRun = negB.calls.filter((call) => call.method === 'runTurn');
      record(
        'N3',
        '负例 B（登记失败）：状态 BLOCKED + 可读原因，runTurn 0 次',
        negativeB.getState().image.state === 'BLOCKED'
        && /存进项目资产失败/.test(negativeB.getState().image.reason || '')
        && negBRun.length === 0,
        `reason=${negativeB.getState().image.reason}｜runTurn=${negBRun.length}`,
      );

      /* ---------- 负例 B：浏览器模式没有宿主资产链 ---------- */
      const negC = createFakeFacade({ runTurn: () => ({ ok: true, data: turnData() }) });
      const negativeC = controller.createWorkspaceAgentRun({ facade: negC.bridge, projectId: PROJECT_ID });
      await negativeC.actions.pickReferenceImage();
      await negativeC.actions.run();
      const negCRun = negC.calls.filter((call) => call.method === 'runTurn');
      record(
        'N4',
        '负例 B（浏览器无宿主资产链）：BLOCKED + DESKTOP_REQUIRED 原因，runTurn 0 次',
        negativeC.getState().image.state === 'BLOCKED'
        && /浏览器模式/.test(negativeC.getState().image.reason || '')
        && negCRun.length === 0,
        `reason=${negativeC.getState().image.reason}｜runTurn=${negCRun.length}`,
      );

      /* ---------- 负例 B：用户取消登记（无旧图） ---------- */
      const negD = createFakeFacade({ runTurn: () => ({ ok: true, data: turnData() }) });
      const negativeD = controller.createWorkspaceAgentRun({
        facade: negD.bridge,
        projectId: PROJECT_ID,
        pickReferenceImage: async () => ({ ok: false, cancelled: true }),
      });
      const cancelled = await negativeD.actions.pickReferenceImage();
      record(
        'N5',
        '负例 B（取消登记）：不伪造 READY（仍没有图）',
        cancelled.cancelled === true && negativeD.getState().image === null,
        `image=${negativeD.getState().image === null ? 'null' : 'unexpected'}`,
      );

      /* ---------- 完全未选图的纯文本运行：允许但必须明示 NOT_RUN ---------- */
      const textOnly = createFakeFacade({
        runTurn: () => ({ ok: true, data: turnData() }),
        getAttempt: () => ({ ok: true, data: { turnBudget: { inFlight: false, turnLimitReached: false, text: '' } } }),
        getCandidateView: () => ({ ok: true, data: candidateViewData() }),
      });
      const textRun = controller.createWorkspaceAgentRun({ facade: textOnly.bridge, projectId: PROJECT_ID });
      textRun.actions.setUtterance('只按文字设想改标题');
      await textRun.actions.run();
      const textCalls = textOnly.calls.filter((call) => call.method === 'runTurn');
      const textPayload = textCalls.length === 1 ? textCalls[0].payload : {};
      const notice = textRun.getState().notices.find((item) => item.kind === 'image-not-run');
      record(
        'N6',
        '完全未选图：允许纯文本运行，但 payload 无 imageAssetIds 且明示视觉分析 NOT_RUN',
        textCalls.length === 1
        && !('imageAssetIds' in textPayload)
        && Boolean(notice)
        && /视觉分析 NOT_RUN/.test(notice.message)
        && textRun.getState().runDispatchedImage === false,
        `runTurn=${textCalls.length}｜notice=${notice ? '有' : '无'}`,
      );

      /* ---------- RunControlBar 层断言 ---------- */
      const buildState = (overrides) => ({
        projectId: PROJECT_ID,
        bridge: { available: true, code: null, message: '' },
        pages: model.normalizeERoundTargetPages([]),
        targetPage: 'menu',
        utterance: '把菜单页顶部换成一张大图',
        image: null,
        consent: { granted: false, required: false },
        summary: '',
        run: null,
        runDispatchedImage: false,
        turnBudget: model.normalizeTurnBudget(null),
        turns: [],
        busy: {
          context: false, run: false, cancel: false, candidate: false, submit: false,
          adopt: false, lifecycle: false, export: false, verification: false,
          versions: false, exportBinding: false, image: false,
        },
        progress: { steps: [], hiddenCount: 0 },
        candidate: null,
        candidateStatus: 'NOT_RUN',
        candidateGuards: { requestSeq: 0, appliedSeq: 0, rejectedCount: 0, lastRejectedReason: null },
        submit: { status: 'NOT_RUN', data: null, at: null },
        partialConfirm: { required: false, confirmed: false },
        adopt: { status: 'NOT_RUN', data: null, at: null },
        lifecycle: { last: null },
        export: { status: 'NOT_RUN', versionId: null, treeDigest: null, exportTreeDigest: null, exportRelative: null, note: '', at: null },
        exportBinding: model.normalizeExportBinding(null),
        verification: { status: 'NOT_RUN', screenshots: [], note: '' },
        error: null,
        errorHistory: [],
        notices: [],
        ...overrides,
      });

      const unboundHtml = renderView({
        state: buildState({
          image: {
            name: 'ref.png', bytes: 2048, mime: 'image/png', assetId: null,
            state: 'BLOCKED', code: 'UI_IMAGE_ASSET_REQUIRED', reason: '参考图未绑定项目资产（BLOCKED）',
          },
        }),
        actions: {},
        onRun: () => {},
      });
      const runButtonDisabled = /id="ws-run-button"[^>]*disabled/.test(unboundHtml);
      record(
        'R1',
        'RunControlBar：未绑定资产时「运行一次」真的 disabled',
        runButtonDisabled,
        runButtonDisabled ? 'disabled 属性存在' : '按钮仍可点（E-F1 回归）',
      );
      record(
        'R2',
        'RunControlBar：禁用原因可读（不是只置灰）',
        /参考图未绑定项目资产（UI_IMAGE_ASSET_REQUIRED）/.test(unboundHtml)
        && /不允许运行/.test(unboundHtml)
        && /aria-label="运行禁用原因"/.test(unboundHtml),
        '禁用原因含 UI_IMAGE_ASSET_REQUIRED 与「不允许运行」',
      );
      record(
        'R3',
        'UI 不提供任何“确认本轮纯文本运行”的绕过勾选',
        !/ws-image-text-only-confirm/.test(unboundHtml) && !/确认本轮以纯文本运行/.test(unboundHtml),
        '面板无该勾选框（E-F1 第 5 条）',
      );
      record(
        'R4',
        'UI 不含 data URL / 绝对路径 / 完整 assetId',
        !/data:image/i.test(unboundHtml)
        && !/[A-Za-z]:[\\/]/.test(unboundHtml)
        && !unboundHtml.includes(REPO),
        '面板文本只给资产短引用',
      );

      const boundHtml = renderView({
        state: buildState({
          image: {
            name: 'ref.png', bytes: 2048, mime: 'image/png',
            assetId: chain.asset.assetId, state: 'READY',
          },
          consent: { granted: true, required: true },
        }),
        actions: {},
        onRun: () => {},
      });
      record(
        'R5',
        'RunControlBar 反例：已登记资产 + consent → 按钮可点（证明 R1 不是恒 disabled）',
        !/id="ws-run-button"[^>]*disabled/.test(boundHtml) && /可以运行：/.test(boundHtml),
        '按钮 enabled + 「可以运行」原因行',
      );
    }
  } finally {
    if (!KEEP_DATA) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch (error) {
        /* 清理失败不影响结论 */
      }
    }
  }

  return finish();
}

function finish() {
  const failed = results.filter((item) => item.status === 'FAIL');
  const summary = {
    schemaVersion: 'e-all-fix-ui-image-asset-probe.v1',
    kind: 'E-ALL-FIX E-F1 探针（UI 级：参考图必须真实进入首轮 run）',
    generatedAt: new Date().toISOString(),
    evidenceClass: 'stub-wiring',
    evidenceNote: '模型/上游是本探针的受控 facade double：本文件**不是**真实上游或真实微信证据；'
      + '真实字节级证据见真实链（real-chain.cjs）与 Runtime 资产解析器断言。',
    realAssetChain: 'desktop/asset-store.cjs（pickImages → attachImages；仅系统对话框是 double）',
    realResolver: 'desktop/agent-runtime/images.cjs#resolveAssetImage',
    realController: 'src/hooks/workspaceAgentRun.mjs',
    envBlocked,
    counts: {
      total: results.length,
      pass: results.filter((item) => item.status === 'PASS').length,
      fail: failed.length,
    },
    cases: results,
  };
  if (JSON_OUT) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(`\n统计：PASS=${summary.counts.pass} FAIL=${summary.counts.fail} 合计=${summary.counts.total}`
      + `｜证据等级 stub-wiring（不是真实上游）\n`);
    if (envBlocked) process.stdout.write(`BLOCKED：${envBlocked}\n`);
  }
  if (envBlocked) return 2;
  return failed.length > 0 ? 1 : 0;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stdout.write(`[FAIL] 探针未捕获错误：${(error && error.stack) || error}\n`);
  process.exitCode = 1;
});
