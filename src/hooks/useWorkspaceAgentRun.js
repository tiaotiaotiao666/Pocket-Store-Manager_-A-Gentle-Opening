/**
 * E1-C UI 外壳（T3）：把 `workspaceAgentRun.mjs` 纯状态机接到 React。
 *
 * 只有这个文件能拿到 `src/services/workspaceAgent` facade 单例；
 * 组件层（`src/components/agent/workspace/**`）不 import 服务，只吃 props。
 */

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { workspaceAgent } from '../services/workspaceAgent/index.js';
import { createWorkspaceAgentRun } from './workspaceAgentRun.mjs';

const noopSubscribe = () => () => {};
const emptyState = () => null;

/**
 * @param {object} options
 * @param {string} options.projectId 当前项目 id
 * @param {object} [options.facade] 覆盖 facade（测试/预览注入；默认 `src/services/workspaceAgent`）
 * @param {(context:{projectId:string,versionId:string,treeDigest:string|null}) => any} [options.onExport]
 * @param {boolean} [options.autoRefreshContext] 挂载时读一次 `getContext`（默认 true）
 */
export function useWorkspaceAgentRun({ projectId, facade = workspaceAgent, onExport = null, autoRefreshContext = true } = {}) {
  const controller = useMemo(
    () => createWorkspaceAgentRun({ facade, projectId, onExport }),
    [facade, projectId, onExport],
  );

  const state = useSyncExternalStore(
    controller ? controller.subscribe : noopSubscribe,
    controller ? controller.getState : emptyState,
    controller ? controller.getState : emptyState,
  );

  useEffect(() => () => {
    if (controller) controller.dispose();
  }, [controller]);

  useEffect(() => {
    if (!autoRefreshContext || !controller) return;
    controller.actions.refreshContext();
    // 项目当前版本指针只读自 `agent:versions`（不复制版本状态），挂载时读一次
    controller.actions.refreshVersions();
  }, [controller, autoRefreshContext]);

  return { state, actions: controller ? controller.actions : null, controller };
}

export default useWorkspaceAgentRun;
