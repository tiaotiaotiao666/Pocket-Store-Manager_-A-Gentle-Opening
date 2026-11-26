/**
 * E1-C（T3）：提交 → submission.partial 二次确认 → 采用。
 *
 * 口径：
 * - 提交只用既有 `submitCandidate`，返回值固定含 candidateId/revision/treeDigest/partial；
 * - `partial=true` 时必须先勾选二次确认才能采用（未勾选不发 adoptAttempt，显式 BLOCKED）；
 * - `canAdopt=false` 时展示平台给的阻断原因，不自己编；
 * - `turnBudget.inFlight=true` 时禁用提交/采用（AGENT_ATTEMPT_BUSY）。
 */

import { WS_LIMITS } from './workspaceModel.mjs';

export default function SubmissionPanel({
  state,
  disabled = false,
  onSubmit,
  onSummaryChange,
  onPartialConfirm,
  onAdopt,
}) {
  const submit = (state && state.submit) || { status: 'NOT_RUN', data: null, at: null };
  const adopt = (state && state.adopt) || { status: 'NOT_RUN', data: null, at: null };
  const partial = (state && state.partialConfirm) || { required: false, confirmed: false };
  const candidate = state ? state.candidate : null;
  const budget = (state && state.turnBudget) || { inFlight: false };
  const hasRun = Boolean(state && state.run && state.run.runId);
  const busySubmit = Boolean(state && state.busy && state.busy.submit);
  const busyAdopt = Boolean(state && state.busy && state.busy.adopt);

  const submitBlockers = [];
  if (!hasRun) submitBlockers.push('还没有运行记录（NOT_RUN）');
  if (budget.inFlight) submitBlockers.push('有回合在途（AGENT_ATTEMPT_BUSY）');
  const submitDisabled = disabled || busySubmit || submitBlockers.length > 0;

  const adoptBlockers = [];
  if (submit.status !== 'SUBMITTED') adoptBlockers.push('还没有提交成功（NOT_RUN）');
  if (partial.required && !partial.confirmed) adoptBlockers.push('partial=true 但未勾选二次确认（BLOCKED）');
  if (candidate && candidate.canAdopt === false) adoptBlockers.push('候选视图判定不可采用（见阻断原因）');
  if (budget.inFlight) adoptBlockers.push('有回合在途（AGENT_ATTEMPT_BUSY）');
  const adoptDisabled = disabled || busyAdopt || adoptBlockers.length > 0;

  return (
    <section className="ws-field" id="ws-submission-panel" role="region" aria-label="提交与采用">
      <div className="ws-field-header">
        <span className="ws-field-label">提交候选 → 二次确认 → 采用</span>
        <span className="ws-field-meta" role="status" aria-label="提交与采用状态">
          提交 {submit.status} / 采用 {adopt.status}
        </span>
      </div>

      <label className="ws-field-label" htmlFor="ws-submit-summary">候选说明（可选，≤{WS_LIMITS.maxSubmitSummaryChars} 字）</label>
      <input
        id="ws-submit-summary"
        className="ws-input"
        type="text"
        aria-label="候选说明"
        value={(state && state.summary) || ''}
        disabled={disabled}
        onChange={(event) => {
          if (typeof onSummaryChange === 'function') onSummaryChange(event.target.value);
        }}
      />

      <div className="ws-field-actions">
        <button
          type="button"
          id="ws-submit-button"
          className="ws-button ws-button-primary"
          aria-label="提交当前候选（走静态门禁）"
          disabled={submitDisabled}
          onClick={() => { if (typeof onSubmit === 'function') onSubmit(); }}
        >
          {busySubmit ? '提交中…' : '提交候选'}
        </button>
        <button
          type="button"
          id="ws-adopt-button"
          className="ws-button"
          aria-label="采用已提交的候选"
          disabled={adoptDisabled}
          onClick={() => { if (typeof onAdopt === 'function') onAdopt(); }}
        >
          {busyAdopt ? '采用中…' : '采用候选'}
        </button>
      </div>

      {submitBlockers.length > 0 ? (
        <p className="ws-field-hint" role="note" aria-label="提交禁用原因">
          现在不能提交：{submitBlockers.join('；')}
        </p>
      ) : null}

      <label className="ws-consent" htmlFor="ws-partial-confirm-checkbox">
        <input
          id="ws-partial-confirm-checkbox"
          type="checkbox"
          aria-label="二次确认：已知候选不完整仍要采用"
          checked={Boolean(partial.confirmed)}
          disabled={disabled || !partial.required}
          onChange={(event) => {
            if (typeof onPartialConfirm === 'function') onPartialConfirm(Boolean(event.target.checked));
          }}
        />
        <span className="ws-consent-text">
          {partial.required
            ? '我已知这是 partial（不完整）候选，仍要采用'
            : '当前提交不是 partial：无需二次确认（勾选框禁用）'}
        </span>
      </label>

      {adoptBlockers.length > 0 ? (
        <p className="ws-field-hint" role="note" aria-label="采用禁用原因" id="ws-adopt-blockers">
          现在不能采用：{adoptBlockers.join('；')}
        </p>
      ) : null}

      {submit.status === 'SUBMITTED' && submit.data ? (
        <dl className="ws-facts" id="ws-submit-facts" aria-label="提交事实">
          <div className="ws-fact"><dt>candidateId</dt><dd>{submit.data.candidateId || '未知'}</dd></div>
          <div className="ws-fact"><dt>revision</dt><dd>{submit.data.revision === null ? '未知' : submit.data.revision}</dd></div>
          <div className="ws-fact"><dt>partial</dt><dd>{submit.data.partial ? 'true（不完整，需二次确认）' : 'false'}</dd></div>
          <div className="ws-fact"><dt>导出树</dt><dd>{submit.data.exportRelative || '平台未返回（BLOCKED）'}</dd></div>
          <div className="ws-fact"><dt>导出 treeDigest</dt><dd>{submit.data.exportTreeDigest || '平台未返回（BLOCKED）'}</dd></div>
        </dl>
      ) : null}

      {adopt.status === 'ADOPTED' && adopt.data ? (
        <p className="ws-field-hint" role="note" aria-label="采用结果" id="ws-adopt-result">
          已采用：当前版本 {adopt.data.currentVersionId || '未知'}（旧版本 {adopt.data.previousVersionId || '无'}）
          {adopt.data.partialConfirmed ? '｜partial 已二次确认' : ''}
        </p>
      ) : null}
    </section>
  );
}
