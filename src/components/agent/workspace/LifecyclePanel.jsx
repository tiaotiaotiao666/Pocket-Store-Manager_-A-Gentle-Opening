/**
 * E1-C（T3）+ T12 + P2/E-CLOSE：撤销 / 重做 / 重开 / **同源导出判据** / **adopted 版本树真实导出** / 真实微信截图位置。
 *
 * 口径：
 * - 全部复用既有 facade 方法（undo/redo/reopen/versions/getAttempt/readVerification/exportAdopted）；
 * - 导出判据：未采用 → NOT_ADOPTED；已采用 → adoptedVersionId + 源码树 treeDigest + 派生导出树 exportTreeDigest；
 * - P2：本面板的「导出采用版本」走 `agent:export-adopted`（adopted 版本树 → 受控目标位置），
 *   状态 NOT_RUN → RUNNING → EXPORTED/FAILED 只由真实调用结果推进；没调用过就不写 EXPORTED；
 * - 项目既有「部署与导出」入口继续保留，并在文案上明确它**是另一条链**（导出项目组合计划 Composer plan，
 *   不是 adopted 版本树），两者不混称；
 * - 真实微信截图只认 `readVerification.screenshots`；没有就 BLOCKED，**不得用 React 预览截图顶替**。
 */

import {
  WS_EXPORT_ADOPTED_CHAIN_TEXT,
  WS_EXPORT_ADOPTED_EXECUTOR_TEXT,
  WS_EXPORT_DIGEST_SEMANTICS_TEXT,
  WS_EXPORT_EXECUTOR_NOT_IMPLEMENTED_TEXT,
  WS_EXPORT_EXPORTED_NOTE_TEXT,
  WS_EXPORT_HOST_MISSING_LINE,
  WS_EXPORT_PROJECT_ENTRY_TEXT,
  describeExportBinding,
  describeExportExecution,
  exportBindingLabels,
  exportExecutorLabel,
} from './workspaceModel.mjs';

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
  exportHost = null,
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
  // T12：判据来自 core（adoptedVersionId + treeDigest + exportTreeDigest），组件不自己判同源
  const bindingView = describeExportBinding(state && state.exportBinding);
  const binding = bindingView.binding;
  const hostExecutor = (binding.hostExecutor || (exportHost && exportHost.executor) || 'MISSING');
  // T19：三个状态节点的可读名称直接带真实状态值（UIA 能读到 NOT_ADOPTED/READY/MISSING，不用反推）
  const bindingLabels = exportBindingLabels(bindingView, hostExecutor);
  // P2/E-CLOSE：导出执行器状态只来自真实调用结果（NOT_RUN/RUNNING/EXPORTED/...），组件不自己推进状态
  const exportView = describeExportExecution(exportState);
  const executorLabel = exportExecutorLabel(exportView);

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
          aria-label="导出 adopted 版本树到可交付目录（需先采用；状态只在真实导出后前进）"
          disabled={disabled || busyExport || !adopted}
          onClick={() => { if (typeof onExport === 'function') onExport(); }}
        >
          {busyExport ? '导出中…' : '导出采用版本'}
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
        role="note"
        aria-label="adopted 版本树导出执行器的口径"
        id="ws-export-adopted-chain-note"
      >
        {WS_EXPORT_ADOPTED_EXECUTOR_TEXT}｜{WS_EXPORT_ADOPTED_CHAIN_TEXT}
      </p>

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

      {/*
        T12/P2：「同源导出」判据。adopt 期已把 adoptedVersionId + 两个摘要钉在 attempt 上；
        P2 起这里还会显示**真实导出执行器**的结果（`agent:export-adopted`），
        但状态只来自主进程真实返回，面板**绝不预写「已导出」**。
      */}
      <div
        className={`ws-field-hint${binding.status === 'READY' ? '' : ' ws-field-hint-warn'}`}
        role="status"
        aria-label="导出同源判据"
        id="ws-export-binding"
        data-export-binding-status={binding.status}
      >
        <p id="ws-export-binding-headline" aria-label={bindingLabels.headline}>{bindingView.headline}</p>
        {binding.status === 'READY' ? (
          <>
            <p id="ws-export-adopted-version" aria-label="采用的版本 adoptedVersionId">
              adoptedVersionId：<code>{binding.adoptedVersionId || '无'}</code>
            </p>
            <p id="ws-export-source-digest" aria-label="源码树摘要 treeDigest">
              源码树 treeDigest：<code>{binding.sourceTreeDigest || '无'}</code>
            </p>
            <p id="ws-export-tree-digest" aria-label="派生导出树摘要 exportTreeDigest">
              派生导出树 exportTreeDigest：<code>{binding.exportTreeDigest || '无'}</code>
            </p>
            {binding.exportRelative ? (
              <p id="ws-export-relative" aria-label="导出树相对目录 exportRelative">
                导出树目录：<code>{binding.exportRelative}</code>
              </p>
            ) : null}
            <p id="ws-export-digest-semantics" aria-label="两个摘要的语义区别">
              {WS_EXPORT_DIGEST_SEMANTICS_TEXT}
            </p>
          </>
        ) : null}
        <p id="ws-export-binding-explain" aria-label={bindingLabels.explain}>{bindingView.explanation}</p>
        <p id="ws-export-host-status" aria-label={bindingLabels.host} data-host-executor={hostExecutor}>
          宿主导出执行器：{hostExecutor === 'READY' ? 'READY（已接宿主执行器）' : 'MISSING'}｜
          {hostExecutor === 'READY'
            ? '导出走本面板「导出采用版本」（agent:export-adopted）；状态只取主进程真实结果，面板不预写「已导出」'
            : WS_EXPORT_HOST_MISSING_LINE.replace('宿主导出执行器：MISSING｜', '')}
        </p>
        {typeof onOpenProjectExport === 'function' ? (
          <button
            type="button"
            id="ws-open-project-export-button"
            className="ws-button ws-button-ghost"
            aria-label="改用项目既有导出入口（导出项目组合计划，不是 adopted 版本树）"
            onClick={() => onOpenProjectExport()}
          >
            去项目的导出入口
          </button>
        ) : null}
        {typeof onOpenProjectExport === 'function' ? (
          <p className="ws-field-hint ws-field-hint-warn" role="note" aria-label="项目既有导出入口的边界" id="ws-export-project-entry-note">
            {WS_EXPORT_PROJECT_ENTRY_TEXT}
          </p>
        ) : null}
        {/*
          P2/E-CLOSE：adopted 版本树导出执行器**已接线**（`agent:export-adopted`）。
          状态只来自真实调用结果：还没点过就是 NOT_RUN（如实写 MISSING / NOT_RUN）；
          只有主进程返回真实导出事实（目标目录名 + 文件数 + 导出树摘要）才可能是 EXPORTED。
        */}
        {exportView.status === 'NOT_RUN' ? (
          <p
            className="ws-field-hint ws-field-hint-warn"
            role="note"
            aria-label="版本树导出执行器状态 NOT_RUN"
            id="ws-export-executor-not-implemented"
            data-export-executor-state="NOT_RUN"
          >
            {WS_EXPORT_EXECUTOR_NOT_IMPLEMENTED_TEXT}
          </p>
        ) : (
          <div
            className={`ws-field-hint${exportView.status === 'EXPORTED' ? '' : ' ws-field-hint-warn'}`}
            role="status"
            aria-label={executorLabel}
            id="ws-export-executor-result"
            data-export-executor-state={exportView.status}
          >
            <p id="ws-export-executor-state" aria-label={`版本树导出执行器：${exportView.status}`}>
              版本树导出执行器：{exportView.status}
              {exportView.code ? <span className="ws-badge ws-badge-warn">{exportView.code}</span> : null}
            </p>
            {exportView.status === 'EXPORTED' ? (
              <>
                <p id="ws-export-executor-target" aria-label="导出目标目录名">
                  目标目录：<code>{exportView.targetName}</code>
                  {exportView.targetToken ? `（token=${exportView.targetToken}）` : ''}
                </p>
                <p id="ws-export-executor-files" aria-label="导出文件数">
                  文件数：<code>{exportView.fileCount}</code>
                </p>
                <p id="ws-export-executor-digest" aria-label="导出目录树摘要">
                  导出树摘要：<code>{exportView.exportTreeDigest}</code>
                  {exportView.sourceExportTreeDigest && exportView.sourceExportTreeDigest !== exportView.exportTreeDigest
                    ? `｜源导出树（adopt 期）${exportView.sourceExportTreeDigest}`
                    : ''}
                </p>
                <p id="ws-export-executor-appid" aria-label="导出工程 AppID 事实">
                  AppID：{exportView.appidKind || 'unknown'}
                </p>
                <p id="ws-export-executor-note" aria-label="导出事实的边界">{WS_EXPORT_EXPORTED_NOTE_TEXT}</p>
              </>
            ) : null}
            {exportView.note ? (
              <p id="ws-export-executor-reason" aria-label="导出失败或进行中的真实原因">{exportView.note}</p>
            ) : null}
            <p id="ws-export-executor-chain" aria-label="两条导出链的区别">{WS_EXPORT_ADOPTED_CHAIN_TEXT}</p>
          </div>
        )}
      </div>

      {adopted ? null : (
        <p className="ws-field-hint" role="note" aria-label="导出禁用原因" id="ws-export-not-adopted-hint">
          尚未采用，无导出判据（NOT_ADOPTED）：采用之后才有 adoptedVersionId 与导出树摘要可核对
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
        {exportState.targetName ? ` · 目标目录 ${exportState.targetName}` : ''}
        {Number.isInteger(exportState.fileCount) && exportState.fileCount > 0 ? ` · 文件数 ${exportState.fileCount}` : ''}
        {exportState.code ? ` · ${exportState.code}` : ''}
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
