/**
 * E1-C UI 外壳（T3）：把 `workspaceAgentRun.mjs` 纯状态机接到 React。
 *
 * 只有这个文件能拿到 `src/services/workspaceAgent` facade 单例；
 * 组件层（`src/components/agent/workspace/**`）不 import 服务，只吃 props。
 */

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { workspaceAgent } from '../services/workspaceAgent/index.js';
import { createWorkspaceAgentRun } from './workspaceAgentRun.mjs';

const noopSubscribe = () => () => {};
const emptyState = () => null;

/**
 * @param {object} options
 * @param {string} options.projectId 当前项目 id
 * @param {object} [options.facade] 覆盖 facade（测试/预览注入；默认 `src/services/workspaceAgent`）
 * @param {(context:{projectId:string,versionId:string,treeDigest:string|null}) => any} [options.onExport]
 * @param {(context:{projectId:string}) => Promise<{ok:boolean, asset?:{assetId:string,name?:string,bytes?:number,mime?:string}, previewUrl?:string, cancelled?:boolean, reason?:string, message?:string}>} [options.onPickReferenceImage]
 *        桌面资产链（pickImages → attachImages → assetId）由 App 注入；缺省时面板如实 BLOCKED，不静默降级。
 * @param {boolean} [options.autoRefreshContext] 挂载时读一次 `getContext`（默认 true）
 */
export function useWorkspaceAgentRun({ projectId, facade = workspaceAgent, onExport = null, onPickReferenceImage = null, autoRefreshContext = true } = {}) {
  // T20 回归教训：picker 是 App 里的普通函数，每次渲染都是**新 identity**；
  // 如果直接进 `useMemo` 依赖，controller 会每次渲染重建 → 挂载 effect 里的
  // refreshContext/refreshVersions 又触发 setState → 无限渲染（窗口 a11y 树都建不出来）。
  // 所以这里把 picker 放进 ref，controller 只依赖“有没有 picker”。
  const pickRef = useRef(onPickReferenceImage);
  useEffect(() => {
    pickRef.current = onPickReferenceImage;
  }, [onPickReferenceImage]);
  const hasPicker = typeof onPickReferenceImage === 'function';

  const controller = useMemo(
    () => createWorkspaceAgentRun({
      facade,
      projectId,
      onExport,
      pickReferenceImage: hasPicker ? (context) => pickRef.current(context) : null,
    }),
    [facade, projectId, onExport, hasPicker],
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
