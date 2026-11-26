/**
 * E1-C（T3）：真实进度（`agent:progress`）。
 *
 * 口径：
 * - stage 走 E0 唯一白名单（`../e0/e0UiContract.mjs`）；
 * - **未知 stage 不丢弃**：显示「未知阶段（x）」并保留该步（静默丢弃会让人误以为跑完了）；
 * - 事件 status 与检查四态是两套口径，不混用（进度只有 running/succeeded/failed/cancelled）。
 */

import { windowWorkspaceProgress } from './workspaceModel.mjs';

export default function ProgressPanel({ progress }) {
  const steps = progress && Array.isArray(progress.steps) ? progress.steps : [];
  const windowed = windowWorkspaceProgress(steps);
  const hidden = Math.max(windowed.hiddenCount, (progress && progress.hiddenCount) || 0);

  return (
    <section className="ws-field" id="ws-progress-panel" role="region" aria-label="运行进度">
      <div className="ws-field-header">
        <span className="ws-field-label">运行进度（真实 agent:progress）</span>
        <span className="ws-field-meta" role="note" aria-label="进度步数">
          {steps.length} 步
        </span>
      </div>
      {windowed.steps.length === 0 ? (
        <p className="ws-field-hint" role="note" aria-label="进度为空提示">
          还没有进度事件（NOT_RUN）：没开始运行，或真实运行时还没推进
        </p>
      ) : (
        <ol className="ws-progress-list" id="ws-progress-list" aria-label="进度步骤列表">
          {windowed.steps.map((step, index) => (
            <li
              key={`${step.stage}-${step.status}-${index}`}
              className={`ws-progress-step${step.knownStage ? '' : ' ws-progress-step-unknown'}`}
              data-stage={step.stage}
              data-known-stage={step.knownStage ? 'true' : 'false'}
              data-status={step.status}
              aria-label={`进度第 ${index + 1} 步：${step.stageLabel}，${step.statusLabel}`}
            >
              <span className="ws-progress-stage">{step.stageLabel}</span>
              <span className="ws-progress-status">{step.statusLabel}</span>
              {step.message ? <span className="ws-progress-message">{step.message}</span> : null}
              {step.knownStage ? null : (
                <span className="ws-badge ws-badge-warn" role="note" aria-label="未知阶段提示">
                  白名单外阶段：{step.stage || '空'}
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
      {hidden > 0 ? (
        <p className="ws-field-hint" role="note" aria-label="进度折叠提示">
          更早的 {hidden} 步已折叠（未知阶段不会被折叠掉）
        </p>
      ) : null}
    </section>
  );
}
