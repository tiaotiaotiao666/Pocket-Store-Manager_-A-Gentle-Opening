/**
 * E1-C（T3）：运行 / 取消 / 继续回合 + 回合预算只读事实。
 *
 * 禁用必须**带原因文字**（不是只置灰）：
 * - 桥缺失（AGENT_RUNTIME_TOOL_MISSING）；
 * - 设想为空；参考图 BLOCKED / **选了图但没有项目资产 assetId**（UI_IMAGE_ASSET_REQUIRED，
 *   E-F1：这时禁止运行，且没有“确认纯文本运行”的绕过口子）；有 assetId 但未勾选 consent；
 * - `turnBudget.inFlight=true` → 继续/提交/采用都不可发（AGENT_ATTEMPT_BUSY）；
 * - `turnBudget.turnLimitReached=true` → 继续回合禁用（AGENT_TURN_LIMIT）。
 */

import { WS_IMAGE_NOT_BOUND_RUN_TEXT, WS_UI_ERROR_CODES, describeReferenceImage } from './workspaceModel.mjs';

export default function RunControlBar({
  state,
  onRun,
  onCancel,
  onContinue,
  disabled = false,
}) {
  const busyRun = Boolean(state && state.busy && state.busy.run);
  const busyCancel = Boolean(state && state.busy && state.busy.cancel);
  const bridgeMissing = Boolean(state && state.bridge && state.bridge.available === false);
  const utterance = state && typeof state.utterance === 'string' ? state.utterance.trim() : '';
  const image = state ? state.image : null;
  const imageState = describeReferenceImage(image);
  const consentGranted = Boolean(state && state.consent && state.consent.granted);
  const budget = (state && state.turnBudget) || { inFlight: false, turnLimitReached: false, text: '' };
  const hasRun = Boolean(state && state.run && state.run.runId);

  const imageAssetId = image && typeof image.assetId === 'string' ? image.assetId : '';
  // 类型/大小不合格（AGENT_IMAGE_INVALID）与“没绑定项目资产”（UI_IMAGE_ASSET_REQUIRED）是两回事，原因要分开写。
  const imageInvalid = Boolean(image)
    && imageState.state === 'BLOCKED'
    && image.code !== WS_UI_ERROR_CODES.imageAssetRequired;
  const imageUnbound = Boolean(image) && !imageAssetId && !imageInvalid;

  const runBlockers = [];
  if (bridgeMissing) runBlockers.push('桥不可用（AGENT_RUNTIME_TOOL_MISSING）');
  if (!utterance) runBlockers.push('设想为空（BLOCKED）');
  if (imageInvalid) {
    runBlockers.push(`参考图不可用（${image.code || WS_UI_ERROR_CODES.imageBlocked}）：${image.reason || imageState.text}`);
  } else if (imageUnbound) {
    // E-F1：硬禁用 —— 没有 assetId 就发不出图，也不许悄悄改成纯文本（没有确认绕过的口子）。
    runBlockers.push(`参考图未绑定项目资产（${WS_UI_ERROR_CODES.imageAssetRequired}）：${WS_IMAGE_NOT_BOUND_RUN_TEXT}`);
  }
  if (imageAssetId && !consentGranted) runBlockers.push('未勾选同意把参考图发给模型（BLOCKED）');

  const runDisabled = disabled || busyRun || runBlockers.length > 0;
  const cancelDisabled = disabled || busyCancel || !hasRun;
  const continueBlockers = [];
  if (bridgeMissing) continueBlockers.push('桥不可用（AGENT_RUNTIME_TOOL_MISSING）');
  if (!hasRun) continueBlockers.push('还没有运行记录（NOT_RUN）');
  if (budget.inFlight) continueBlockers.push('有回合在途（AGENT_ATTEMPT_BUSY）');
  if (budget.turnLimitReached) continueBlockers.push('回合额度用尽（AGENT_TURN_LIMIT）');
  const continueDisabled = disabled || busyRun || continueBlockers.length > 0;

  return (
    <section className="ws-field ws-run-bar" id="ws-run-control" role="group" aria-label="运行与取消">
      <div className="ws-field-actions">
        <button
          type="button"
          id="ws-run-button"
          className="ws-button ws-button-primary"
          aria-label="运行一次：按参考图和设想修改目标页源码"
          disabled={runDisabled}
          onClick={() => { if (typeof onRun === 'function') onRun(); }}
        >
          {busyRun ? '运行中…' : '运行一次'}
        </button>
        <button
          type="button"
          id="ws-cancel-button"
          className="ws-button ws-button-ghost"
          aria-label="取消当前运行"
          disabled={cancelDisabled}
          onClick={() => { if (typeof onCancel === 'function') onCancel(); }}
        >
          {busyCancel ? '取消中…' : '取消运行'}
        </button>
        <button
          type="button"
          id="ws-continue-button"
          className="ws-button ws-button-ghost"
          aria-label="追加一次修复回合（continueTurn，最多一次）"
          disabled={continueDisabled}
          onClick={() => { if (typeof onContinue === 'function') onContinue(); }}
        >
          继续回合（修复）
        </button>
      </div>

      <p className="ws-field-hint" role="note" aria-label="运行禁用原因">
        {runBlockers.length > 0 ? `现在不能运行：${runBlockers.join('；')}` : '可以运行：目标页 / 设想 / 参考图与同意状态都满足'}
      </p>
      {image ? null : (
        <p className="ws-field-hint" role="note" aria-label="无参考图提示" id="ws-no-image-hint">
          当前没有参考图：视觉分析 NOT_RUN（MISSING），本次运行只能按文字设想改源码，不得声称为“按图修改”
        </p>
      )}
      <p className="ws-field-hint" role="note" aria-label="继续回合禁用原因">
        {continueBlockers.length > 0 ? `现在不能追加修复回合：${continueBlockers.join('；')}` : '可以追加一次修复回合（预算由平台记账）'}
      </p>
      {budget && budget.text ? (
        <p className="ws-field-hint" role="note" aria-label="回合预算事实" id="ws-turn-budget">
          回合预算（平台只读事实）：{budget.text}
        </p>
      ) : null}
      {state && state.run && state.run.state ? (
        <p className="ws-field-hint" role="note" aria-label="最近一次运行状态">
          最近一次运行：{state.run.state}
          {state.run.runId ? `（runId ${state.run.runId} / attemptId ${state.run.attemptId || '?'}）` : ''}
          {state.run.imageDispatched === false ? '；本次未携带参考图（BLOCKED）' : ''}
        </p>
      ) : null}
    </section>
  );
}
