/**
 * E1-C（T3）：工作区面板**纯展示视图**（只吃 `state` + `actions`，无副作用、无 IO）。
 *
 * 为什么拆出 `WorkspaceView`：容器 `WorkspacePanel` 负责接 facade / hook，
 * 而这一层可以被测试真实渲染（react-dom/server）来断言显式状态与可访问性，
 * 不必为了测渲染去跑整条 Electron 链。
 */

import CandidatePanel from './CandidatePanel.jsx';
import LifecyclePanel from './LifecyclePanel.jsx';
import ProgressPanel from './ProgressPanel.jsx';
import ReferenceImageField from './ReferenceImageField.jsx';
import RunControlBar from './RunControlBar.jsx';
import StatusBanner from './StatusBanner.jsx';
import SubmissionPanel from './SubmissionPanel.jsx';
import TargetPageField from './TargetPageField.jsx';
import UtteranceField from './UtteranceField.jsx';
import './workspace.css';

const RUN_STATE_LABELS = Object.freeze({
  idle: '未开始（NOT_RUN）',
  running: '运行中',
  succeeded: '已返回',
  cancelled: '已取消（AGENT_CANCELLED）',
  failed: '失败',
});

export default function WorkspaceView({
  state,
  actions,
  className = '',
  title = '参考图改源码（Workspace Agent）',
  exportHost = null,
  onOpenProjectExport = null,
}) {
  const safeState = state || {};
  const safeActions = actions || {};
  const run = safeState.run || null;
  const bridgeAvailable = Boolean(safeState.bridge && safeState.bridge.available);
  const bridgeMissing = !bridgeAvailable;
  const busy = safeState.busy || {};

  return (
    <section
      className={`ws-panel${bridgeMissing ? ' ws-panel-blocked' : ''}${className ? ` ${className}` : ''}`}
      id="ws-workspace-panel"
      role="region"
      aria-label="参考图改源码工作区"
      data-bridge-available={bridgeAvailable ? 'true' : 'false'}
      data-run-state={run && run.state ? run.state : 'idle'}
    >
      <header className="ws-panel-head" id="ws-panel-head">
        <h3 className="ws-panel-title" id="ws-panel-title">{title}</h3>
        <p className="ws-panel-meta" role="note" aria-label="工作区状态摘要">
          项目 {safeState.projectId || '未知'}｜运行 {RUN_STATE_LABELS[(run && run.state) || 'idle'] || (run && run.state)}
          ｜候选 {safeState.candidateStatus || 'NOT_RUN'}
          ｜桥 {bridgeAvailable ? '可用' : '不可用（AGENT_RUNTIME_TOOL_MISSING）'}
        </p>
      </header>

      <StatusBanner state={safeState} onDismissError={safeActions.dismissError} />

      <TargetPageField
        pages={safeState.pages}
        value={safeState.targetPage}
        disabled={bridgeMissing || Boolean(busy.run)}
        onSelect={safeActions.setTargetPage}
      />

      <ReferenceImageField
        image={safeState.image}
        consent={safeState.consent}
        disabled={bridgeMissing || Boolean(busy.run)}
        busy={Boolean(busy.image)}
        onSelect={safeActions.selectReferenceImage}
        onPick={safeActions.pickReferenceImage}
        onRemove={safeActions.removeReferenceImage}
        onConsentChange={safeActions.setConsent}
      />

      <UtteranceField
        value={safeState.utterance}
        disabled={bridgeMissing || Boolean(busy.run)}
        onChange={safeActions.setUtterance}
      />

      <RunControlBar
        state={safeState}
        disabled={bridgeMissing}
        onRun={safeActions.run}
        onCancel={safeActions.cancel}
        onContinue={safeActions.continueTurn}
      />

      <ProgressPanel progress={safeState.progress} />

      <CandidatePanel
        candidate={safeState.candidate}
        candidateStatus={safeState.candidateStatus}
        candidateGuards={safeState.candidateGuards}
      />

      <SubmissionPanel
        state={safeState}
        disabled={bridgeMissing}
        onSubmit={() => safeActions.submit && safeActions.submit()}
        onSummaryChange={safeActions.setSummary}
        onPartialConfirm={safeActions.confirmPartial}
        onAdopt={safeActions.adopt}
      />

      <LifecyclePanel
        state={safeState}
        disabled={bridgeMissing}
        onUndo={safeActions.undo}
        onRedo={safeActions.redo}
        onReopen={safeActions.reopen}
        onExport={safeActions.exportCandidate}
        onRefreshVerification={safeActions.refreshVerification}
        onRefreshVersions={safeActions.refreshVersions}
        onOpenProjectExport={onOpenProjectExport}
        exportHost={exportHost}
      />

      {Array.isArray(safeState.turns) && safeState.turns.length > 0 ? (
        <section className="ws-field" id="ws-turn-history" role="region" aria-label="修复回合历史">
          <h4 className="ws-subheading" id="ws-turn-history-heading">修复回合历史（最多 1 次 continueTurn）</h4>
          <ul className="ws-turns" aria-labelledby="ws-turn-history-heading">
            {safeState.turns.map((turn, index) => (
              <li
                key={`${turn.action || 'turn'}-${index}`}
                className="ws-turn-row"
                data-turn-status={turn.status}
                aria-label={`回合记录 ${index + 1}`}
              >
                <span className="ws-badge">{turn.status}</span>
                <span>turn #{turn.turnNumber === null ? '?' : turn.turnNumber}</span>
                <span>
                  revision {turn.before && turn.before.revision !== null ? turn.before.revision : '?'} →{' '}
                  {turn.after && turn.after.revision !== null ? turn.after.revision : '?'}
                </span>
                <code>{(turn.before && turn.before.treeDigest) || '无'} → {(turn.after && turn.after.treeDigest) || '无'}</code>
                {turn.code ? <span className="ws-badge ws-badge-warn">{turn.code}</span> : null}
                {turn.checksRerunRequired ? <span className="ws-badge ws-badge-warn">检查需重跑</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}
