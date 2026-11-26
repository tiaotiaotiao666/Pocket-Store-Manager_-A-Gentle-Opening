/**
 * E1-C（T3）：工作区面板导出面（T4 从这里挂到右栏/工作台）。
 */

export { default as WorkspacePanel } from './WorkspacePanel.jsx';
export { default as WorkspaceView } from './WorkspaceView.jsx';
export { default as TargetPageField } from './TargetPageField.jsx';
export { default as ReferenceImageField } from './ReferenceImageField.jsx';
export { default as UtteranceField } from './UtteranceField.jsx';
export { default as RunControlBar } from './RunControlBar.jsx';
export { default as ProgressPanel } from './ProgressPanel.jsx';
export { default as CandidatePanel } from './CandidatePanel.jsx';
export { default as SubmissionPanel } from './SubmissionPanel.jsx';
export { default as LifecyclePanel } from './LifecyclePanel.jsx';
export { default as StatusBanner } from './StatusBanner.jsx';

export {
  WS_UI_CONTRACT_ID,
  WS_E_ROUND_ALLOWED_TARGET_PAGES,
  WS_LIMITS,
  WS_UI_ERROR_CODES,
  WS_CHECK_IDS,
  WS_CANDIDATE_EMPTY_TEXT,
  WS_VERIFICATION_EMPTY_TEXT,
  WS_EXPORT_HOST_MISSING_TEXT,
  describeFailure,
  describeReferenceImage,
  evaluateCandidateAcceptance,
  normalizeCandidateView,
  normalizeERoundTargetPages,
  normalizeTurnBudget,
  selectCandidateRejectionText,
} from './workspaceModel.mjs';

export { useWorkspaceAgentRun } from '../../../hooks/useWorkspaceAgentRun.js';
export { createWorkspaceAgentRun } from '../../../hooks/workspaceAgentRun.mjs';
