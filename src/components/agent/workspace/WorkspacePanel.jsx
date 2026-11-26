/**
 * E1-C（T3）/ E1-D（T4）：工作区面板容器 —— 把 facade/hook 接到纯展示视图 `WorkspaceView`。
 *
 * 边界：
 * - 只经 `useWorkspaceAgentRun`（内部只走 `src/services/workspaceAgent` facade）调用平台；
 * - 不 import Electron/Node、不拼 channel、不读 `window.smartStore`；
 * - 挂载点在 `src/App.jsx` 的既有右栏卡片里（T4）：面板**不复制**版本状态，
 *   项目当前版本指针只读自 `agent:versions`；导出入口接不上宿主执行器就显式 BLOCKED。
 */

import { useWorkspaceAgentRun } from '../../../hooks/useWorkspaceAgentRun.js';
import WorkspaceView from './WorkspaceView.jsx';

export default function WorkspacePanel({
  projectId,
  facade,
  onExport = null,
  onOpenProjectExport = null,
  exportSupport = null,
  autoRefreshContext = true,
  title,
  className = '',
}) {
  const { state, actions } = useWorkspaceAgentRun({
    projectId,
    ...(facade ? { facade } : {}),
    onExport,
    autoRefreshContext,
  });

  return (
    <WorkspaceView
      state={state}
      actions={actions}
      className={className}
      exportSupport={exportSupport}
      onOpenProjectExport={onOpenProjectExport}
      {...(title ? { title } : {})}
    />
  );
}
