/**
 * B3：Workspace Agent renderer facade（新增 renderer 代码中唯一允许触碰 `window.smartStore` 的地方）。
 *
 * 职责：
 * - 只调用 preload 暴露的 `window.smartStore.workspaceAgent` 24 个语义方法 + onProgress，不拼 channel；
 * - P2/E-CLOSE 追加：`exportAdoptedVersion`（preload 顶层 `smartStore.exportAdoptedVersion`），
 *   冻结的 24 命令面不变；
 * - 把结果归一为 `{ok:true,data,issues,meta}` / `{ok:false,code,message,data:null,issues,meta}`；
 * - 桥缺失 / 超时 / 取消 / 异常都返回结构化 envelope，不向 UI 抛异常；
 * - 取消：`cancelRun(projectId, runId)` 语义由主进程决定（requested/cancelled/too-late）。
 *
 * 注意：这里不做业务校验（页面/路径/版本），主进程会重新校验；facade 只负责传输与归一。
 */

export const WORKSPACE_AGENT_METHODS = Object.freeze([
  'runTurn',
  'continueTurn',
  'getAttempt',
  'getCandidateView',
  'getContext',
  'listFiles',
  'readFile',
  'searchFiles',
  'writeFiles',
  'deleteFiles',
  'addImageAsset',
  'getDiff',
  'runCheck',
  'verifyWechat',
  'readVerification',
  'readArtifact',
  'submitCandidate',
  'adoptAttempt',
  'versions',
  'adoptVersion',
  'undo',
  'redo',
  'reopen',
  'cancelRun',
]);

const BRIDGE_KEY = 'workspaceAgent';
/**
 * P2/E-CLOSE：adopted 版本树导出执行器的**独立**通道名（preload 顶层方法）。
 * 冻结的 24 个 `workspaceAgent` 语义命令面不变（见 `contracts/workspace-agent.v1.json`），
 * 导出这条桌面能力与 `composerExport` 同级，故不塞进那 24 个里。
 */
const EXPORT_BRIDGE_KEY = 'exportAdoptedVersion';
const TIMEOUT_TOKEN = Symbol('workspace-agent-timeout');

function baseMeta() {
  return { projectId: null, durationMs: 0, truncated: false };
}

function failure(code, message) {
  return {
    ok: false,
    code,
    message,
    data: null,
    issues: [],
    meta: baseMeta(),
  };
}

function normalizeEnvelope(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return failure('AGENT_PAYLOAD_INVALID', '桥接返回了无法识别的结果');
  }
  const meta = result.meta && typeof result.meta === 'object' ? result.meta : baseMeta();
  const issues = Array.isArray(result.issues) ? result.issues : [];
  if (result.ok === true) {
    return { ok: true, data: result.data === undefined ? null : result.data, issues, meta };
  }
  return {
    ok: false,
    code: typeof result.code === 'string' ? result.code : 'AGENT_PAYLOAD_INVALID',
    message: typeof result.message === 'string' ? result.message.slice(0, 240) : '请求失败',
    data: null,
    issues,
    meta,
  };
}

/** 解析 preload 注入的 workspaceAgent 命名空间（不缓存，便于测试/热更新替换）。 */
export function resolveWorkspaceAgentBridge(scope) {
  const target = scope || (typeof globalThis !== 'undefined' ? globalThis : undefined);
  const store = target && target.window && target.window.smartStore;
  if (!store || typeof store !== 'object') return null;
  const bridge = store[BRIDGE_KEY];
  return bridge && typeof bridge === 'object' ? bridge : null;
}

/** P2：解析 preload 顶层暴露的导出执行器（adopted 版本树 → 受控目标位置）。 */
export function resolveWorkspaceAgentExport(scope) {
  const target = scope || (typeof globalThis !== 'undefined' ? globalThis : undefined);
  const store = target && target.window && target.window.smartStore;
  if (!store || typeof store !== 'object') return null;
  const invoke = store[EXPORT_BRIDGE_KEY];
  return typeof invoke === 'function' ? invoke : null;
}

/**
 * @param {object} [options]
 * @param {() => object|null} [options.getBridge] 桥解析器（测试注入）
 * @param {() => Function|null} [options.getExportBridge] 导出执行器解析器（测试注入）
 * @param {number} [options.timeoutMs] 单次调用超时（>0 生效）
 * @param {{setTimeout:Function, clearTimeout:Function}} [options.timers]
 * @param {object} [options.scope] 解析 window 的 scope（默认 globalThis）
 */
export function createWorkspaceAgentFacade(options = {}) {
  const opts = options || {};
  const getBridge = typeof opts.getBridge === 'function'
    ? opts.getBridge
    : () => resolveWorkspaceAgentBridge(opts.scope);
  const getExportBridge = typeof opts.getExportBridge === 'function'
    ? opts.getExportBridge
    : () => resolveWorkspaceAgentExport(opts.scope);
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 0;
  const timers = opts.timers || { setTimeout, clearTimeout };

  /** 统一的一次桥调用：超时/取消/异常都归一成结构化 envelope，不向 UI 抛。 */
  async function invokeWith(invoke, payload, callOptions) {
    const signal = callOptions && callOptions.signal;
    if (signal && signal.aborted) return failure('AGENT_CANCELLED', '请求已取消');
    let timer = null;
    try {
      const pending = Promise.resolve().then(() => invoke(payload));
      const raced = timeoutMs > 0
        ? Promise.race([
          pending,
          new Promise((resolvePromise) => {
            timer = timers.setTimeout(() => resolvePromise(TIMEOUT_TOKEN), timeoutMs);
            if (timer && typeof timer.unref === 'function') timer.unref();
          }),
        ])
        : pending;
      const result = await raced;
      if (result === TIMEOUT_TOKEN) return failure('AGENT_TIMEOUT', '请求超时');
      return normalizeEnvelope(result);
    } catch (error) {
      return failure('AGENT_PAYLOAD_INVALID', '桥接调用失败');
    } finally {
      if (timer) timers.clearTimeout(timer);
    }
  }

  async function call(method, payload, callOptions) {
    const bridge = getBridge();
    if (!bridge || typeof bridge[method] !== 'function') {
      return failure('AGENT_RUNTIME_TOOL_MISSING', '桌面版 Workspace Agent 桥不可用');
    }
    return invokeWith((inner) => bridge[method](inner), payload, callOptions);
  }

  const facade = {
    onProgress(listener) {
      if (typeof listener !== 'function') return () => {};
      const bridge = getBridge();
      if (!bridge || typeof bridge.onProgress !== 'function') return () => {};
      const unsubscribe = bridge.onProgress(listener);
      return typeof unsubscribe === 'function' ? unsubscribe : () => {};
    },
    /**
     * P2/E-CLOSE：adopted 版本树 → 可交付目录的**真实导出执行器**。
     * 参数只有 projectId/runId/turnId/attemptId/targetToken（+ 可选 appId）；
     * 目标位置由主进程按 token 解析，渲染层不传任何路径。
     */
    exportAdoptedVersion(payload, callOptions) {
      const invoke = getExportBridge();
      if (typeof invoke !== 'function') {
        return Promise.resolve(failure('AGENT_RUNTIME_TOOL_MISSING', '桌面版导出执行器不可用（preload 未暴露导出执行器）'));
      }
      return invokeWith((inner) => invoke(inner), payload, callOptions);
    },
    get bridgeAvailable() {
      return Boolean(getBridge());
    },
    get exportExecutorAvailable() {
      return typeof getExportBridge() === 'function';
    },
  };

  for (const method of WORKSPACE_AGENT_METHODS) {
    facade[method] = (payload, callOptions) => call(method, payload, callOptions);
  }
  return Object.freeze(facade);
}

/** 默认单例：每次调用时解析当前 window，避免模块加载早于 preload 的场景。 */
export const workspaceAgent = createWorkspaceAgentFacade();

export default workspaceAgent;
