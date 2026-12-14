const { registerCloudExport } = require('./cloud-export.cjs');
const { app, BrowserWindow, dialog, ipcMain, shell, nativeImage, safeStorage, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { pathToFileURL } = require('node:url');

const composer = require('../scripts/composer/index.cjs');
const { registerComposerIpc } = require('./composer-ipc.cjs');
const { createProjectStore } = require('./project-store.cjs');
const { createAssetStore } = require('./asset-store.cjs');
const { createPosterMediaResolver } = require('./poster-media.cjs');
const { createSettingsStore } = require('./settings-store.cjs');
const { registerProjectIpc } = require('./project-ipc.cjs');
const { registerFlushGuard, recoverPendingWrites } = require('./flush-guard.cjs');
const { createDiagnostics } = require('./diagnostics.cjs');
const { probeDevtools } = require('./devtools-probe.cjs');
const { registerPreviewIpc } = require('./preview-channel.cjs');
const { registerFrontendReconstructIpc } = require('./frontend-reconstruct-ipc.cjs');
// F2：桌面凭证单例（B2 提供者）+ 本地 Agent 请求唯一受控出口。
const { createDesktopCredentialProvider } = require('./desktop-session.cjs');
const { createAgentHttpIpc } = require('./agent-http-ipc.cjs');
const { createModelCredentials } = require('./model-credentials.cjs');
const { registerModelIpc } = require('./model-ipc.cjs');
// C5-A2：显式模型传输（local-direct / cloud-proxy）。云代理只替换模型传输，
// 本地工具执行与候选验证仍在桌面端；云代理失败绝不回退到本机 direct。
const { createCloudModelTransport } = require('./model-cloud-transport.cjs');
const { createModelTransportSelector } = require('./model-transport.cjs');
const { openExternalLink, isAllowedAppUrl } = require('./external-link.cjs');
const { registerWindowZoom } = require('./window-zoom.cjs');
const { registerAgentToolsIpc } = require('./agent-tools-ipc.cjs');
const { createRunCoordinator } = require('./agent-workspace/run-coordinator.cjs');
const { createCheckRegistry } = require('./agent-workspace/checks.cjs');
// 产品主链接真正的多轮工具/多模态 Runtime；旧 agent-workspace/direct-runtime.cjs 仅保留单次聊天兼容。
const { createDirectWorkspaceRuntime } = require('./agent-runtime');

/**
 * 选择一个真正可写的用户数据目录。
 *
 * 默认仍用系统 userData，正常机器行为不变。但实测存在这样的 Windows 环境：
 * Electron 主进程对 %APPDATA% 写入一律 EPERM（同一目录下 node 进程写入正常），
 * 表现为「本地数据目录不可写」并导致项目无法保存。此时按顺序回退到其它
 * 用户可写位置，保证「产出能保存在电脑上」这条底线不被环境击穿。
 */
function resolveUserDataDir(defaultDir) {
  const candidates = [];
  const push = (dir) => {
    if (typeof dir === 'string' && dir && !candidates.includes(dir)) candidates.push(dir);
  };

  push(defaultDir);
  try { push(path.join(app.getPath('appData'), 'smart-store-generator')); } catch (error) { /* ignore */ }
  try { push(path.join(process.env.LOCALAPPDATA || '', 'smart-store-generator')); } catch (error) { /* ignore */ }
  try { push(path.join(app.getPath('documents'), 'smart-store-generator')); } catch (error) { /* ignore */ }
  try { push(path.join(app.getPath('desktop'), 'smart-store-generator')); } catch (error) { /* ignore */ }
  try { push(path.join(require('node:os').homedir(), 'smart-store-generator')); } catch (error) { /* ignore */ }
  // 某些受限环境只允许写应用自身所在目录，最后再试这两处
  try { push(path.join(process.cwd(), 'app-data')); } catch (error) { /* ignore */ }
  try { push(path.join(path.dirname(app.getPath('exe')), 'app-data')); } catch (error) { /* ignore */ }

  const syncFs = require('node:fs');
  for (const dir of candidates) {
    try {
      syncFs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `write-probe-${process.pid}.tmp`);
      syncFs.writeFileSync(probe, 'ok', 'utf8');
      syncFs.unlinkSync(probe);
      return dir;
    } catch (error) {
      // 该位置不可写，继续尝试下一个候选
    }
  }
  return null;
}

function migrateUserData(legacyDir, targetDir) {
  if (!legacyDir || !targetDir) return;
  if (path.resolve(legacyDir) === path.resolve(targetDir)) return;
  const syncFs = require('node:fs');
  for (const name of ['projects', 'config.json']) {
    try {
      const src = path.join(legacyDir, name);
      const dst = path.join(targetDir, name);
      if (syncFs.existsSync(src) && !syncFs.existsSync(dst)) {
        syncFs.cpSync(src, dst, { recursive: true });
      }
    } catch (error) {
      // 迁移尽力而为，失败不影响启动
    }
  }
}

let legacyUserDataDir = null;
try { legacyUserDataDir = app.getPath('userData'); } catch (error) { /* ignore */ }

const resolvedUserDataDir = resolveUserDataDir(legacyUserDataDir);
if (resolvedUserDataDir) {
  try { app.setPath('userData', resolvedUserDataDir); } catch (error) { /* ignore */ }
  migrateUserData(legacyUserDataDir, resolvedUserDataDir);
}
const userDataDir = resolvedUserDataDir || legacyUserDataDir || app.getPath('userData');

/**
 * 把「最终选定的数据目录」写成一个固定位置的指针文件（W0 / P0-1）。
 *
 * 一键启动脚本需要显示实际数据目录，但它不该重新实现一遍上面的可写性探测：
 * 两处各算一次必然会在「%APPDATA% 对 Electron 不可写、对 node 可写」这类环境里
 * 给出不同答案。这里由主进程写入唯一事实，启动脚本只读。
 * app-data/ 已在 .gitignore 内；写失败不影响启动。
 */
try {
  const markerDir = path.join(__dirname, '..', 'app-data');
  fsSync.mkdirSync(markerDir, { recursive: true });
  fsSync.writeFileSync(path.join(markerDir, 'userdata-path.txt'), `${userDataDir}\r\n`, 'utf8');
} catch (error) {
  // 指针文件只是给人看的，失败不影响客户端启动与保存。
}

/**
 * P5c：默认导出位置必须真的可写，否则界面上的「导出到默认位置」会变成一个坏按钮。
 *
 * 优先放用户的「文档」下；但实测这台机器上「文档/桌面/家目录」都被 OneDrive
 * 或系统策略接管，Electron 主进程写入直接 EPERM，而被同步的目录里做「整棵
 * 工程目录改名」也会随机 EPERM（Composer 交付正是这一步）。所以候选顺序里
 * 加入了不被同步的本地应用数据目录，并按真实产物形态做探测（多文件、多层、
 * 再改名），只有真能完成这次改名才算可用。
 */
function resolveDefaultExportParent() {
  const candidates = [];
  const push = (dir) => {
    if (typeof dir === 'string' && dir && !candidates.includes(dir)) candidates.push(dir);
  };

  // 开发/受限环境可用显式覆盖：这种情况下仍要做同样的可写探测，不信任配置值。
  if (process.env.SMARTSTORE_EXPORT_DIR) push(process.env.SMARTSTORE_EXPORT_DIR);
  try { push(path.join(app.getPath('documents'), '轻启导出')); } catch (error) { /* ignore */ }
  try { push(path.join(app.getPath('desktop'), '轻启导出')); } catch (error) { /* ignore */ }
  // 不被 OneDrive 同步的本地目录：导出工程改名最稳的位置。
  try { push(path.join(process.env.LOCALAPPDATA || app.getPath('appData'), '轻启导出')); } catch (error) { /* ignore */ }
  try { push(path.join(require('node:os').homedir(), '轻启导出')); } catch (error) { /* ignore */ }
  try { push(path.join(userDataDir, 'exports')); } catch (error) { /* ignore */ }

  for (const dir of candidates) {
    if (probeExportCommit(dir)) return dir;
  }
  return null;
}

/**
 * 用真实产物的形态探一次「整棵目录改名」：多层子目录 + 一百多个文件。
 * 只写一个空目录再改名会误判——这台机器上小目录改名能过，真实工程树过不去。
 */
function probeExportCommit(dir) {
  const stamp = `${process.pid}-${Date.now()}`;
  const staging = path.join(dir, `.commit-probe-${stamp}`);
  const finalPath = path.join(dir, `.commit-probe-${stamp}-done`);
  try {
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.mkdirSync(staging, { recursive: true });
    for (let group = 0; group < 8; group += 1) {
      const sub = path.join(staging, `g${group}`);
      fsSync.mkdirSync(sub);
      for (let file = 0; file < 18; file += 1) {
        fsSync.writeFileSync(path.join(sub, `f${file}.js`), 'probe');
      }
    }
    fsSync.renameSync(staging, finalPath);
    fsSync.rmSync(finalPath, { recursive: true, force: true });
    return true;
  } catch (error) {
    try { fsSync.rmSync(staging, { recursive: true, force: true }); } catch (cleanupError) { /* ignore */ }
    try { fsSync.rmSync(finalPath, { recursive: true, force: true }); } catch (cleanupError) { /* ignore */ }
    return false;
  }
}

const defaultExportParent = resolveDefaultExportParent();
if (!defaultExportParent) {
  console.warn('[composer] 没有可写的默认导出位置，界面将要求用户手动选择目录');
}

const imageAdapter = {
  resize(buffer, maxWidth) {
    try {
      const image = nativeImage.createFromBuffer(buffer);
      if (image.isEmpty()) return null;
      const size = image.getSize();
      if (!size.width || size.width <= maxWidth) return { buffer };
      const resized = image.resize({ width: maxWidth, quality: 'good' });
      const output = resized.toJPEG(82);
      return output.length > 0 ? { buffer: output, mime: 'image/jpeg' } : null;
    } catch (error) {
      return null;
    }
  },
  /**
   * G1：AI 生成图必须保持 PNG（海报位只收 PNG），这里用 nativeImage 无损重采样，
   * 不引入 sharp 等原生依赖。
   */
  resizePng(buffer, maxWidth) {
    try {
      const image = nativeImage.createFromBuffer(buffer);
      if (image.isEmpty()) return null;
      const size = image.getSize();
      if (!size.width || !size.height) return null;
      const output = size.width <= maxWidth
        ? image.toPNG()
        : image.resize({ width: maxWidth, quality: 'good' }).toPNG();
      return output.length > 0 ? { buffer: output, mime: 'image/png' } : null;
    } catch (error) {
      return null;
    }
  },
};

const projectStore = createProjectStore({ userDataDir });
const assetStore = createAssetStore({ userDataDir, imageAdapter });
const settingsStore = createSettingsStore({ userDataDir });
// 模型 API Key 只存在主进程：落盘前经 safeStorage 加密，渲染进程永远拿不到明文。
const modelCredentials = createModelCredentials({
  userDataDir,
  safeStorage,
  fetchImpl: (...args) => fetch(...args),
});
const diagnostics = createDiagnostics({
  userDataDir,
  runtime: {
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  },
});

/**
 * F2：桌面会话凭证单例（token 只在主进程内存里）。
 *
 * 共享理由：参考图 code-loop 与渲染层 Agent 请求（agent:http）必须看到同一份
 * 「已失效/已重领」状态；否则一边 invalidate、另一边还拿旧 token，服务端重启后
 * 会继续 401。凭证提供者自身不做无限重试，重放次数由调用方各自钉死。
 */
const desktopCredentials = createDesktopCredentialProvider({
  fetchImpl: (...args) => fetch(...args),
});

function createWindow() {
  const window = new BrowserWindow({
    width: 1480,
    height: 960,
    minWidth: 1120,
    minHeight: 740,
    title: '口袋店长·轻启',
    backgroundColor: '#f6f5f1',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // T0 缩放：把默认菜单里那套无上下限的 zoomIn/zoomOut/resetZoom 角色换成本模块的受控实现；
  // 同时显式保留编辑/重新加载/开发者工具，避免换菜单把 Ctrl+C/V、Ctrl+R、F12 一起弄丢。
  // 视图里的「当前缩放：xx%」按真实 zoomFactor 重建菜单，保证显示值与实际比例一致。
  const applyZoomMenu = (factor) => {
    const zoomItems = zoom.buildTemplate(factor);
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '复制' },
          { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' },
        ],
      },
      {
        label: '视图',
        submenu: [
          ...zoomItems,
          { type: 'separator' },
          { role: 'reload', label: '重新加载' },
          { role: 'forceReload', label: '强制重新加载' },
          { role: 'toggleDevTools', label: '开发者工具' },
          { type: 'separator' },
          { role: 'togglefullscreen', label: '全屏' },
        ],
      },
    ]));
  };
  const zoom = registerWindowZoom(window, { userDataDir, onZoomChange: (factor) => applyZoomMenu(factor) });
  applyZoomMenu(zoom.initialFactor);

  if (app.isPackaged) window.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  else window.loadURL('http://127.0.0.1:5173');

  // W4：页面既不能自己开新窗口，也不能把主窗口导航到站外。
  // 外链统一走 shell:open-external（见 external-link.cjs），由用户点击触发。
  const appUrlPrefixes = app.isPackaged
    ? [pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).href.replace(/[^/]*$/, '')]
    : ['http://127.0.0.1:5173'];
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (isAllowedAppUrl(targetUrl, appUrlPrefixes)) return;
    event.preventDefault();
  });
}

const cloudExport = registerCloudExport(ipcMain, {
  userDataDir,
  senderAllowed(event) {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || !BrowserWindow.fromWebContents(event.sender)) return false;
    const appUrl = app.isPackaged
      ? pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).href
      : 'http://127.0.0.1:5173/';
    return frame.url === appUrl;
  },
});

/**
 * C5-A2：云端模型代理传输 + 显式传输选择层。
 *
 * - 云代理复用云导出的 origin 与 Bearer Session（同一套云 URL，不新增第二份配置）；
 * - 模式来自设置里的 `modelTransport`，默认 `local-direct`；
 * - 云代理失败时选择层没有任何降级分支：本机 direct 不会被调用。
 */
const cloudModelTransport = createCloudModelTransport({
  getSession: () => cloudExport.modelProxy.session(),
  invalidateSession: () => cloudExport.modelProxy.invalidate(),
});
const readModelTransportMode = async () => {
  try {
    const loaded = await settingsStore.loadConfig();
    return loaded && loaded.config ? loaded.config.modelTransport : undefined;
  } catch (error) {
    return undefined;
  }
};
const modelTransport = createModelTransportSelector({
  direct: (request, callOptions) => modelCredentials.chat(request, callOptions),
  cloud: cloudModelTransport,
  getMode: readModelTransportMode,
});

registerComposerIpc(ipcMain, {
  dialog,
  shell,
  compose: composer.compose,
  validateComposition: composer.validateComposition,
  // UX0b：海报素材由主进程按资产 ID 读取真实字节，渲染进程只传受控引用。
  resolveMedia: createPosterMediaResolver({ assets: assetStore }),
  previewParentDir: path.join(app.getPath('userData'), 'preview-projects'),
  // P5c：默认导出位置由主进程探测到真正可写的位置后交给渲染层显示；
  // 仍保留原生「选择目录」对话框给需要自选位置的用户。
  defaultParentDir: defaultExportParent,
  // 系统 %TEMP% 对 Electron 不可写的机器上，node 兜底子进程的临时文件放这里。
  composeTempRoot: path.join(app.getPath('userData'), 'compose-tmp'),
  // B3：有 agent-workspace 时导出前 verifyExportIdentity（身份不一致中止，不回落 Base）。
  userDataDir,
});

registerProjectIpc(ipcMain, {
  store: projectStore,
  assets: assetStore,
  settings: settingsStore,
  diagnostics,
  probeDevtools,
  dialog,
  shell,
  // B3：项目加载时按 versions.reopenProject 校验版本身份（漂移 → unavailable + 码）。
  userDataDir,
});

registerModelIpc(ipcMain, {
  credentials: modelCredentials,
  settings: settingsStore,
  transport: modelTransport,
  cloudStatus: () => cloudExport.modelProxy.status(),
});

// 真实渲染截图回传（C-REAL-PREVIEW@1）：只打开已导出工程目录 + 读取本地截图，
// 不上传网络、不写入导出工程、不执行 shell 命令，也不声称完成渲染。
// 「预览新模块」按钮复用同一模块，通过微信开发者工具 CLI 打开工程。
const defaultPreviewProject = [
  path.join(app.getAppPath(), 'miniprogram'),
  path.join(process.cwd(), 'miniprogram'),
].find((candidate) => {
  try {
    return require('node:fs').existsSync(candidate);
  } catch (error) {
    return false;
  }
}) || '';

registerPreviewIpc(ipcMain, {
  dialog,
  shell,
  defaultProjectPath: defaultPreviewProject,
});

/**
 * F2：本地 Agent 请求唯一出口（`agent:http`）。
 *
 * 渲染层只传「回环 URL + 白名单路径 + JSON 体」；Authorization 一律由主进程
 * 用同一个桌面凭证据重新领取/附带，token 不经过 IPC 返回体。
 * 401（AUTH_REQUIRED/AUTH_INVALID/AUTH_SESSION_EXPIRED/AUTH_REMOTE_REQUIRED）
 * 时 invalidate → 重领 → 最多重放一次；其余失败不重试。
 */
createAgentHttpIpc({ credentials: desktopCredentials }).register(ipcMain);

/**
 * P4：候选前端的受信 IPC。
 *
 * 主进程独占文件与命令：渲染进程只能传 runId/attempt/Draft 与截图 base64，
 * 目录由 userData 下的私有 workspace 推导；分析请求由主进程按设置里的
 * apiBaseUrl 代发（渲染进程拿不到任意 URL/命令能力）。
 */
registerFrontendReconstructIpc(ipcMain, {
  userDataDir,
  // F2：与 agent:http 共用同一个桌面凭证单例（同一份缓存/失效状态）。
  credentials: desktopCredentials,
  // 设置里的 baseUrl / 超时 / 模拟模式由主进程读取；不信任渲染进程。
  loadSettings: () => settingsStore.loadConfig(),
  // T3b：显式开启「AI 直接改代码」的编辑—验证循环通道（frontend:run-code-loop）。
  // 开启前该通道不存在（createCodeLoopHandlers 返回空表），所以这里是端到端唯一开关；
  // 通道自身仍要求真实 projectId/runId/attempt + 本应用创建的会话，且默认走真实 HTTP
  // 到 /agent/frontend-reconstruct/code-turn，mock 模式下如实返回不可用而不是伪造 PASS。
  enableCodeLoop: true,
});

/**
 * `agent:progress` 唯一广播出口：payload 只含
 * `{projectId,runId,turnId,attemptId,phase,stage,status,at,message≤120}`，
 * 不含路径、源码、base64、prompt、密钥（与 B3/E0 冻结口径一致）。
 */
function broadcastAgentProgress(payload) {
  for (const target of BrowserWindow.getAllWindows()) {
    try {
      target.webContents.send('agent:progress', payload);
    } catch (error) {
      /* 窗口已关闭时忽略进度发送失败 */
    }
  }
}

/**
 * E0-W1：WorkspaceRunCoordinator 单例 —— 桌面侧唯一执行所有者（关闭 X1/X3）。
 *
 * 只在主进程内部持有：不向 renderer 暴露目录或绝对路径，也不新增任何通用 fs/exec 通道；
 * run/turn/attempt 的创建、工具 subject 注入、revision/treeDigest、取消、提交与采用
 * 全部走这一个实例（direct/HTTP 共用同一执行器，不回环 renderer）。
 * `directRuntime` 由本文件**惰性**装配（E0-W2 交付锁）：coordinator 用 getter，凭据用主进程唯一的
 * `modelCredentials`（safeStorage 解密 + ≤3 槽位调度）。未配置 Key / 未接线时 invokeDirect 仍显式返回
 * AGENT_RUNTIME_TOOL_MISSING，绝不静默降级成假成功；写入永远只能经 coordinator 的 write_files。
 */
const workspaceRunCoordinator = createRunCoordinator({
  userDataDir,
  checks: createCheckRegistry({ userDataDir }),
  directRuntime: createDirectWorkspaceRuntime({
    coordinator: () => workspaceRunCoordinator,
    credentials: modelCredentials,
    userDataDir,
    // C5-A2：显式传输模式；cloud-proxy 时只替换模型传输，工具执行与候选验证仍在本机。
    cloudTransport: cloudModelTransport,
    getTransportMode: readModelTransportMode,
    // D0 已实测 deepseek-flash 支持图片和工具；视觉仍由请求通道显式门控。
    vision: true,
    onProgress: (event) => broadcastAgentProgress({
      projectId: event.projectId || null,
      runId: event.runId || null,
      turnId: event.turnId || null,
      attemptId: event.attemptId || null,
      phase: event.phase || 'direct',
      stage: event.stage || 'analyze',
      status: event.status || 'running',
      at: new Date().toISOString(),
      message: typeof event.message === 'string' ? event.message.slice(0, 120) : undefined,
    }),
  }),
  emitProgress: broadcastAgentProgress,
});

/**
 * B3/E0-W2：Workspace Agent 受控任务 RPC（`agent:*` 20 命令 + `agent:progress`）。
 *
 * 版本/工作区命令只调用 B1/B2 模块；`submit-candidate`/`adopt-attempt` 转调同一个
 * WorkspaceRunCoordinator（唯一执行所有者），因此静态门禁与证据绑定只有一份实现。
 * 注入 `checks: null` 表示注册表按需解析为真实 B4/E0-W2 注册表（不会伪造 PASS）。
 */
registerAgentToolsIpc(ipcMain, {
  userDataDir,
  checks: null,
  coordinator: workspaceRunCoordinator,
  emitProgress: broadcastAgentProgress,
});

registerFlushGuard({
  app,
  ipcMain,
  getWindows: () => BrowserWindow.getAllWindows(),
  timeoutMs: 3000,
});

// W4：对话里的外链只通过这条受控通道打开 —— 主进程再校验一次协议，
// 只调 shell.openExternal，不把 URL 载入任何 Electron 窗口。
ipcMain.handle('shell:open-external', async (_event, payload) => {
  const url = payload && typeof payload === 'object' ? payload.url : payload;
  return openExternalLink(url, { shell });
});

ipcMain.handle('generator:pick-materials', async () => {
  const result = await dialog.showOpenDialog({
    title: '选择门店图片作为 AI 风格参考',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  });
  if (result.canceled) return [];
  const allowedExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
  const files = await Promise.all(result.filePaths.slice(0, 6).map(async (filePath) => {
    const extension = path.extname(filePath).toLowerCase();
    if (!allowedExtensions.has(extension)) return null;
    const stat = await fs.stat(filePath);
    if (stat.size > 10 * 1024 * 1024) return null;
    const mime = extension === '.jpg' || extension === '.jpeg' ? 'image/jpeg' : `image/${extension.slice(1)}`;
    return { name: path.basename(filePath), previewUrl: pathToFileURL(filePath).href, dataUrl: `data:${mime};base64,${(await fs.readFile(filePath)).toString('base64')}` };
  }));
  return files.filter(Boolean);
});

ipcMain.handle('generator:open-path', async (_event, target) => {
  if (typeof target !== 'string' || target.length > 1200) return { error: '路径无效' };
  return shell.openPath(path.resolve(target));
});

ipcMain.handle('generator:save-image', async (_event, payload) => {
  const result = await dialog.showSaveDialog({
    title: '保存生成的页面图标',
    defaultPath: `${String(payload.name || 'page-icon').replace(/[\\/:*?"<>|]/g, '-')}.png`,
    filters: [{ name: 'PNG 图片', extensions: ['png'] }],
  });
  if (result.canceled || !result.filePath) return { cancelled: true };
  if (typeof payload.dataUrl !== 'string' || !/^data:image\/(png|webp|jpeg);base64,/i.test(payload.dataUrl)) return { error: '图片数据格式无效' };
  const buffer = Buffer.from(payload.dataUrl.replace(/^data:image\/[^;]+;base64,/i, ''), 'base64');
  if (buffer.length > 10 * 1024 * 1024) return { error: '图片大于 10 MB' };
  await fs.writeFile(result.filePath, buffer, { flag: 'wx' });
  return { cancelled: false, path: result.filePath };
});

app.whenReady().then(async () => {
  try {
    await recoverPendingWrites(userDataDir);
  } catch (error) {
    /* 自愈失败不阻断启动；下次保存会覆盖残留 tmp */
  }
  createWindow();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });