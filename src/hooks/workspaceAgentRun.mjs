/**
 * E1-C UI 外壳（T3）：Workspace Agent 工作区**状态机**（纯 JS，无 React、无 DOM）。
 *
 * 边界：
 * - 只经 `src/services/workspaceAgent` facade 调用（facade 由调用方注入，`options.facade`）；
 *   本模块**不读** `window.smartStore`、不拼 channel、不 require electron/node 内置模块；
 * - 不 mock 成功：facade 返回的 `{ok:false}` envelope 一律落成显式错误态，绝不私自补成功；
 * - 失败保留用户输入（目标页 / 参考图 / consent / 设想 / 提交说明），只追加错误；
 * - 请求防串：`runToken` + `candidateSeq` + `runId/attemptId/revision` 三重校验，
 *   过期响应（旧 run 的进度、旧 seq 的候选视图、revision 回退）一律丢弃并留痕 `candidateGuards`。
 *
 * 事实来源：`contracts/workspace-agent.v1.json`（payload/returns/errorCodes/directLifecycle）。
 */

import {
  WS_E_ROUND_ALLOWED_TARGET_PAGES,
  WS_LIMITS,
  WS_UI_ERROR_CODES,
  WS_VERIFICATION_EMPTY_TEXT,
  WS_EXPORT_HOST_MISSING_TEXT,
  WS_EXPORT_NOT_ADOPTED_TEXT,
  WS_EXPORT_EXPORTED_NOTE_TEXT,
  WS_EXPORT_TARGET_LABELS,
  WS_EXPORT_TARGET_TOKENS,
  WS_IMAGE_ASSET_REQUIRED_TEXT,
  WS_IMAGE_DESKTOP_REQUIRED_TEXT,
  WS_IMAGE_NOT_BOUND_RUN_TEXT,
  WS_IMAGE_PICK_FAILED_TEXT,
  WS_IMAGE_NOT_RUN_NOTICE,
  appendWorkspaceProgress,
  describeFailure,
  describeReferenceImage,
  evaluateCandidateAcceptance,
  formatBytes,
  normalizeCandidateView,
  normalizeERoundTargetPages,
  normalizeTurnBudget,
  pickERoundTargetPage,
  selectCandidateRejectionText,
  shortAssetId,
  windowWorkspaceProgress,
} from '../components/agent/workspace/workspaceModel.mjs';

const RUN_STATES = Object.freeze({
  IDLE: 'idle',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
});

const LIFECYCLE_LABELS = Object.freeze({
  undo: '撤销',
  redo: '重做',
  reopen: '重开项目',
});

function cloneBusy(busy, key, value) {
  return { ...busy, [key]: value };
}

function initialState(projectId, bridgeAvailable) {
  return {
    projectId,
    bridge: bridgeAvailable
      ? { available: true, code: null, message: '' }
      : {
        available: false,
        code: WS_UI_ERROR_CODES.bridgeMissing,
        message: '桌面版 Workspace Agent 桥不可用（AGENT_RUNTIME_TOOL_MISSING）',
      },
    pages: normalizeERoundTargetPages([]),
    targetPage: WS_E_ROUND_ALLOWED_TARGET_PAGES[0],
    utterance: '',
    image: null,
    consent: { granted: false, required: false },
    summary: '',
    run: null,
    runDispatchedImage: false,
    turnBudget: normalizeTurnBudget(null),
    turns: [],
    busy: Object.freeze({
      context: false,
      run: false,
      cancel: false,
      candidate: false,
      submit: false,
      adopt: false,
      lifecycle: false,
      export: false,
      verification: false,
      versions: false,
      exportBinding: false,
      image: false,
    }),
    projectVersion: {
      status: 'NOT_RUN',
      currentVersionId: null,
      previousVersionId: null,
      versionCount: 0,
      versions: [],
      note: '',
      at: null,
    },
    progress: { steps: [], hiddenCount: 0 },
    candidate: null,
    candidateStatus: 'NOT_RUN',
    candidateGuards: { requestSeq: 0, appliedSeq: 0, rejectedCount: 0, lastRejectedReason: null },
    submit: { status: 'NOT_RUN', data: null, at: null },
    partialConfirm: { required: false, confirmed: false },
    adopt: { status: 'NOT_RUN', data: null, at: null },
    lifecycle: { last: null },
    export: {
      status: 'NOT_RUN',
      versionId: null,
      treeDigest: null,
      exportTreeDigest: null,
      sourceExportTreeDigest: null,
      exportRelative: null,
      targetToken: null,
      targetName: null,
      fileCount: null,
      appidKind: null,
      code: null,
      note: '',
      at: null,
    },
    // T12：「同源导出」只读判据（adoptedVersionId + 源码树摘要 + 派生导出树摘要）。
    // 状态只用 NOT_ADOPTED / READY / MISSING / STALE / AGENT_RUNTIME_TOOL_MISSING —— 没有「已导出」这一态。
    exportBinding: {
      status: 'NOT_ADOPTED',
      adoptedVersionId: null,
      currentVersionId: null,
      sourceTreeDigest: null,
      exportTreeDigest: null,
      exportRelative: null,
      submissionExportTreeDigest: null,
      matchesSubmission: null,
      hostExecutor: 'MISSING',
      note: WS_EXPORT_NOT_ADOPTED_TEXT,
      at: null,
    },
    verification: { status: 'NOT_RUN', screenshots: [], note: '' },
    error: null,
    errorHistory: [],
    notices: [],
  };
}

/**
 * @param {object} options
 * @param {object} options.facade `createWorkspaceAgentFacade()` 的实例（测试注入 fake）
 * @param {string} options.projectId 当前项目 id
 * @param {() => string} [options.now] 时间源（测试可注入）
 * @param {(context:{projectId:string,versionId:string,treeDigest:string|null}) => any} [options.onExport]
 *        宿主导出执行器（T4 接到 Composer）；缺省时导出入口只显示 BLOCKED，不假装已导出。
 */
export function createWorkspaceAgentRun(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const facade = opts.facade || null;
  const projectId = typeof opts.projectId === 'string' ? opts.projectId : '';
  const now = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
  const onExport = typeof opts.onExport === 'function' ? opts.onExport : null;
  // T20：桌面资产链（pickImages → attachImages → assetId）由 App 以 factory 注入，
  // 面板/hook 自己不碰 window.smartStore、不碰 Electron。
  const pickImageAsset = typeof opts.pickReferenceImage === 'function' ? opts.pickReferenceImage : null;
  const bridgeAvailable = Boolean(facade)
    && (facade.bridgeAvailable === undefined ? true : facade.bridgeAvailable !== false);

  let state = initialState(projectId, bridgeAvailable);
  const listeners = new Set();
  const ignoredProgressRuns = new Set();
  let candidateSeq = 0;
  let candidateApplied = null;
  let runToken = 0;
  let disposed = false;
  let unsubscribeProgress = null;

  /** 把“被取代的 run”记下来：这些 run 的迟到进度事件一律丢弃。只保留最近一批，避免无界增长。 */
  function ignoreProgressRun(runId) {
    if (typeof runId !== 'string' || !runId) return;
    ignoredProgressRuns.add(runId);
    while (ignoredProgressRuns.size > 32) {
      const oldest = ignoredProgressRuns.values().next().value;
      ignoredProgressRuns.delete(oldest);
    }
  }

  function getState() {
    return state;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function setState(patch) {
    if (disposed) return state;
    state = { ...state, ...patch };
    for (const listener of Array.from(listeners)) {
      try {
        listener(state);
      } catch (error) {
        /* 单个订阅者失败不影响其它订阅者 */
      }
    }
    return state;
  }

  function setBusy(key, value) {
    setState({ busy: cloneBusy(state.busy, key, value) });
  }

  function pushNotice(kind, message) {
    const notice = { kind, message, at: now() };
    setState({ notices: [...state.notices, notice].slice(-12) });
    return notice;
  }

  function setError(input) {
    if (!input) {
      setState({ error: null });
      return null;
    }
    const described = describeFailure(input);
    const error = { ...described, at: now() };
    setState({ error, errorHistory: [...state.errorHistory, error].slice(-20) });
    return error;
  }

  function dismissError() {
    setState({ error: null });
  }

  function guardBridge() {
    if (state.bridge.available) return true;
    setError({
      code: WS_UI_ERROR_CODES.bridgeMissing,
      message: '桌面版 Workspace Agent 桥不可用（AGENT_RUNTIME_TOOL_MISSING）',
    });
    return false;
  }

  /** P2：真实导出执行器（`agent:export-adopted`）是否可用；没有就只能如实 MISSING。 */
  function hasExportExecutor() {
    return Boolean(facade) && typeof facade.exportAdoptedVersion === 'function';
  }

  /* ---------------------------------------------------------------- */
  /* 输入侧                                                            */
  /* ---------------------------------------------------------------- */

  function setTargetPage(id) {
    const picked = pickERoundTargetPage(state.pages, id);
    if (!picked.ok) {
      setError({ code: picked.code, message: picked.message });
      return picked;
    }
    setError(null);
    setState({ targetPage: picked.page.id });
    return { ok: true, page: picked.page };
  }

  function setUtterance(text) {
    const value = typeof text === 'string' ? text : '';
    setState({ utterance: value.slice(0, WS_LIMITS.maxUtteranceChars) });
  }

  function setSummary(text) {
    const value = typeof text === 'string' ? text : '';
    setState({ summary: value.slice(0, WS_LIMITS.maxSubmitSummaryChars) });
  }

  function setConsent(granted) {
    setState({ consent: { granted: Boolean(granted), required: Boolean(state.image) } });
  }

  /**
   * 选参考图：只做**本地校验 + 预览**（不上送、不落盘）。
   * 真正的 assetId 只能来自桌面既有资产链（`pickReferenceImage` → App 注入的
   * pickImages → attachImages → assetId）。没有 assetId 的图一律 READY 不了，
   * `run()` 也会再拦一次（E-F1：不许静默降级为纯文本）。
   */
  function selectReferenceImage(file) {
    if (!file || typeof file !== 'object') {
      setState({ image: null, consent: { granted: state.consent.granted, required: false } });
      return { ok: false, reason: 'missing' };
    }
    const bytes = Number(file.bytes !== undefined ? file.bytes : file.size);
    const mime = typeof file.mime === 'string' ? file.mime : (typeof file.type === 'string' ? file.type : '');
    const name = typeof file.name === 'string' && file.name ? file.name.slice(0, 120) : '参考图';
    const assetId = typeof file.assetId === 'string' && file.assetId ? file.assetId : null;
    const base = {
      name,
      bytes: Number.isFinite(bytes) ? bytes : 0,
      mime,
      previewUrl: typeof file.previewUrl === 'string' ? file.previewUrl : '',
      assetId,
      selectedAt: now(),
    };
    let image;
    if (mime && !WS_LIMITS.imageMimeTypes.includes(mime)) {
      image = {
        ...base,
        state: 'BLOCKED',
        code: WS_UI_ERROR_CODES.imageBlocked,
        reason: `只接受 ${WS_LIMITS.imageMimeTypes.join('/')}（当前 ${mime}）：视觉分析 BLOCKED`,
      };
    } else if (Number.isFinite(bytes) && bytes > WS_LIMITS.maxReferenceImageBytes) {
      image = {
        ...base,
        state: 'BLOCKED',
        code: WS_UI_ERROR_CODES.imageBlocked,
        reason: `参考图 ${formatBytes(bytes)} 超过 ${formatBytes(WS_LIMITS.maxReferenceImageBytes)} 上限：视觉分析 BLOCKED`,
      };
    } else if (!base.assetId) {
      // T20：只有本地 File 预览、没有资产 id 时**不许** READY（否则就是静默降级为纯文本）
      image = { ...base, state: 'BLOCKED', code: WS_UI_ERROR_CODES.imageAssetRequired, reason: WS_IMAGE_ASSET_REQUIRED_TEXT };
    } else {
      image = { ...base, state: 'READY', code: null, reason: '' };
    }
    setState({ image, consent: { granted: state.consent.granted, required: Boolean(image.assetId) } });
    if (image.state === 'BLOCKED') {
      setError({ code: image.code || WS_UI_ERROR_CODES.imageBlocked, message: image.reason });
      return { ok: false, reason: image.code === WS_UI_ERROR_CODES.imageAssetRequired ? 'asset-required' : 'blocked', image };
    }
    setError(null);
    return { ok: true, image };
  }

  function removeReferenceImage() {
    setState({ image: null, consent: { granted: state.consent.granted, required: false } });
    return { ok: true };
  }

  /** 外部附件链登记好的受控资产（如 T2 的 attachments 线）可直接绑上。 */
  function attachReferenceAsset(assetId, extra = {}) {
    if (typeof assetId !== 'string' || !assetId) {
      setError({ code: WS_UI_ERROR_CODES.imageAssetRequired, message: 'assetId 必须是既有资产 id（不是路径/base64）' });
      return { ok: false };
    }
    const image = {
      ...(state.image || { name: '参考图', bytes: 0, mime: '', previewUrl: '', selectedAt: now() }),
      assetId,
      state: 'READY',
      reason: '',
      caption: typeof extra.caption === 'string' ? extra.caption.slice(0, 120) : '',
    };
    setState({ image, consent: { granted: state.consent.granted, required: true } });
    return { ok: true, image };
  }

  /**
   * T20：走**既有资产链**选参考图。
   *
   * 桌面模式由 App 注入 `pickReferenceImage`（内部是
   * `projectService.pickImages(1)` → `attachImages(projectId,[token])` → `assets[0].assetId`
   * → `readAsset` 回读预览），本函数只负责把它落成显式状态：
   * - 成功 → `selectReferenceImage({name,bytes,mime,assetId})`，状态 READY 且带资产短引用；
   * - 用户取消 → 保持现状（旧图有 assetId 仍是 READY；旧图没 assetId 仍是 BLOCKED）；
   * - 失败/浏览器模式 → BLOCKED + 明确原因，绝不假装 READY，也不静默降级为纯文本。
   */
  async function pickReferenceImage() {
    if (state.busy.image) return null;
    setError(null);
    if (!guardBridge()) return null;
    if (!pickImageAsset) {
      const reason = WS_IMAGE_DESKTOP_REQUIRED_TEXT;
      setState({
        image: state.image
          ? { ...state.image, state: 'BLOCKED', code: WS_UI_ERROR_CODES.imageAssetRequired, reason }
          : {
            name: '参考图',
            bytes: 0,
            mime: '',
            previewUrl: '',
            assetId: null,
            selectedAt: now(),
            state: 'BLOCKED',
            code: WS_UI_ERROR_CODES.imageAssetRequired,
            reason,
          },
        consent: { granted: state.consent.granted, required: false },
      });
      setError({ code: WS_UI_ERROR_CODES.imageAssetRequired, message: reason });
      return { ok: false, reason: 'desktop-required' };
    }
    setBusy('image', true);
    let result = null;
    try {
      result = await pickImageAsset({ projectId });
    } finally {
      setBusy('image', false);
    }
    if (!result || result.ok !== true) {
      if (result && result.cancelled === true) {
        // 用户取消：保持现状（不把旧图升级成 READY，也不清空已登记资产）
        return { ok: false, cancelled: true };
      }
      const message = (result && result.message) || WS_IMAGE_PICK_FAILED_TEXT;
      const keepAsset = Boolean(state.image && state.image.assetId);
      setState({
        image: keepAsset
          ? state.image
          : {
            name: (result && result.name) || '参考图',
            bytes: 0,
            mime: '',
            previewUrl: '',
            assetId: null,
            selectedAt: now(),
            state: 'BLOCKED',
            code: WS_UI_ERROR_CODES.imageAssetRequired,
            reason: message,
          },
        consent: { granted: state.consent.granted, required: keepAsset },
      });
      setError({ code: WS_UI_ERROR_CODES.imageAssetRequired, message });
      return { ok: false, reason: (result && result.reason) || 'pick-failed' };
    }
    const asset = (result && result.asset) || {};
    const applied = selectReferenceImage({
      name: asset.name,
      bytes: asset.bytes,
      mime: asset.mime,
      assetId: asset.assetId,
      previewUrl: typeof result.previewUrl === 'string' ? result.previewUrl : '',
    });
    if (applied && applied.ok) {
      pushNotice('image-asset', `参考图已绑定项目资产（${shortAssetId(asset.assetId)}），平台只认这个 assetId`);
    }
    return applied;
  }

  /* ---------------------------------------------------------------- */
  /* 上下文 / 进度                                                     */
  /* ---------------------------------------------------------------- */

  async function refreshContext() {
    if (state.busy.context) return null;
    if (!guardBridge()) return null;
    setBusy('context', true);
    const envelope = await facade.getContext({ projectId });
    setBusy('context', false);
    if (!envelope || envelope.ok !== true) {
      setError(envelope);
      return envelope;
    }
    const data = envelope.data || {};
    const pages = normalizeERoundTargetPages(data.targetPages);
    const keep = pages.pages.find((page) => page.id === state.targetPage && page.enabled);
    setState({ pages, targetPage: keep ? keep.id : (pages.pages.find((page) => page.enabled) || {}).id || null });
    if (pages.rejected.length > 0) {
      pushNotice('pages-rejected', `平台返回了 8 页枚举外的页面 id：${pages.rejected.join('、')}（已忽略）`);
    }
    return envelope;
  }

  function handleProgress(event) {
    if (!event || typeof event !== 'object') return;
    if (disposed) return;
    if (projectId && typeof event.projectId === 'string' && event.projectId && event.projectId !== projectId) return;
    const eventRunId = typeof event.runId === 'string' ? event.runId : '';
    if (eventRunId && ignoredProgressRuns.has(eventRunId)) return;
    if (eventRunId && state.run && state.run.runId && eventRunId !== state.run.runId) {
      // 不属于当前 run 的进度不得污染当前进度条
      ignoreProgressRun(eventRunId);
      return;
    }
    if (state.run && state.run.runId && !eventRunId && typeof event.attemptId === 'string'
      && event.attemptId && state.run.attemptId && event.attemptId !== state.run.attemptId) {
      return;
    }
    const steps = appendWorkspaceProgress(state.progress.steps, event);
    const windowed = windowWorkspaceProgress(steps);
    setState({ progress: { steps: windowed.steps, hiddenCount: windowed.hiddenCount } });
  }

  /* ---------------------------------------------------------------- */
  /* 运行 / 取消                                                       */
  /* ---------------------------------------------------------------- */

  function recordRunFailure(envelope) {
    const described = describeFailure(envelope);
    const runState = described.kind === 'cancelled' ? RUN_STATES.CANCELLED : RUN_STATES.FAILED;
    setState({
      run: {
        runId: null,
        turnId: null,
        attemptId: null,
        state: runState,
        failedCode: described.code,
        startedAt: now(),
      },
      candidateStatus: 'NOT_RUN',
    });
    setError(envelope);
    return described;
  }

  async function run() {
    if (state.busy.run) return null;
    setError(null);
    if (!guardBridge()) return null;
    if (!state.targetPage) {
      setError({ code: WS_UI_ERROR_CODES.targetPageLocked, message: '还没有选择目标页面' });
      return null;
    }
    const utterance = typeof state.utterance === 'string' ? state.utterance.trim() : '';
    if (!utterance) {
      setError({ code: WS_UI_ERROR_CODES.utteranceRequired, message: '设想为空：先写一句“想怎么改”，空白设想不发起模型调用' });
      return null;
    }
    // T20/E-F1：已选参考图但没拿到项目资产 assetId → **一律拦下**（不再「界面 READY、实际发纯文本」）。
    // 这里没有「确认本轮纯文本运行」这类绕过口子：要跑纯文本，先「移除已选参考图」，
    // 那时 `image=null`，视觉分析如实标 NOT_RUN（见下方 notice）。
    if (state.image) {
      const assetId = typeof state.image.assetId === 'string' ? state.image.assetId : '';
      const blocked = state.image.state === 'BLOCKED';
      const assetReason = !assetId && (!blocked || state.image.code === WS_UI_ERROR_CODES.imageAssetRequired);
      if (blocked || !assetId) {
        setError({
          code: assetReason
            ? WS_UI_ERROR_CODES.imageAssetRequired
            : (state.image.code || WS_UI_ERROR_CODES.imageBlocked),
          message: assetReason
            ? WS_IMAGE_NOT_BOUND_RUN_TEXT
            : (state.image.reason || '参考图不可用（BLOCKED）'),
        });
        return null;
      }
      if (!state.consent.granted) {
        setError({
          code: WS_UI_ERROR_CODES.consentRequired,
          message: '已选参考图但未勾选同意：不允许把图发给模型（UI_CONSENT_REQUIRED）',
        });
        return null;
      }
    }

    const token = ++runToken;
    const payload = { projectId, targetPage: state.targetPage, utterance };
    const imageAssetId = state.image && typeof state.image.assetId === 'string' ? state.image.assetId : '';
    if (imageAssetId) payload.imageAssetIds = [imageAssetId];
    const dispatchedImage = Boolean(payload.imageAssetIds);
    // 完全没选图 → 允许纯文本运行，但必须如实留痕「视觉分析 NOT_RUN」，不许声称按图修改。
    if (!dispatchedImage) pushNotice('image-not-run', WS_IMAGE_NOT_RUN_NOTICE);

    if (state.run && state.run.runId) ignoreProgressRun(state.run.runId);
    setBusy('run', true);
    setState({
      run: null,
      runDispatchedImage: dispatchedImage,
      progress: { steps: [], hiddenCount: 0 },
      candidate: null,
      candidateStatus: 'NOT_RUN',
      submit: { status: 'NOT_RUN', data: null, at: null },
      partialConfirm: { required: false, confirmed: false },
      adopt: { status: 'NOT_RUN', data: null, at: null },
      export: { status: 'NOT_RUN', versionId: null, treeDigest: null, note: '', at: null },
      verification: { status: 'NOT_RUN', screenshots: [], note: '' },
    });
    candidateApplied = null;

    const envelope = await facade.runTurn(payload);
    if (token !== runToken) return envelope;
    setBusy('run', false);
    if (!envelope || envelope.ok !== true) {
      recordRunFailure(envelope);
      return envelope;
    }

    const data = envelope.data || {};
    setState({
      run: {
        runId: typeof data.runId === 'string' ? data.runId : '',
        turnId: typeof data.turnId === 'string' ? data.turnId : '',
        attemptId: typeof data.attemptId === 'string' ? data.attemptId : '',
        revision: Number.isInteger(data.revision) ? data.revision : 1,
        baseVersionId: typeof data.baseVersionId === 'string' ? data.baseVersionId : null,
        baseTreeDigest: typeof data.baseTreeDigest === 'string' ? data.baseTreeDigest : null,
        targetPage: typeof data.targetPage === 'string' ? data.targetPage : state.targetPage,
        operation: typeof data.operation === 'string' ? data.operation : null,
        subject: typeof data.subject === 'string' ? data.subject : null,
        attemptState: data.attempt && typeof data.attempt === 'object' ? data.attempt : null,
        imageDispatched: dispatchedImage,
        state: RUN_STATES.SUCCEEDED,
        startedAt: now(),
      },
    });
    await refreshAttempt();
    await refreshCandidate();
    return envelope;
  }

  /**
   * continueTurn（修复回合）：只给 5 个键，repair 上下文由主进程按落盘证据自建。
   * 预算用尽（turnLimitReached）或在途（inFlight）时**不发送**，如实显示额度事实。
   */
  async function continueTurn(text) {
    if (state.busy.run) return null;
    setError(null);
    if (!guardBridge()) return null;
    if (!state.run || !state.run.runId) {
      setError({ code: WS_UI_ERROR_CODES.notRun, message: '还没有运行记录（NOT_RUN）：先跑一次再追加修复回合' });
      return null;
    }
    if (state.turnBudget.inFlight) {
      setError({ code: 'AGENT_ATTEMPT_BUSY', message: '该 attempt 已有回合在跑（AGENT_ATTEMPT_BUSY）：禁止重试补发' });
      return null;
    }
    if (state.turnBudget.turnLimitReached) {
      setError({ code: 'AGENT_TURN_LIMIT', message: '回合额度已用尽（AGENT_TURN_LIMIT）：第 3 次起恒被拒，没有免费重试' });
      return null;
    }
    const utterance = typeof text === 'string' && text.trim()
      ? text.trim().slice(0, WS_LIMITS.maxUtteranceChars)
      : `请按四项冻结检查的失败项继续修复目标页 ${state.run.targetPage || state.targetPage}`;
    const before = {
      revision: state.candidate ? state.candidate.revision : state.run.revision,
      treeDigest: state.candidate ? state.candidate.treeDigest : state.run.baseTreeDigest,
    };
    setBusy('run', true);
    const envelope = await facade.continueTurn({
      projectId,
      runId: state.run.runId,
      turnId: state.run.turnId,
      attemptId: state.run.attemptId,
      utterance,
    });
    setBusy('run', false);
    if (!envelope || envelope.ok !== true) {
      const described = describeFailure(envelope);
      setError(envelope);
      setState({
        turns: [...state.turns, {
          turnNumber: null,
          status: 'FAILED',
          code: described.code,
          at: now(),
          before,
        }].slice(-8),
      });
      return envelope;
    }
    const data = envelope.data || {};
    const attempt = data.attempt && typeof data.attempt === 'object' ? data.attempt : {};
    setState({
      turnBudget: normalizeTurnBudget({
        ...state.turnBudget,
        directTurns: Number.isInteger(state.turnBudget.directTurns) ? state.turnBudget.directTurns + 1 : null,
        remainingTurns: Number.isInteger(state.turnBudget.remainingTurns) ? Math.max(0, state.turnBudget.remainingTurns - 1) : null,
        inFlight: false,
      }),
      turns: [...state.turns, {
        turnNumber: Number.isInteger(data.turnNumber) ? data.turnNumber : null,
        status: 'OK',
        usage: data.usage && typeof data.usage === 'object' ? data.usage : null,
        checksRerunRequired: data.checksRerunRequired === true,
        invalidatedChecks: Array.isArray(data.invalidatedChecks) ? data.invalidatedChecks.slice(0, 20) : [],
        before,
        after: {
          revision: Number.isInteger(attempt.revision) ? attempt.revision : null,
          treeDigest: typeof attempt.treeDigest === 'string' ? attempt.treeDigest : null,
        },
        at: now(),
      }].slice(-8),
    });
    pushNotice('continue-turn', `修复回合 #${Number.isInteger(data.turnNumber) ? data.turnNumber : '?'} 完成：revision/treeDigest 已在候选区更新`);
    await refreshAttempt();
    await refreshCandidate();
    return envelope;
  }

  async function cancel() {
    if (state.busy.cancel) return null;
    setError(null);
    if (!state.run || !state.run.runId) {
      setError({ code: WS_UI_ERROR_CODES.notRun, message: '还没有运行中的任务可以取消（NOT_RUN）' });
      return null;
    }
    if (!guardBridge()) return null;
    setBusy('cancel', true);
    const envelope = await facade.cancelRun({ projectId, runId: state.run.runId });
    setBusy('cancel', false);
    if (!envelope || envelope.ok !== true) {
      setError(envelope);
      return envelope;
    }
    const data = envelope.data || {};
    if (data.state === 'too-late') {
      pushNotice('cancel-too-late', '已提交/已采用（too-late）：取消不生效，也不回滚任何事实，不冒充失败');
    } else if (data.state === 'requested') {
      pushNotice('cancel-requested', '取消请求已登记：在途调用结束后生效（in-flight 不写半套元数据/证据）');
    } else if (data.cancelled === true) {
      setState({ run: { ...state.run, state: RUN_STATES.CANCELLED } });
      pushNotice('cancelled', '已取消（AGENT_CANCELLED）：候选树摘要不变，输入保留');
      await refreshCandidate();
    }
    return envelope;
  }

  /* ---------------------------------------------------------------- */
  /* 候选视图（请求防串）                                              */
  /* ---------------------------------------------------------------- */

  /**
   * 读 attempt 状态视图（`getAttempt`）：只取只读事实 `turnBudget`。
   * UI 不自己算预算、不 sleep：`inFlight` / `turnLimitReached` 全由平台给。
   */
  async function refreshAttempt() {
    if (!state.run || !state.run.runId) return null;
    if (!guardBridge()) return null;
    const envelope = await facade.getAttempt({
      projectId,
      runId: state.run.runId,
      turnId: state.run.turnId,
      attemptId: state.run.attemptId,
    });
    if (!envelope || envelope.ok !== true) return envelope;
    const data = envelope.data || {};
    setState({ turnBudget: normalizeTurnBudget(data.turnBudget) });
    return envelope;
  }

  /**
   * 读**项目当前版本指针**（`agent:versions`，已在 facade 的 24 个方法里）。
   *
   * 为什么单独抽出来：面板不自己记版本状态（不复制 `currentVersion`），
   * 只把主进程认定的指针与既有版本列表读回来显示；undo/redo/reopen 之后也靠它刷新。
   */
  async function refreshVersions() {
    if (state.busy.versions) return null;
    if (!guardBridge()) return null;
    setBusy('versions', true);
    const envelope = await facade.versions({ projectId });
    setBusy('versions', false);
    if (!envelope || envelope.ok !== true) {
      const described = describeFailure(envelope);
      setState({
        projectVersion: {
          ...state.projectVersion,
          status: 'FAILED',
          note: `${described.code || '读取失败'}：${described.message}`,
          at: now(),
        },
      });
      setError(envelope);
      return envelope;
    }
    const data = envelope.data || {};
    const listed = Array.isArray(data.versions) ? data.versions : [];
    const versions = listed
      .filter((entry) => entry && typeof entry.versionId === 'string')
      .slice(0, 20)
      .map((entry) => ({
        versionId: entry.versionId,
        parentVersionId: typeof entry.parentVersionId === 'string' ? entry.parentVersionId : null,
        isCurrent: entry.isCurrent === true,
        treeDigest: typeof entry.treeDigest === 'string' ? entry.treeDigest : null,
        fileCount: Number.isInteger(entry.fileCount) ? entry.fileCount : null,
      }));
    const currentVersionId = typeof data.currentVersionId === 'string' ? data.currentVersionId : null;
    setState({
      projectVersion: {
        status: currentVersionId ? 'READY' : 'MISSING',
        currentVersionId,
        previousVersionId: typeof data.previousVersionId === 'string' ? data.previousVersionId : null,
        versionCount: versions.length,
        versions,
        note: currentVersionId ? '' : '项目还没有任何版本（MISSING）：先跑一次候选并采用',
        at: now(),
      },
    });
    return envelope;
  }

  function recordGuardRejection(reason) {
    setState({
      candidateGuards: {
        ...state.candidateGuards,
        rejectedCount: state.candidateGuards.rejectedCount + 1,
        lastRejectedReason: reason,
      },
    });
  }

  async function refreshCandidate() {
    if (!state.run || !state.run.runId) {
      setError({ code: WS_UI_ERROR_CODES.notRun, message: '还没有运行记录，无法读取候选视图（NOT_RUN）' });
      return null;
    }
    if (!guardBridge()) return null;
    const current = {
      projectId,
      runId: state.run.runId,
      turnId: state.run.turnId,
      attemptId: state.run.attemptId,
    };
    const seq = ++candidateSeq;
    setBusy('candidate', true);
    setState({
      candidateStatus: state.candidate ? 'READY' : 'LOADING',
      candidateGuards: { ...state.candidateGuards, requestSeq: seq },
    });
    const envelope = await facade.getCandidateView(current);
    if (seq !== candidateSeq) {
      // 已经有更新的请求发出：这次响应一律丢弃（旧响应不得覆盖新候选）
      recordGuardRejection('superseded');
      pushNotice('stale-response', selectCandidateRejectionText('superseded'));
      return envelope;
    }
    setBusy('candidate', false);
    if (!envelope || envelope.ok !== true) {
      setError(envelope);
      setState({ candidateStatus: state.candidate ? 'READY' : 'FAILED' });
      return envelope;
    }
    const decision = evaluateCandidateAcceptance({
      seq,
      latestSeq: candidateSeq,
      current,
      incoming: envelope.data,
      applied: candidateApplied,
    });
    if (!decision.accepted) {
      recordGuardRejection(decision.reason);
      pushNotice('stale-response', selectCandidateRejectionText(decision.reason));
      return envelope;
    }
    const candidate = normalizeCandidateView(envelope.data);
    candidateApplied = {
      runId: candidate.runId,
      attemptId: candidate.attemptId,
      revision: candidate.revision,
      seq,
    };
    setState({
      candidate,
      candidateStatus: 'READY',
      candidateGuards: {
        ...state.candidateGuards,
        requestSeq: candidateSeq,
        appliedSeq: seq,
      },
    });
    return envelope;
  }

  /* ---------------------------------------------------------------- */
  /* 提交 / partial 二次确认 / 采用                                    */
  /* ---------------------------------------------------------------- */

  async function submit(summary) {
    if (state.busy.submit) return null;
    setError(null);
    if (!guardBridge()) return null;
    if (!state.run || !state.run.runId) {
      setError({ code: WS_UI_ERROR_CODES.notRun, message: '还没有候选可以提交（NOT_RUN）：先运行一次' });
      return null;
    }
    if (state.turnBudget.inFlight) {
      setError({ code: 'AGENT_ATTEMPT_BUSY', message: '该 attempt 已有回合在跑（AGENT_ATTEMPT_BUSY）：inFlight=true 时不得提交' });
      return null;
    }
    const text = typeof summary === 'string'
      ? summary.slice(0, WS_LIMITS.maxSubmitSummaryChars)
      : (state.summary || '');
    const token = ++runToken;
    setBusy('submit', true);
    const envelope = await facade.submitCandidate({
      projectId,
      runId: state.run.runId,
      turnId: state.run.turnId,
      attemptId: state.run.attemptId,
      targetPage: state.run.targetPage || state.targetPage,
      ...(text ? { summary: text } : {}),
    });
    if (token !== runToken) return envelope;
    setBusy('submit', false);
    if (!envelope || envelope.ok !== true) {
      setState({ submit: { status: 'FAILED', data: null, at: now() } });
      const described = describeFailure(envelope);
      // 门禁/证据类失败优先用候选视图的 blockReasons（更接近真相）
      if (state.candidate && state.candidate.blockReasons.length > 0) {
        const first = state.candidate.blockReasons[0];
        setError({ code: described.code, message: `${described.message}｜${first.code}: ${first.message}` });
      } else {
        setError(envelope);
      }
      return envelope;
    }
    const data = envelope.data || {};
    const submission = {
      candidateId: typeof data.candidateId === 'string' ? data.candidateId : null,
      revision: Number.isInteger(data.revision) ? data.revision : null,
      treeDigest: typeof data.treeDigest === 'string' ? data.treeDigest : null,
      exportRelative: typeof data.exportRelative === 'string' ? data.exportRelative : null,
      exportTreeDigest: typeof data.exportTreeDigest === 'string' ? data.exportTreeDigest : null,
      targetPage: typeof data.targetPage === 'string' ? data.targetPage : null,
      status: typeof data.status === 'string' ? data.status : 'submitted',
      partial: data.partial === true,
    };
    setState({
      submit: { status: 'SUBMITTED', data: submission, at: now() },
      partialConfirm: { required: submission.partial, confirmed: false },
    });
    if (submission.partial) {
      pushNotice('partial', '提交结果 partial=true：微信验证/一致性未完成 ≠ 通过，采用前必须二次确认');
    }
    await refreshCandidate();
    return envelope;
  }

  function confirmPartial(confirmed) {
    setState({ partialConfirm: { required: state.partialConfirm.required, confirmed: Boolean(confirmed) } });
    if (confirmed) setError(null);
    return state.partialConfirm;
  }

  async function adopt() {
    if (state.busy.adopt) return null;
    setError(null);
    if (!guardBridge()) return null;
    if (state.submit.status !== 'SUBMITTED') {
      setError({ code: WS_UI_ERROR_CODES.notRun, message: '还没有提交过的候选（NOT_RUN）：提交成功后才能采用' });
      return null;
    }
    if (state.turnBudget.inFlight) {
      setError({ code: 'AGENT_ATTEMPT_BUSY', message: '该 attempt 已有回合在跑（AGENT_ATTEMPT_BUSY）：inFlight=true 时不得采用' });
      return null;
    }
    if (state.partialConfirm.required && !state.partialConfirm.confirmed) {
      setError({
        code: WS_UI_ERROR_CODES.partialConfirmRequired,
        message: 'submission.partial=true：请先勾选二次确认（已知是不完整候选仍要采用）再采用',
      });
      return null;
    }
    if (state.candidate && state.candidate.canAdopt === false && state.candidate.blockReasons.length > 0) {
      const first = state.candidate.blockReasons[0];
      setError({ code: first.code, message: first.message });
      return null;
    }
    const token = ++runToken;
    setBusy('adopt', true);
    const envelope = await facade.adoptAttempt({
      projectId,
      runId: state.run.runId,
      turnId: state.run.turnId,
      attemptId: state.run.attemptId,
      targetPage: state.run.targetPage || state.targetPage,
      ...(state.partialConfirm.required ? { partialConfirmed: true } : {}),
    });
    if (token !== runToken) return envelope;
    setBusy('adopt', false);
    if (!envelope || envelope.ok !== true) {
      setState({ adopt: { status: 'FAILED', data: null, at: now() } });
      setError(envelope);
      return envelope;
    }
    const data = envelope.data || {};
    const adoption = {
      currentVersionId: typeof data.currentVersionId === 'string' ? data.currentVersionId : null,
      previousVersionId: typeof data.previousVersionId === 'string' ? data.previousVersionId : null,
      adoptedVersionId: typeof data.adoptedVersionId === 'string' ? data.adoptedVersionId : null,
      treeDigest: typeof data.treeDigest === 'string' ? data.treeDigest : null,
      targetPage: typeof data.targetPage === 'string' ? data.targetPage : null,
      partialConfirmed: state.partialConfirm.required ? state.partialConfirm.confirmed : false,
    };
    setState({ adopt: { status: 'ADOPTED', data: adoption, at: now() } });
    pushNotice('adopted', `已采用：当前版本 ${adoption.currentVersionId || '未知'}（旧版本 ${adoption.previousVersionId || '无'}）`);
    await refreshAttempt();
    await refreshCandidate();
    await refreshVersions();
    // T12：采用后用 get-attempt 读回 adopt 期重算的导出树摘要，形成只读「同源导出」判据
    await refreshExportBinding();
    return envelope;
  }

  /* ---------------------------------------------------------------- */
  /* 撤销 / 重做 / 重开 / 导出 / 验证证据                              */
  /* ---------------------------------------------------------------- */

  async function lifecycleCall(action) {
    if (state.busy.lifecycle) return null;
    setError(null);
    if (!guardBridge()) return null;
    if (typeof facade[action] !== 'function') {
      setError({ code: WS_UI_ERROR_CODES.bridgeMissing, message: `桥未提供 ${action}` });
      return null;
    }
    setBusy('lifecycle', true);
    const envelope = await facade[action]({ projectId });
    setBusy('lifecycle', false);
    if (!envelope || envelope.ok !== true) {
      setState({ lifecycle: { last: { action, status: 'FAILED', at: now(), code: (envelope && envelope.code) || null } } });
      setError(envelope);
      return envelope;
    }
    const data = envelope.data || {};
    setState({
      lifecycle: {
        last: {
          action,
          status: 'OK',
          currentVersionId: typeof data.currentVersionId === 'string' ? data.currentVersionId : null,
          previousVersionId: typeof data.previousVersionId === 'string' ? data.previousVersionId : null,
          redoVersionId: typeof data.redoVersionId === 'string' ? data.redoVersionId : null,
          treeDigest: typeof data.treeDigest === 'string' ? data.treeDigest : null,
          fileCount: Number.isInteger(data.fileCount) ? data.fileCount : null,
          at: now(),
        },
      },
    });
    pushNotice('lifecycle', `${LIFECYCLE_LABELS[action]}完成：当前版本 ${typeof data.currentVersionId === 'string' ? data.currentVersionId : '未知'}`);
    if (state.run && state.run.runId) await refreshCandidate();
    // 版本指针以主进程为准：撤销/重做/重开后重新读一次，面板不自己算
    await refreshVersions();
    // T12：指针一变，「同源导出」判据要么失效（STALE）要么跟着更新，必须同步重读
    await refreshExportBinding();
    return envelope;
  }

  function undo() {
    return lifecycleCall('undo');
  }

  function redo() {
    return lifecycleCall('redo');
  }

  function reopen() {
    return lifecycleCall('reopen');
  }

  /**
   * T12：只读「同源导出」判据。
   *
   * 事实来源只有两个既有方法：
   * - `versions`（`agent:versions`）→ 版本指针，判断“采用的版本是否仍是当前版本”；
   * - `getAttempt`（`agent:get-attempt`）→ 采用期**按当前派生导出树重算并四方比对通过**的
   *   `exportTreeDigest` / `exportRelative`，以及候选源码树 `treeDigest`。
   *
   * 24 个 facade 方法里没有“按 adopted 版本再导出一次”的命令，`agent:versions` 也不含导出树摘要，
   * 所以“同源导出”只能表达成 digest 绑定 + 导出走项目既有入口；本函数**永不**产出“已导出”。
   */
  async function refreshExportBinding() {
    const adoptedData = state.adopt && state.adopt.data ? state.adopt.data : null;
    const adoptedVersionId = adoptedData
      ? (adoptedData.adoptedVersionId || adoptedData.currentVersionId || null)
      : null;

    if (!bridgeAvailable) {
      setState({
        exportBinding: {
          ...state.exportBinding,
          status: 'AGENT_RUNTIME_TOOL_MISSING',
          hostExecutor: 'MISSING',
          note: '桥不可用（AGENT_RUNTIME_TOOL_MISSING）',
          at: now(),
        },
      });
      return null;
    }

    if (state.adopt.status !== 'ADOPTED' || !adoptedVersionId) {
      setState({
        exportBinding: {
          status: 'NOT_ADOPTED',
          adoptedVersionId: null,
          currentVersionId: (state.projectVersion && state.projectVersion.currentVersionId) || null,
          sourceTreeDigest: null,
          exportTreeDigest: null,
          exportRelative: null,
          submissionExportTreeDigest: null,
          matchesSubmission: null,
          hostExecutor: (onExport || hasExportExecutor()) ? 'READY' : 'MISSING',
          note: WS_EXPORT_NOT_ADOPTED_TEXT,
          at: now(),
        },
      });
      return null;
    }

    setBusy('exportBinding', true);
    const attemptEnvelope = state.run && state.run.runId
      ? await facade.getAttempt({
        projectId,
        runId: state.run.runId,
        turnId: state.run.turnId,
        attemptId: state.run.attemptId,
      })
      : null;
    const listed = await facade.versions({ projectId });
    setBusy('exportBinding', false);

    const attemptData = attemptEnvelope && attemptEnvelope.ok === true ? (attemptEnvelope.data || {}) : {};
    const versionsData = listed && listed.ok === true ? (listed.data || {}) : {};
    const submission = attemptData.verification && attemptData.verification.submission
      ? attemptData.verification.submission
      : null;
    const asText = (value) => (typeof value === 'string' && value !== '' ? value : null);

    const sourceTreeDigest = asText(attemptData.treeDigest) || asText(adoptedData.treeDigest);
    const submissionExportTreeDigest = submission ? asText(submission.exportTreeDigest) : null;
    const exportTreeDigest = asText(attemptData.exportTreeDigest) || submissionExportTreeDigest;
    const exportRelative = asText(attemptData.exportRelative) || (submission ? asText(submission.exportRelative) : null);
    const currentVersionId = asText(versionsData.currentVersionId)
      || (state.adopt.data && asText(state.adopt.data.currentVersionId))
      || (state.projectVersion && state.projectVersion.currentVersionId)
      || null;

    let status = 'READY';
    let note = '';
    if (!exportTreeDigest) {
      status = 'MISSING';
      note = 'getAttempt 与提交证据里都没有 exportTreeDigest：同源无法证明，不显示「已导出」';
    } else if (currentVersionId && currentVersionId !== adoptedVersionId) {
      status = 'STALE';
      note = `当前版本指针是 ${currentVersionId}，不是被采用的 ${adoptedVersionId}（撤销/重做/重开后判据失效，需重新采用）`;
    } else if (submissionExportTreeDigest && exportTreeDigest !== submissionExportTreeDigest) {
      status = 'STALE';
      note = '采用期导出树摘要与提交证据不一致（exportTreeDigest 变了）：按陈旧处理，需重跑检查并重新提交';
    }

    setState({
      exportBinding: {
        status,
        adoptedVersionId,
        currentVersionId,
        sourceTreeDigest,
        exportTreeDigest,
        exportRelative,
        submissionExportTreeDigest,
        matchesSubmission: submissionExportTreeDigest && exportTreeDigest
          ? submissionExportTreeDigest === exportTreeDigest
          : null,
        hostExecutor: (onExport || hasExportExecutor()) ? 'READY' : 'MISSING',
        note,
        at: now(),
      },
    });
    return attemptEnvelope;
  }

  /**
   * 导出入口：只复用既有 facade 方法（`versions` 复核版本指针 + `getAttempt` 读导出树判据），
   * 不新增 IPC、不伪造导出成功。真正把导出物交给用户是宿主的执行器（`onExport`）；
   * 宿主没接就落成 MISSING（面板只给判据），任何分支都不出现“已导出”。
   */
  async function exportCandidate() {
    if (state.busy.export) return null;
    setError(null);
    if (!guardBridge()) return null;
    if (state.adopt.status !== 'ADOPTED') {
      // 未采用：明确“无导出判据”，不写笼统 BLOCKED（也不需要读 versions/getAttempt）
      await refreshExportBinding();
      setError({ code: WS_UI_ERROR_CODES.notRun, message: WS_EXPORT_NOT_ADOPTED_TEXT });
      setState({ export: { ...state.export, status: 'NOT_ADOPTED', note: WS_EXPORT_NOT_ADOPTED_TEXT, at: now() } });
      return null;
    }
    const adoptedVersionId = (state.adopt.data && (state.adopt.data.adoptedVersionId || state.adopt.data.currentVersionId)) || null;
    if (!adoptedVersionId) {
      setError({ code: WS_UI_ERROR_CODES.exportBlocked, message: '采用结果里没有版本 id：无法定位导出树' });
      return null;
    }
    setBusy('export', true);
    const envelope = await refreshExportBinding();
    setBusy('export', false);
    const binding = state.exportBinding;
    const base = {
      versionId: adoptedVersionId,
      treeDigest: binding.sourceTreeDigest,
      exportTreeDigest: binding.exportTreeDigest,
      exportRelative: binding.exportRelative,
      at: now(),
    };
    if (binding.status === 'STALE') {
      const error = { code: WS_UI_ERROR_CODES.exportStale, message: binding.note || '导出判据已陈旧' };
      setError(error);
      setState({ export: { ...base, status: 'STALE', note: error.message } });
      return { ok: false, ...error };
    }
    if (binding.status !== 'READY') {
      const status = binding.status === 'MISSING' ? 'MISSING' : 'BLOCKED';
      const message = binding.note || `${binding.status}：没有可用的导出判据`;
      setState({ export: { ...base, status, note: message } });
      return { ok: false, code: WS_UI_ERROR_CODES.exportBlocked, message };
    }
    // P2/E-CLOSE：两条路都不伪造结果。
    // - 宿主注入了 onExport → 保持既有语义（把判据交给宿主，状态 REQUESTED，不写已导出）；
    // - 否则走平台新增的真实执行器 `agent:export-adopted`（adopted 版本树 → 受控目标位置 token）。
    if (!onExport) {
      if (!hasExportExecutor()) {
        setState({ export: { ...base, status: 'MISSING', note: WS_EXPORT_HOST_MISSING_TEXT } });
        return { ok: false, code: WS_UI_ERROR_CODES.exportBlocked, message: WS_EXPORT_HOST_MISSING_TEXT };
      }
      return exportAdoptedVersion(base, adoptedVersionId);
    }
    let requested = null;
    try {
      requested = await onExport({
        projectId,
        versionId: adoptedVersionId,
        treeDigest: binding.sourceTreeDigest,
        exportTreeDigest: binding.exportTreeDigest,
        exportRelative: binding.exportRelative,
      });
    } catch (error) {
      const message = '宿主导出执行器抛错：本次没有产生导出物';
      setError({ code: WS_UI_ERROR_CODES.exportBlocked, message });
      setState({ export: { ...base, status: 'FAILED', note: message } });
      return { ok: false, code: WS_UI_ERROR_CODES.exportBlocked, message };
    }
    setState({
      export: {
        ...base,
        status: 'REQUESTED',
        note: `已把导出请求交给宿主执行器（版本 ${adoptedVersionId}，导出树 ${binding.exportTreeDigest}）；导出是否成功以宿主结果为准`,
      },
    });
    return { ok: true, requested, envelope };
  }

  /**
   * P2/E-CLOSE：adopted 版本树 → 可交付目录的**真实**导出执行器。
   *
   * 状态口径（不许预写）：
   * - 调用前只写 `RUNNING`（来自真实点击）；
   * - 只有主进程返回 `status=EXPORTED` 且带目标目录名 + 文件数 + 导出树摘要，才写 `EXPORTED`；
   * - 失败一律保留真实错误码与原因（STALE/MISSING/BLOCKED/FAILED/CANCELLED），绝不写「已导出」。
   * 目标位置只传既有 token（由主进程解析），渲染层不拼任何路径。
   */
  async function exportAdoptedVersion(base, adoptedVersionId) {
    const run = state.run || {};
    if (!run.runId || !run.turnId || !run.attemptId) {
      const message = '没有 run/turn/attempt 身份：导出需要 adopted attempt（NOT_RUN）';
      setError({ code: WS_UI_ERROR_CODES.notRun, message });
      setState({ export: { ...base, status: 'BLOCKED', code: WS_UI_ERROR_CODES.notRun, note: message } });
      return { ok: false, code: WS_UI_ERROR_CODES.notRun, message };
    }
    const targetToken = WS_EXPORT_TARGET_TOKENS[0];
    setBusy('export', true);
    setState({
      export: {
        ...base,
        status: 'RUNNING',
        code: null,
        targetToken,
        note: `正在把 adopted 版本 ${adoptedVersionId} 的派生导出树复制到${WS_EXPORT_TARGET_LABELS[targetToken] || targetToken}（token=${targetToken}）`,
      },
    });
    let envelope = null;
    try {
      envelope = await facade.exportAdoptedVersion({
        projectId,
        runId: run.runId,
        turnId: run.turnId,
        attemptId: run.attemptId,
        targetToken,
      });
    } finally {
      setBusy('export', false);
    }
    if (!envelope || envelope.ok !== true) {
      const described = describeFailure(envelope);
      const status = described.kind === 'stale'
        ? 'STALE'
        : described.kind === 'cancelled'
          ? 'CANCELLED'
          : described.kind === 'missing' || described.kind === 'bridge-missing'
            ? 'MISSING'
            : 'FAILED';
      const note = `${described.label}：${described.message}`;
      setError({ code: described.code, message: described.message });
      setState({ export: { ...base, status, code: described.code, targetToken, note } });
      return envelope || { ok: false, code: described.code, message: described.message };
    }
    const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {};
    const targetName = typeof data.targetName === 'string' ? data.targetName : null;
    const executedDigest = typeof data.exportTreeDigest === 'string' ? data.exportTreeDigest : null;
    const fileCount = Number.isInteger(data.fileCount) ? data.fileCount : 0;
    // fail-closed：没有「真实导出事实」三件套，绝不写 EXPORTED（只报主进程说了什么）
    if (data.status !== 'EXPORTED' || !targetName || !executedDigest || fileCount <= 0) {
      const message = '主进程没有返回完整导出事实（目标目录名/文件数/导出树摘要），按失败处理：本次不写 EXPORTED';
      setError({ code: WS_UI_ERROR_CODES.exportBlocked, message });
      setState({ export: { ...base, status: 'FAILED', code: WS_UI_ERROR_CODES.exportBlocked, targetToken, note: message } });
      return { ok: false, code: WS_UI_ERROR_CODES.exportBlocked, message };
    }
    const appidKind = data.appid && typeof data.appid.kind === 'string' ? data.appid.kind : 'unknown';
    const note = `真实导出事实：目标目录 ${targetName}，文件 ${fileCount} 个，导出树摘要 ${executedDigest}`
      + `（AppID：${appidKind}）｜${WS_EXPORT_EXPORTED_NOTE_TEXT}`;
    setState({
      export: {
        ...base,
        status: 'EXPORTED',
        code: null,
        targetToken: typeof data.targetToken === 'string' ? data.targetToken : targetToken,
        targetName,
        fileCount,
        exportTreeDigest: executedDigest,
        sourceExportTreeDigest: typeof data.sourceExportTreeDigest === 'string' ? data.sourceExportTreeDigest : base.exportTreeDigest,
        appidKind,
        note,
      },
    });
    pushNotice('export-adopted', `adopted 版本 ${adoptedVersionId} 已导出到目录 ${targetName}（文件 ${fileCount} 个）`);
    return envelope;
  }

  /** 真实微信截图只认 `readVerification` 返回的证据；没有就 BLOCKED，不用预览图顶替。 */
  async function refreshVerification() {
    if (state.busy.verification) return null;
    setError(null);
    if (!guardBridge()) return null;
    if (!state.run || !state.run.runId) {
      setError({ code: WS_UI_ERROR_CODES.notRun, message: '还没有运行记录，读不到验证证据（NOT_RUN）' });
      return null;
    }
    setBusy('verification', true);
    const envelope = await facade.readVerification({
      projectId,
      runId: state.run.runId,
      turnId: state.run.turnId,
      attemptId: state.run.attemptId,
      source: 'attempt',
    });
    setBusy('verification', false);
    if (!envelope || envelope.ok !== true) {
      const described = describeFailure(envelope);
      setState({
        verification: {
          status: described.kind === 'missing' ? 'MISSING' : 'BLOCKED',
          screenshots: [],
          note: `${described.label}：${described.message}｜${WS_VERIFICATION_EMPTY_TEXT}`,
        },
      });
      setError(envelope);
      return envelope;
    }
    const data = envelope.data || {};
    const screenshots = Array.isArray(data.screenshots) ? data.screenshots.slice(0, 24).map((item) => {
      const shot = item && typeof item === 'object' ? item : {};
      return {
        label: typeof shot.label === 'string' ? shot.label : 'screenshot',
        relative: typeof shot.relative === 'string' ? shot.relative : '',
        bytes: Number.isFinite(Number(shot.bytes)) ? Number(shot.bytes) : 0,
      };
    }) : [];
    setState({
      verification: {
        status: screenshots.length > 0 ? 'READY' : 'BLOCKED',
        screenshots,
        note: screenshots.length > 0
          ? `真实微信运行时截图 ${screenshots.length} 张（来自 readVerification）`
          : WS_VERIFICATION_EMPTY_TEXT,
      },
    });
    return envelope;
  }

  /* ---------------------------------------------------------------- */

  const actions = Object.freeze({
    refreshContext,
    setTargetPage,
    setUtterance,
    setSummary,
    setConsent,
    selectReferenceImage,
    pickReferenceImage,
    removeReferenceImage,
    attachReferenceAsset,
    run,
    continueTurn,
    cancel,
    refreshCandidate,
    refreshAttempt,
    refreshVersions,
    submit,
    confirmPartial,
    adopt,
    undo,
    redo,
    reopen,
    exportCandidate,
    refreshExportBinding,
    refreshVerification,
    dismissError,
  });

  if (facade && typeof facade.onProgress === 'function') {
    unsubscribeProgress = facade.onProgress(handleProgress);
  }

  function dispose() {
    disposed = true;
    listeners.clear();
    if (typeof unsubscribeProgress === 'function') {
      try {
        unsubscribeProgress();
      } catch (error) {
        /* 取消订阅失败不影响销毁 */
      }
    }
    unsubscribeProgress = null;
  }

  return Object.freeze({
    getState,
    subscribe,
    actions,
    dispose,
    get bridgeAvailable() {
      return state.bridge.available;
    },
  });
}

export default createWorkspaceAgentRun;
