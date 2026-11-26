/**
 * E1-C（T3）：撤销 / 重做 / 重开 / 导出入口 / 真实微信截图位置。
 *
 * 口径：
 * - 全部复用既有 facade 方法（undo/redo/reopen/versions/readVerification），不新增 IPC；
 * - 导出入口只在**已采用**后可用；宿主没接执行器就显式 BLOCKED，绝不显示“已导出”；
 * - 真实微信截图只认 `readVerification.screenshots`；没有就 BLOCKED，**不得用 React 预览截图顶替**。
 */

export default function LifecyclePanel({
  state,
  disabled = false,
  onUndo,
  onRedo,
  onReopen,
  onExport,
  onRefreshVerification,
  onRefreshVersions,
  onOpenProjectExport,
  exportSupport = null,
}) {
  const lifecycle = (state && state.lifecycle) || { last: null };
  const adopt = (state && state.adopt) || { status: 'NOT_RUN', data: null };
  const exportState = (state && state.export) || { status: 'NOT_RUN', note: '' };
  const verification = (state && state.verification) || { status: 'NOT_RUN', screenshots: [], note: '' };
  const projectVersion = (state && state.projectVersion) || { status: 'NOT_RUN', currentVersionId: null, versionCount: 0, note: '' };
  const busyLifecycle = Boolean(state && state.busy && state.busy.lifecycle);
  const busyExport = Boolean(state && state.busy && state.busy.export);
  const busyVerification = Boolean(state && state.busy && state.busy.verification);
  const busyVersions = Boolean(state && state.busy && state.busy.versions);
  const adopted = adopt.status === 'ADOPTED';
  const hasRun = Boolean(state && state.run && state.run.runId);
  // 宿主导出执行器没接上（或 core 还没提供版本级导出）→ 显式 BLOCKED，绝不显示“已导出”
  const hostExportBlocked = Boolean(exportSupport && exportSupport.available === false);

  return (
    <section className="ws-field" id="ws-lifecycle-panel" role="region" aria-label="撤销、重做、重开与导出">
      <div className="ws-field-header">
        <span className="ws-field-label">版本指针与导出入口</span>
        <span className="ws-field-meta" role="status" aria-label="导出入口状态">
          导出 {exportState.status}
        </span>
      </div>

      <div className="ws-field-actions">
        <button
          type="button"
          id="ws-undo-button"
          className="ws-button ws-button-ghost"
          aria-label="撤销：回到上一个版本"
          disabled={disabled || busyLifecycle}
          onClick={() => { if (typeof onUndo === 'function') onUndo(); }}
        >
          撤销
        </button>
        <button
          type="button"
          id="ws-redo-button"
          className="ws-button ws-button-ghost"
          aria-label="重做：前进到下一个版本"
          disabled={disabled || busyLifecycle}
          onClick={() => { if (typeof onRedo === 'function') onRedo(); }}
        >
          重做
        </button>
        <button
          type="button"
          id="ws-reopen-button"
          className="ws-button ws-button-ghost"
          aria-label="重开项目：恢复当前版本与工作区"
          disabled={disabled || busyLifecycle}
          onClick={() => { if (typeof onReopen === 'function') onReopen(); }}
        >
          重开项目
        </button>
        <button
          type="button"
          id="ws-refresh-versions-button"
          className="ws-button ws-button-ghost"
          aria-label="刷新项目当前版本指针"
          disabled={disabled || busyVersions}
          onClick={() => { if (typeof onRefreshVersions === 'function') onRefreshVersions(); }}
        >
          {busyVersions ? '读取中…' : '刷新版本'}
        </button>
        <button
          type="button"
          id="ws-export-button"
          className="ws-button"
          aria-label="导出候选（需先采用）"
          disabled={disabled || busyExport || !adopted || hostExportBlocked}
          onClick={() => { if (typeof onExport === 'function') onExport(); }}
        >
          {busyExport ? '核对中…' : '导出候选'}
        </button>
        <button
          type="button"
          id="ws-verification-button"
          className="ws-button ws-button-ghost"
          aria-label="读取真实微信验证截图"
          disabled={disabled || busyVerification || !hasRun}
          onClick={() => { if (typeof onRefreshVerification === 'function') onRefreshVerification(); }}
        >
          {busyVerification ? '读取中…' : '读取微信截图'}
        </button>
      </div>

      <p
        className="ws-field-hint"
        role="status"
        aria-label="项目当前版本"
        id="ws-project-version"
        data-project-version-status={projectVersion.status}
      >
        项目当前版本：{projectVersion.currentVersionId || '无（MISSING）'}
        {projectVersion.previousVersionId ? ` · 旧版本 ${projectVersion.previousVersionId}` : ''}
        {` · 版本数 ${projectVersion.versionCount || 0}`}
        {projectVersion.note ? `｜${projectVersion.note}` : ''}
        <span>（指针只读自主进程 `agent:versions`，面板不另存一份）</span>
      </p>

      {hostExportBlocked ? (
        <div className="ws-field-hint ws-field-hint-warn" role="note" aria-label="候选版本导出 BLOCKED" id="ws-export-blocked">
          <span>
            候选版本导出：BLOCKED｜{exportSupport && exportSupport.reason ? exportSupport.reason : '宿主未接导出执行器'}
          </span>
          {typeof onOpenProjectExport === 'function' ? (
            <button
              type="button"
              id="ws-open-project-export-button"
              className="ws-button ws-button-ghost"
              aria-label="改用项目既有导出入口"
              onClick={() => onOpenProjectExport()}
            >
              去项目的导出入口
            </button>
          ) : null}
        </div>
      ) : null}

      {adopted ? null : (
        <p className="ws-field-hint" role="note" aria-label="导出禁用原因">
          导出入口不可用：还没有采用的版本（NOT_RUN）；采用后才有导出树可交付
        </p>
      )}

      {lifecycle.last ? (
        <p className="ws-field-hint" role="note" aria-label="最近一次版本操作" id="ws-lifecycle-last">
          最近一次操作：{lifecycle.last.action} · {lifecycle.last.status}
          {lifecycle.last.currentVersionId ? ` · 当前版本 ${lifecycle.last.currentVersionId}` : ''}
          {lifecycle.last.previousVersionId ? ` · 旧版本 ${lifecycle.last.previousVersionId}` : ''}
          {lifecycle.last.treeDigest ? ` · treeDigest ${lifecycle.last.treeDigest}` : ''}
          {lifecycle.last.code ? ` · ${lifecycle.last.code}` : ''}
        </p>
      ) : null}

      <p className="ws-field-hint" role="note" aria-label="导出状态说明" id="ws-export-status">
        导出状态：{exportState.status}
        {exportState.versionId ? ` · 版本 ${exportState.versionId}` : ''}
        {exportState.note ? `｜${exportState.note}` : ''}
      </p>

      <h4 className="ws-subheading" id="ws-verification-heading">真实微信截图</h4>
      <p
        className={`ws-field-hint${verification.status === 'READY' ? '' : ' ws-field-hint-warn'}`}
        role="note"
        aria-label="微信截图状态"
        id="ws-verification-status"
        data-verification-status={verification.status}
      >
        {verification.status}｜{verification.note || '还没有读取验证证据（NOT_RUN）：微信不可用时必须标 BLOCKED'}
      </p>
      {verification.screenshots && verification.screenshots.length > 0 ? (
        <ul className="ws-shots" id="ws-verification-shots" aria-labelledby="ws-verification-heading">
          {verification.screenshots.map((shot) => (
            <li key={shot.relative || shot.label} className="ws-shot-row" aria-label={`微信截图 ${shot.label}`}>
              <code>{shot.relative || shot.label}</code>
              <span className="ws-file-delta">{shot.bytes ? `${Math.max(1, Math.round(shot.bytes / 1024))} KiB` : '大小未知'}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="ws-field-hint" role="note" aria-label="微信截图缺失提示">
          没有真实微信截图（BLOCKED）：不得用 React 预览截图顶替微信运行时截图
        </p>
      )}
    </section>
  );
}
