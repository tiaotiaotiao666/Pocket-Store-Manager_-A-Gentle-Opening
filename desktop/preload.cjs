const { contextBridge, ipcRenderer } = require('electron');

const composerProgressListeners = new Set();
ipcRenderer.on('composer:progress', (_event, payload) => {
  composerProgressListeners.forEach((listener) => {
    try {
      listener(payload);
    } catch (error) {
      /* 单个监听器失败不影响其他监听器 */
    }
  });
});

const flushRequestListeners = new Set();
ipcRenderer.on('project:flush-request', () => {
  flushRequestListeners.forEach((listener) => {
    try {
      listener();
    } catch (error) {
      /* 单个监听器失败不影响其他监听器 */
    }
  });
});

// C0-B：关窗时保存失败，主进程中止了这次退出 —— 通知界面保留文档并给出重试/放弃选项。
const flushFailedListeners = new Set();
ipcRenderer.on('project:flush-failed', (_event, payload) => {
  flushFailedListeners.forEach((listener) => {
    try {
      listener(payload);
    } catch (error) {
      /* 单个监听器失败不影响其他监听器 */
    }
  });
});

// P4：候选前端进度（主进程只推有界阶段信息，不含路径/源码/base64）。
const frontendProgressListeners = new Set();
ipcRenderer.on('frontend:progress', (_event, payload) => {
  frontendProgressListeners.forEach((listener) => {
    try {
      listener(payload);
    } catch (error) {
      /* 单个监听器失败不影响其他监听器 */
    }
  });
});

// B3：Workspace Agent 进度（payload 只含 projectId/runId/turnId/attemptId/phase/stage/status/at/message）。
const workspaceAgentProgressListeners = new Set();
ipcRenderer.on('agent:progress', (_event, payload) => {
  workspaceAgentProgressListeners.forEach((listener) => {
    try {
      listener(payload);
    } catch (error) {
      /* 单个监听器失败不影响其他监听器 */
    }
  });
});

/**
 * B3/E0：Workspace Agent 唯一受控命名空间。
 * 原 19 个语义命令 + `adoptAttempt` + 平台创建/查询 attempt 的 `runTurn/getAttempt`
 * + E1-A 的 `continueTurn/getCandidateView` + onProgress；
 * 渲染进程拿不到 channel 字符串、目录或通用 fs。
 */
const workspaceAgent = Object.freeze({
  runTurn: (payload) => ipcRenderer.invoke('agent:run-turn', payload),
  // E1-A：在既有 attempt 上追加平台编排的修复回合（不接受 messages/命令/绝对路径）。
  continueTurn: (payload) => ipcRenderer.invoke('agent:continue-turn', payload),
  getAttempt: (payload) => ipcRenderer.invoke('agent:get-attempt', payload),
  // E1-A：只读候选视图（文件差异行数 + 四项检查状态 + 可采用结论）。
  getCandidateView: (payload) => ipcRenderer.invoke('agent:get-candidate-view', payload),
  getContext: (payload) => ipcRenderer.invoke('agent:get-context', payload),
  listFiles: (payload) => ipcRenderer.invoke('agent:list-files', payload),
  readFile: (payload) => ipcRenderer.invoke('agent:read-file', payload),
  searchFiles: (payload) => ipcRenderer.invoke('agent:search-files', payload),
  writeFiles: (payload) => ipcRenderer.invoke('agent:write-files', payload),
  deleteFiles: (payload) => ipcRenderer.invoke('agent:delete-files', payload),
  addImageAsset: (payload) => ipcRenderer.invoke('agent:add-image-asset', payload),
  getDiff: (payload) => ipcRenderer.invoke('agent:get-diff', payload),
  runCheck: (payload) => ipcRenderer.invoke('agent:run-check', payload),
  verifyWechat: (payload) => ipcRenderer.invoke('agent:verify-wechat', payload),
  readVerification: (payload) => ipcRenderer.invoke('agent:read-verification', payload),
  readArtifact: (payload) => ipcRenderer.invoke('agent:read-artifact', payload),
  submitCandidate: (payload) => ipcRenderer.invoke('agent:submit-candidate', payload),
  // rev15 §3.2/§14.5：采用已提交候选（B2 adoptAttempt，经 Coordinator 校验证据）。
  adoptAttempt: (payload) => ipcRenderer.invoke('agent:adopt-attempt', payload),
  versions: (payload) => ipcRenderer.invoke('agent:versions', payload),
  adoptVersion: (payload) => ipcRenderer.invoke('agent:adopt-version', payload),
  undo: (payload) => ipcRenderer.invoke('agent:undo', payload),
  redo: (payload) => ipcRenderer.invoke('agent:redo', payload),
  reopen: (payload) => ipcRenderer.invoke('agent:reopen', payload),
  cancelRun: (payload) => ipcRenderer.invoke('agent:cancel-run', payload),
  onProgress: (listener) => {
    if (typeof listener !== 'function') return () => {};
    workspaceAgentProgressListeners.add(listener);
    return () => workspaceAgentProgressListeners.delete(listener);
  },
});

contextBridge.exposeInMainWorld('smartStore', Object.freeze({
  isDesktop: true,
  chooseExportDirectory: () => ipcRenderer.invoke('composer:choose-directory'),
  defaultExportDirectory: () => ipcRenderer.invoke('composer:default-target'),
  composerValidate: (payload) => ipcRenderer.invoke('composer:validate', payload),
  composerPreflightTarget: (payload) => ipcRenderer.invoke('composer:preflight-target', payload),
  composerExport: (payload) => ipcRenderer.invoke('composer:export', payload),
  composerCancel: (payload) => ipcRenderer.invoke('composer:cancel', payload),
  composerReadReport: (payload) => ipcRenderer.invoke('composer:read-report', payload),
  onComposerProgress: (listener) => {
    if (typeof listener !== 'function') return () => {};
    composerProgressListeners.add(listener);
    return () => composerProgressListeners.delete(listener);
  },
  // @deprecated 旧入口保留一个版本，转发到 composer:export（旧 payload 会得到可读参数错误，不会写文件）
  exportProject: (payload) => ipcRenderer.invoke('composer:export', payload),
  cloudExport: {
    scope: (payload) => ipcRenderer.invoke('cloud-export:scope', payload),
    status: () => ipcRenderer.invoke('cloud-export:status'),
    login: (payload) => ipcRenderer.invoke('cloud-export:login', payload),
    logout: (payload) => ipcRenderer.invoke('cloud-export:logout', payload),
    projects: (payload) => ipcRenderer.invoke('cloud-export:projects', payload),
    create: (payload) => ipcRenderer.invoke('cloud-export:create', payload),
    select: (payload) => ipcRenderer.invoke('cloud-export:select', payload),
    submit: (payload) => ipcRenderer.invoke('cloud-export:submit', payload),
    job: (payload) => ipcRenderer.invoke('cloud-export:job', payload),
    action: (payload) => ipcRenderer.invoke('cloud-export:action', payload),
    download: (payload) => ipcRenderer.invoke('cloud-export:download', payload),
    open: (payload) => ipcRenderer.invoke('cloud-export:open', payload),
  },
  pickMaterials: () => ipcRenderer.invoke('generator:pick-materials'),
  openPath: (target) => ipcRenderer.invoke('generator:open-path', target),
  // W4：对话外链的唯一出口（仅 http/https，主进程再校验一次后用系统浏览器打开）。
  openExternalLink: (url) => ipcRenderer.invoke('shell:open-external', { url }),
  saveImage: (payload) => ipcRenderer.invoke('generator:save-image', payload),

  // 项目与设置（P0）
  projectList: () => ipcRenderer.invoke('project:list'),
  projectCreate: (payload) => ipcRenderer.invoke('project:create', payload),
  projectLoad: (payload) => ipcRenderer.invoke('project:load', payload),
  projectSave: (payload) => ipcRenderer.invoke('project:save', payload),
  projectDelete: (payload) => ipcRenderer.invoke('project:delete', payload),
  projectReveal: (payload) => ipcRenderer.invoke('project:reveal', payload),
  pickImages: (payload) => ipcRenderer.invoke('project:pick-images', payload),
  attachImages: (payload) => ipcRenderer.invoke('project:attach-images', payload),
  attachImageData: (payload) => ipcRenderer.invoke('project:attach-image-data', payload),
  saveGeneratedImage: (payload) => ipcRenderer.invoke('project:save-generated-image', payload),
  readAsset: (payload) => ipcRenderer.invoke('project:read-asset', payload),
  removeAsset: (payload) => ipcRenderer.invoke('project:remove-asset', payload),
  settingsLoad: () => ipcRenderer.invoke('settings:load'),
  settingsSave: (payload) => ipcRenderer.invoke('settings:save', payload),
  // 模型与 API：Key 只在主进程加密保存，这里只暴露状态/保存/清除与受控调用。
  modelKeyStatus: () => ipcRenderer.invoke('settings:model-key:status'),
  modelKeySave: (payload) => ipcRenderer.invoke('settings:model-key:save', payload),
  modelKeyClear: () => ipcRenderer.invoke('settings:model-key:clear'),
  modelTest: (payload) => ipcRenderer.invoke('settings:model:test', payload),
  modelChat: (payload) => ipcRenderer.invoke('settings:model:chat', payload),
  // F2：本地 Agent 请求统一由主进程代发（凭证只在主进程；401 自动重领最多重放一次）。
  // 只接受回环 + 白名单 agent 路径，渲染层永远拿不到 token。
  // 通道名刻意不叫 agent:*：agent:* 是“冻结的 24 命令面”，这条是主进程 HTTP 出口。
  agentHttp: (payload) => ipcRenderer.invoke('desktop:agent-http', payload),
  // C5-A2：当前模型传输模式与云会话状态（只读，不含 Token）。
  modelTransportGet: () => ipcRenderer.invoke('settings:model-transport:get'),
  openDataDirectory: () => ipcRenderer.invoke('settings:reveal-data-dir'),
  diagnosticsRun: (payload) => ipcRenderer.invoke('diagnostics:run', payload),
  diagnosticsSaveSnapshot: (payload) => ipcRenderer.invoke('diagnostics:save-snapshot', payload),
  applyAppid: (payload) => ipcRenderer.invoke('composer:apply-appid', payload),
  probeDevtools: () => ipcRenderer.invoke('devtools:probe'),

  // 真实渲染截图回传（C-REAL-PREVIEW@1）
  // 只打开已导出工程目录 / 读取本地截图；不上传、不写入导出工程。
  openPreviewProject: (payload) => ipcRenderer.invoke('preview:open-project', payload),
  pickPreviewScreenshot: () => ipcRenderer.invoke('preview:pick-screenshot'),
  openPreviewDevtools: (payload) => ipcRenderer.invoke('preview:open-devtools', payload),
  onProjectFlushRequest: (listener) => {
    if (typeof listener !== 'function') return () => {};
    flushRequestListeners.add(listener);
    return () => flushRequestListeners.delete(listener);
  },
  onProjectFlushFailed: (listener) => {
    if (typeof listener !== 'function') return () => {};
    flushFailedListeners.add(listener);
    return () => flushFailedListeners.delete(listener);
  },
  // 回执要带结果：主进程据此决定「继续退出」还是「中止退出、把窗口留给用户」。
  reportFlushDone: (payload) => ipcRenderer.invoke('project:flush-done', payload),

  // P4：图片驱动前端重构（受控候选前端）。
  // 只暴露 8 个语义 API，全部由主进程重新校验来源/上限/工作区归属；
  // 这里不提供任何通用 read/write/exec/spawn 通道。
  analyzeFrontend: (payload) => ipcRenderer.invoke('frontend:analyze', payload),
  buildCandidate: (payload) => ipcRenderer.invoke('frontend:build-candidate', payload),
  validateCandidate: (payload) => ipcRenderer.invoke('frontend:validate-candidate', payload),
  restoreCandidate: (payload) => ipcRenderer.invoke('frontend:restore-candidate', payload),
  verifyCandidate: (payload) => ipcRenderer.invoke('frontend:verify-candidate', payload),
  adoptCandidate: (payload) => ipcRenderer.invoke('frontend:adopt-candidate', payload),
  discardCandidate: (payload) => ipcRenderer.invoke('frontend:discard-candidate', payload),
  cancelFrontendRun: (payload) => ipcRenderer.invoke('frontend:cancel-run', payload),
  onFrontendProgress: (listener) => {
    if (typeof listener !== 'function') return () => {};
    frontendProgressListeners.add(listener);
    return () => frontendProgressListeners.delete(listener);
  },
  /**
   * T3：「AI 直接改代码」的编辑—验证循环（起点 → 补丁 → 落盘 → dry-run → 微信真实验证）。
   *
   * 渲染进程只能给 { projectId, runId, attempt, targetPages, image?, instructions?,
   * maxRounds?, wallClockMs? }；进度仍走 `onFrontendProgress`（`frontend:progress`），
   * 取消复用 `cancelFrontendRun`（按 runId）。通道默认只在主进程开启 code-loop 运行时存在。
   */
  runCodeLoop: (payload) => ipcRenderer.invoke('frontend:run-code-loop', payload),

  // B3：Workspace Agent（版本/读改验/diff/检查/证据）唯一出口。
  workspaceAgent,

  /**
   * P2/E-CLOSE：adopted 版本树 → 可交付目录的**真实导出执行器**。
   *
   * 为什么放在顶层而不是 `workspaceAgent` 里：`workspaceAgent` 的 24 个语义命令是**冻结面**
   * （`contracts/workspace-agent.v1.json` + 镜像断言），本轮不改冻结契约；导出是桌面能力，
   * 与 `composerExport` / `exportProject` 同级。参数只有 项目/run/turn/attempt + 目标位置 token，
   * 渲染进程仍然拿不到任何路径、channel 字符串或通用 fs。
   */
  exportAdoptedVersion: (payload) => ipcRenderer.invoke('agent:export-adopted', payload),
}));