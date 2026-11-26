/**
 * E1-C（T3）：工作区面板容器 —— 把 facade/hook 接到纯展示视图 `WorkspaceView`。
 *
 * 边界：
 * - 只经 `useWorkspaceAgentRun`（内部只走 `src/services/workspaceAgent` facade）调用平台；
 * - 不 import Electron/Node、不拼 channel、不读 `window.smartStore`；
 * - 挂载点留给 T4（本任务不改 `App.jsx`）。
 */

import { useWorkspaceAgentRun } from '../../../hooks/useWorkspaceAgentRun.js';
import WorkspaceView from './WorkspaceView.jsx';

export default function WorkspacePanel({
  projectId,
  facade,
  onExport = null,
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
      {...(title ? { title } : {})}
    />
  );
}
