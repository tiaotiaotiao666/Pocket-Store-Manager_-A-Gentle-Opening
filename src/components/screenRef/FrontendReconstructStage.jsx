import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Image as ImageIcon } from 'lucide-react';
import {
  FRONTEND_CODE_EDIT_ROUNDS,
  FRONTEND_CODE_EDIT_STAGE_LABELS,
  FRONTEND_CODE_EDIT_START_MODES,
  buildCodeEditProcessView,
  describeCodeEditFailure,
  normalizeCodeEditStartPayload,
} from '../../domain/frontendReconstructSession.mjs';

/**
 * 「页面骨架 → 参考图重构」的独立工作区。
 *
 * 这里只负责页面结构，不重复任何业务判断：
 * - 上传槽、旧识别兼容区与新候选面板仍由 `ScreenReferencePanel` 组合；
 * - 是否能识别/构建/验证/采用全部来自 `buildFrontendReconstructView`；
 * - 返回模板库只派发相位，不改写任何项目资料。
 *
 * T4：同一阶段新增「AI 直接改代码（实验）」入口。默认关闭时这里一个字节都不影响
 * 既有 DSL 链路；打开后只经既有 preload 语义 API（`runCodeLoop` / `cancelFrontendRun` /
 * `onFrontendProgress`）驱动主进程 code-loop，界面只显示真实的轮次/状态/耗时/工具标签。
 */
export default function FrontendReconstructStage({
  onBack,
  backDisabled = false,
  onUseDefaultTemplate = null,
  defaultDisabled = false,
  children,
}) {
  return (
    <section className="frontend-reconstruct-stage" aria-label="参考图重构工作区">
      <header className="frontend-reconstruct-stage-head">
        <div className="frontend-reconstruct-stage-copy">
          <span className="section-kicker">页面骨架</span>
          <h2>
            <ImageIcon size={20} aria-hidden="true" />
            参考图重构
          </h2>
          <p>
            上传一张参考截图，先识别可支持的布局与能力，再生成项目私有的候选前端。
            识别结果和候选会随项目保存；重开项目后直接恢复，不会自动重新调用模型。
          </p>
        </div>
        <div className="frontend-reconstruct-stage-actions">
          {/* F2（BUG-1）：不使用参考图也能继续 —— 走既有注册模板的默认候选链路。 */}
          {typeof onUseDefaultTemplate === 'function' ? (
            <button
              type="button"
              id="frontend-default-template"
              className="btn btn-ghost frontend-reconstruct-default"
              onClick={onUseDefaultTemplate}
              disabled={defaultDisabled}
            >
              不使用参考图，用默认模板继续
            </button>
          ) : null}
          <button
            type="button"
            id="frontend-reconstruct-back"
            className="btn btn-ghost frontend-reconstruct-back"
            onClick={onBack}
            disabled={backDisabled}
          >
            <ArrowLeft size={15} aria-hidden="true" />
            返回模板库匹配
          </button>
        </div>
      </header>
      <div className="frontend-reconstruct-stage-body">{children}</div>
    </section>
  );
}

/* ------------------------------------------------------------------------- *
 * T4：「AI 直接改代码（实验）」入口 + 过程卡
 *
 * 三条硬约束（与主 agent 的对接口径一致）：
 * 1. 通道可能暂时不存在（主进程未开 `enableCodeLoop`）：先探测 `runCodeLoop` 是否存在，
 *    不存在就显示「暂不可用（未开启）」并禁用启动，**不显示成功、不伪造轮次**；
 * 2. 只认主进程真实回传的 status/code/rounds/turns/issues/rollback/evidenceRelative；
 * 3. 组件不拼 channel 字符串、不读文件、不跑命令，也不把源码/base64/prompt 上屏。
 * ------------------------------------------------------------------------- */

const CODE_EDIT_PROGRESS_STAGES = new Set(Object.keys(FRONTEND_CODE_EDIT_STAGE_LABELS));

/**
 * 既有 preload 语义 API → 受控桥。
 *
 * 只能拿到 `runCodeLoop` / `cancelFrontendRun` / `onFrontendProgress` 三个函数；
 * 缺任何一个都不抛出，而是返回结构化失败（`CHANNEL_UNAVAILABLE`）。
 */
export function resolveCodeEditBridge(override) {
  const source = override && typeof override === 'object'
    ? override
    : (typeof window !== 'undefined' && window.smartStore && window.smartStore.isDesktop === true
      ? window.smartStore
      : null);
  const start = source && typeof source.runCodeLoop === 'function' ? source.runCodeLoop.bind(source) : null;
  const cancel = source && typeof source.cancelFrontendRun === 'function'
    ? source.cancelFrontendRun.bind(source)
    : null;
  const subscribeRaw = source && typeof source.onFrontendProgress === 'function'
    ? source.onFrontendProgress.bind(source)
    : null;
  return {
    available: start !== null,
    canCancel: cancel !== null,
    async start(payload) {
      if (start === null) {
        return { ok: false, code: 'CHANNEL_UNAVAILABLE', message: describeCodeEditFailure('CHANNEL_UNAVAILABLE') };
      }
      try {
        const result = await start(payload);
        if (!result || typeof result !== 'object') {
          return { ok: false, code: 'CODE_LOOP_FAILED', message: describeCodeEditFailure('CODE_LOOP_FAILED') };
        }
        return result;
      } catch (error) {
        return { ok: false, code: 'CODE_LOOP_FAILED', message: describeCodeEditFailure('CODE_LOOP_FAILED') };
      }
    },
    async cancel(payload) {
      if (cancel === null) return null;
      try {
        return await cancel(payload);
      } catch (error) {
        return null;
      }
    },
    subscribe(listener) {
      if (subscribeRaw === null || typeof listener !== 'function') return () => {};
      const unsubscribe = subscribeRaw((payload) => {
        try {
          listener(payload);
        } catch (error) {
          /* 单个订阅者异常不影响其它监听者 */
        }
      });
      return typeof unsubscribe === 'function' ? unsubscribe : () => {};
    },
  };
}

/**
 * 主流程的状态机（只吃 props，不读 window）。
 *
 * - `enabled`：参考图重构里唯一的主流程，默认就是开的；关闭时 `start` 不会发出任何 IPC
 *   （浏览器预览 / 组件单测里只能看到入口，不会假装跑过）。
 * - 起点三种情况（与主进程 t34 的返回体一致）：
 *   1) 有候选：`mode:'attempt'` + 宿主的 runId/attempt；
 *   2) 按钮再点一次（重跑同一 attempt）：`mode:'attempt'` + **上一次返回体里的** runId/attempt；
 *   3) 首次上传：`mode:'base'`，**不带 runId**（runId 与 attempt 都由主进程分配后回传）。
 *   返回体里的 runId/attempt 只照抄，不从目录名或前缀正则里抠。
 * - 进度只认既有 `frontend:progress`，且只收自己这次 runId 的事件（Base 起跑时 runId
 *   由主进程分配，所以第一次收到事件时把它记下来当过滤锚点）。
 * - 结束后只认主进程返回的候选生成结果，不把任何脚本结果写成用户已验收。
 */
export function useCodeEditExperiment(options = {}) {
  const {
    enabled = false,
    projectId = null,
    revision = 0,
    restored = null,
    busy = false,
    runId = null,
    attempt = null,
    targetPages = [],
    instructions = '',
    image = null,
    maxRounds = null,
    api = null,
    onSummary,
    onComplete,
  } = options;
  const bridge = useMemo(() => resolveCodeEditBridge(api), [api]);
  // 起点模式由 attempt 决定：有号就沿用候选，没号就从 Base 起跑（号由主进程分配）。
  const startMode = Number.isInteger(attempt) && attempt >= 1
    ? FRONTEND_CODE_EDIT_START_MODES.ATTEMPT
    : FRONTEND_CODE_EDIT_START_MODES.BASE;
  const [phase, setPhase] = useState('idle');
  const [result, setResult] = useState(null);
  const [steps, setSteps] = useState([]);
  const [progress, setProgress] = useState(null);
  const [timing, setTiming] = useState({ startedAt: null, endedAt: null });
  const running = phase === 'running';
  const runningRef = useRef(false);
  const runIdRef = useRef(null);
  const lastSummaryRef = useRef('');
  // t34：上一次返回体里的 runId + attempt —— 按钮再点一次时按这一对重跑同一个 attempt。
  const lastRunRef = useRef({ runId: null, attempt: null });

  useEffect(() => {
    if (!running) return undefined;
    const unsubscribe = bridge.subscribe((payload) => {
      if (!payload || typeof payload !== 'object') return;
      // Base 起跑的 runId 由主进程分配：第一条事件就把它记成过滤锚点。
      if (runIdRef.current === null && typeof payload.runId === 'string' && payload.runId) {
        runIdRef.current = payload.runId;
      }
      if (runIdRef.current && typeof payload.runId === 'string' && payload.runId !== runIdRef.current) return;
      const stage = typeof payload.stage === 'string' ? payload.stage : '';
      if (!CODE_EDIT_PROGRESS_STAGES.has(stage) || stage === 'done') return;
      // 主进程把「第几轮」放在 attempt 字段（code-loop 的 round 一并透传）。
      const round = Number.isInteger(payload.attempt) && payload.attempt > 0 ? payload.attempt : null;
      setProgress({ stage, round });
      setSteps((previous) => {
        const settled = previous.map((step) => (step.state === 'running' ? { ...step, state: 'done' } : step));
        return [...settled, { stage, state: 'running', round }].slice(-8);
      });
    });
    return unsubscribe;
  }, [running, bridge]);

  const start = useCallback(async () => {
    if (!enabled || runningRef.current) return null;
    const hostAttempt = Number.isInteger(attempt) && attempt >= 1 ? attempt : null;
    const rerun = lastRunRef.current || {};
    const rerunAttempt = Number.isInteger(rerun.attempt) && rerun.attempt >= 1 ? rerun.attempt : null;
    const rerunRunId = typeof rerun.runId === 'string' && rerun.runId ? rerun.runId : null;
    // 有候选沿用候选身份；否则能重跑就用上次返回的 runId+attempt；两者都没有才 Base 起跑（不带 runId）。
    const startAttempt = hostAttempt !== null ? hostAttempt : rerunAttempt;
    const startRunId = hostAttempt !== null ? runId : rerunRunId;
    const built = normalizeCodeEditStartPayload({
      projectId,
      revision,
      runId: startRunId,
      attempt: startAttempt,
      mode: startAttempt !== null
        ? FRONTEND_CODE_EDIT_START_MODES.ATTEMPT
        : FRONTEND_CODE_EDIT_START_MODES.BASE,
      targetPages,
      instructions,
      image,
      maxRounds,
    });
    if (!built.ok) {
      setPhase('idle');
      setResult({ ok: false, code: built.code, status: 'FAIL', message: built.message });
      return { ok: false, code: built.code, message: built.message };
    }
    if (!bridge.available) {
      setPhase('unavailable');
      setResult({
        ok: false,
        code: 'CHANNEL_UNAVAILABLE',
        status: 'NOT_RUN',
        message: describeCodeEditFailure('CHANNEL_UNAVAILABLE'),
      });
      return { ok: false, code: 'CHANNEL_UNAVAILABLE' };
    }
    runningRef.current = true;
    runIdRef.current = built.payload.runId ?? null;
    setSteps([]);
    setProgress(null);
    setResult(null);
    setTiming({ startedAt: Date.now(), endedAt: null });
    setPhase('running');
    const outcome = await bridge.start(built.payload);
    runningRef.current = false;
    // 只认主进程回传的整数 attempt（Base 模式下是它本次分配的那个）；runId 同样照抄。
    if (outcome && typeof outcome === 'object' && Number.isInteger(outcome.attempt) && outcome.attempt >= 1) {
      lastRunRef.current = {
        runId: typeof outcome.runId === 'string' && outcome.runId ? outcome.runId : null,
        attempt: outcome.attempt,
      };
      if (typeof outcome.runId === 'string' && outcome.runId) runIdRef.current = outcome.runId;
    }
    setTiming((previous) => ({ startedAt: previous.startedAt, endedAt: Date.now() }));
    setPhase('done');
    setResult(outcome);
    const candidateGenerated = Boolean(outcome
      && (outcome.candidateGenerated === true || outcome.code === 'CODE_LOOP_PREVIEW_ONLY'));
    if (typeof onComplete === 'function' && candidateGenerated) {
      await onComplete({ ...outcome, projectId: built.payload.projectId, revision: built.payload.revision });
    }
    const passed = candidateGenerated;
    setSteps((previous) => previous.map((step) => (
      step.state === 'running' ? { ...step, state: passed ? 'done' : 'fail' } : step
    )));
    return outcome;
  }, [enabled, bridge, projectId, revision, runId, attempt, startMode, targetPages, instructions, image, maxRounds, onComplete]);

  const cancel = useCallback(async () => {
    if (!running || !bridge.canCancel) return null;
    return bridge.cancel({ projectId, runId: runIdRef.current || runId });
  }, [running, bridge, projectId, runId]);

  const view = useMemo(() => buildCodeEditProcessView({
    mode: enabled,
    phase,
    result: result || (phase === 'idle' ? restored : null),
    progress,
    steps,
    startMode,
    maxRounds: Number.isInteger(maxRounds) ? maxRounds : FRONTEND_CODE_EDIT_ROUNDS.default,
    startedAt: timing.startedAt,
    endedAt: timing.endedAt,
    now: running ? Date.now() : null,
    runId: runIdRef.current || runId,
    attempt,
  }), [enabled, phase, result, restored, progress, steps, startMode, maxRounds, timing, running, runId, attempt]);

  useEffect(() => {
    if (phase === 'idle' || typeof onSummary !== 'function') return;
    const signature = JSON.stringify(view.persisted);
    if (signature === lastSummaryRef.current) return;
    lastSummaryRef.current = signature;
    onSummary(view.persisted);
  }, [phase, onSummary, view]);

  // T8：参考图重构只剩这条主流程，所以「能不能点」只看项目是否就绪 + 目标页；
  // attempt / runId 不再是前置条件（没有候选时 mode:'base'，号由主进程分配）。
  const identityMissing = !projectId;
  const hasTargetPage = Array.isArray(targetPages) && targetPages.length > 0;
  const canStart = enabled && !busy && !running && bridge.available && !identityMissing && hasTargetPage;
  let startBlockedReason = null;
  if (enabled && !running) {
    if (!bridge.available) startBlockedReason = describeCodeEditFailure('CHANNEL_UNAVAILABLE');
    else if (identityMissing) startBlockedReason = describeCodeEditFailure('IDENTITY_MISSING');
    else if (!hasTargetPage) startBlockedReason = describeCodeEditFailure('TARGET_PAGES_MISSING');
  }

  return {
    on: enabled,
    available: bridge.available,
    running,
    canStart,
    startBlockedReason,
    view,
    start,
    cancel,
  };
}

const CODE_EDIT_STEP_STATE_LABELS = Object.freeze({
  running: '进行中',
  done: '完成',
  fail: '未通过',
});

function codeEditStepStateLabel(state) {
  return CODE_EDIT_STEP_STATE_LABELS[state] || '进行中';
}

/**
 * 主流程入口 + 过程卡（T8：参考图重构只剩这一条路）。
 *
 * 只显示受控字段：起点 + attempt / 轮次 n/N / 状态 / 耗时 / 白名单工具标签 / 人话失败原因。
 * 组件不认识源码、base64、prompt：它的输入只有 `buildCodeEditProcessView` 的结果。
 */
export function CodeEditExperimentCard({
  experiment,
  desktopMode = true,
}) {
  const safe = experiment || {};
  const view = safe.view || null;
  const running = safe.running === true;
  const available = safe.available === true;
  const stepList = view && Array.isArray(view.steps) ? view.steps : [];
  return (
    <section
      className="frontend-code-edit"
      role="region"
      aria-label="用 AI 重构前端（实验）过程卡"
      id="frontend-code-edit-card"
    >
      <h4>用 AI 重构前端（实验）</h4>
      <p className="screen-ref-note">
        上传参考图后，AI 只修改 Base 已有组件和目标页面，不另建一套组件。生成候选后由你预览、自行验收；
        不再自动运行微信实时验收，也不会用脚本结果阻止采用。
      </p>
      <div className="screen-ref-actions">
        <button
          type="button"
          id="frontend-code-edit-start"
          className="btn btn-primary"
          aria-label="用 AI 重构前端（实验）"
          disabled={!safe.canStart}
          onClick={() => {
            if (typeof safe.start === 'function') safe.start();
          }}
        >
          {running ? '正在按参考图改代码…' : '用 AI 重构前端（实验）'}
        </button>
        {running ? (
          <button
            type="button"
            id="frontend-code-edit-cancel"
            className="btn btn-ghost"
            aria-label="取消这一轮 AI 重构"
            onClick={() => {
              if (typeof safe.cancel === 'function') safe.cancel();
            }}
          >
            取消这一轮
          </button>
        ) : null}
      </div>
      {!available ? (
        <p className="frontend-code-edit-unavailable" role="note">
          实验通道暂不可用（未开启）：主进程还没注册 code-loop 通道，这里不会显示任何轮次或通过状态。
        </p>
      ) : null}
      {safe.startBlockedReason ? (
        <p className="screen-ref-note" role="note">{safe.startBlockedReason}</p>
      ) : null}
      {desktopMode ? null : (
        <p className="screen-ref-note" role="note">
          浏览器里只能看入口；候选生成需要桌面应用，验收由你自行完成。
        </p>
      )}
      {view ? (
        <div className="frontend-code-edit-process" role="group" aria-label="AI 重构过程详情">
          <p className={`screen-ref-note is-${view.tone || 'idle'}`} role="status" aria-label="AI 重构轮次状态">
            {view.statusLabel}：{view.headline}
          </p>
          <p className="screen-ref-note" aria-label="AI 重构起点与轮次">
            {view.startLabel}；轮次 {view.rounds.label}
            {view.elapsedLabel ? `；用时 ${view.elapsedLabel}` : '；用时 —'}
          </p>
          {/* t34：runId 与 attempt 都照抄主进程返回体；没有就是「未分配」，不拼也不猜。 */}
          <p className="screen-ref-note" aria-label="AI 重构运行标识">
            运行 {view.runIdLabel}；{view.attemptLabel}
          </p>
          {stepList.length > 0 ? (
            <ol aria-label="AI 重构工具步骤">
              {stepList.map((step, index) => (
                <li key={`frontend-code-edit-step-${index}`}>
                  {step.label}：{codeEditStepStateLabel(step.state)}
                </li>
              ))}
            </ol>
          ) : null}
          {view.issues.length > 0 ? (
            <ul aria-label="AI 重构问题清单">
              {view.issues.map((issue, index) => (
                <li key={`frontend-code-edit-issue-${index}`}>
                  {issue.code ? `${issue.code}：` : ''}{issue.label}
                </li>
              ))}
            </ul>
          ) : null}
          {view.rollbackLabel ? <p className="screen-ref-note">{view.rollbackLabel}</p> : null}
          {view.evidenceRelative ? (
            <p className="screen-ref-note">证据（相对路径）：{view.evidenceRelative}</p>
          ) : null}
          {view.adoptBlockedReason ? (
            <p className="frontend-candidate-partial" role="note">{view.adoptBlockedReason}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
