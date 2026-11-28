/**
 * E1 UI 外壳（T3）：Workspace Agent 工作区面板的**唯一展示口径**。
 *
 * 为什么单独一个纯模块：
 * - 组件（`.jsx`）只吃 props，状态机（`src/hooks/workspaceAgentRun.mjs`）只产状态，
 *   两侧都不各自发明“阶段白名单 / 四态词 / 错误文案 / 页面枚举”，避免第三、第四份副本；
 * - 进度阶段白名单、检查四态、树摘要格式**全部复用** `../e0/e0UiContract.mjs`（E0 已冻结的唯一 UI 口径），
 *   本模块只在其上追加 E1 需要的“本轮页面策略 / 错误呈现 / 候选视图归一 / 请求防串判定”；
 * - 纯函数、无 IO、无 React、不读 `window.smartStore`，可被 `node --test` 直接 import。
 *
 * 事实来源（只读）：
 * - `contracts/workspace-agent.v1.json#platformCommands.getCandidateView.returns`（候选视图字段）；
 * - `contracts/workspace-agent.v1.json#errorCodes`（错误码集合）；
 * - `docs/handoff/Workspace-Agent-E1-AgentTeams执行方案-2026-11-26.md` §T3（本轮交付与验收）。
 */

import {
  E0_CHECK_STATUSES,
  E0_STATUS_LABELS,
  E0_TARGET_PAGE_IDS,
  E0_TARGET_PAGE_LABELS,
  appendProgressStep,
  formatTreeDigest,
  isKnownStage,
  normalizeCheckStatus,
  windowProgressSteps,
} from '../e0/e0UiContract.mjs';

export const WS_UI_CONTRACT_ID = 'workspace-agent-e1-ui.v1';

/** 本轮只开放菜单页：其它 7 页**禁用并说明**，不做静默回退。 */
export const WS_E_ROUND_ALLOWED_TARGET_PAGES = Object.freeze(['menu']);

export const WS_E_ROUND_PAGE_DISABLED_REASON =
  '本轮（E1）只开放菜单页（menu）：其它页面等后续阶段开放，现在选择会被平台拒绝（AGENT_TARGET_PAGE_UNSUPPORTED）';

export const WS_LIMITS = Object.freeze({
  maxReferenceImages: 1,
  maxReferenceImageBytes: 2 * 1024 * 1024,
  maxUtteranceChars: 2000,
  maxSubmitSummaryChars: 240,
  maxProgressSteps: 200,
  imageMimeTypes: Object.freeze(['image/png', 'image/jpeg', 'image/webp']),
});

/** UI 侧自有的拦截码（不是平台码；前缀 `UI_` 明确区分，避免与契约 errorCodes 混淆）。 */
export const WS_UI_ERROR_CODES = Object.freeze({
  targetPageLocked: 'AGENT_TARGET_PAGE_UNSUPPORTED',
  imageBlocked: 'AGENT_IMAGE_INVALID',
  imageAssetRequired: 'UI_IMAGE_ASSET_REQUIRED',
  consentRequired: 'UI_CONSENT_REQUIRED',
  utteranceRequired: 'UI_UTTERANCE_REQUIRED',
  notRun: 'UI_NOT_RUN',
  partialConfirmRequired: 'UI_PARTIAL_CONFIRM_REQUIRED',
  exportBlocked: 'UI_EXPORT_BLOCKED',
  exportStale: 'UI_EXPORT_STALE',
  bridgeMissing: 'AGENT_RUNTIME_TOOL_MISSING',
});

/**
 * 错误码 → UI 呈现（`kind` 是验收要的显式状态，不是装饰）：
 * blocked / not-run / missing / stale / cancelled / bridge-missing / busy / limit / timeout / failed。
 */
export const WS_ERROR_PRESENTATION = Object.freeze({
  AGENT_RUNTIME_TOOL_MISSING: {
    kind: 'bridge-missing',
    label: '桥不可用（AGENT_RUNTIME_TOOL_MISSING）',
    hint: '桌面版 Workspace Agent 桥不可用：本轮任何“已完成/已采用/已导出”都不能显示。',
  },
  UI_NOT_RUN: {
    kind: 'not-run',
    label: '未运行（NOT_RUN）',
    hint: '这一步还没有可用的前置结果，NOT_RUN 不等于通过。',
  },
  AGENT_VERIFICATION_MISSING: {
    kind: 'missing',
    label: '证据缺失（MISSING）',
    hint: '缺少验证证据：不能据此声称已验收，也不能把预览当截图。',
  },
  AGENT_ATTEMPT_NOT_FOUND: {
    kind: 'missing',
    label: '候选不存在（MISSING）',
    hint: '当前 attempt 不存在或已被替换：请重新运行。',
  },
  AGENT_EVIDENCE_STALE: {
    kind: 'stale',
    label: '证据陈旧（STALE）',
    hint: '证据绑定的 treeDigest 与当前候选不一致：需要重跑检查并重新提交，旧证据不算通过。',
  },
  UI_EXPORT_STALE: {
    kind: 'stale',
    label: '导出证据陈旧（STALE）',
    hint: '版本指针在采用后发生变化（撤销/重做）：需要重新采用再导出。',
  },
  // P2/E-CLOSE：adopted 版本树导出执行器的真实错误码（由主进程 export-adopted.cjs 给出）。
  AGENT_EXPORT_NOT_ADOPTED: {
    kind: 'blocked',
    label: '没有可导出的 adopted 版本（BLOCKED）',
    hint: '导出只接受已 adopted 的 attempt：版本采用记录或 attempt 状态不符，本次没有产生导出物。',
  },
  AGENT_EXPORT_SOURCE_MISSING: {
    kind: 'missing',
    label: '派生导出树缺失（MISSING）',
    hint: 'adopt 期记录的派生导出树不存在或路径不规范：需要重跑 composer.dry-run 并重新提交/采用，本次没有产生导出物。',
  },
  AGENT_EXPORT_TARGET_NOT_EMPTY: {
    kind: 'blocked',
    label: '目标目录已存在且非空（BLOCKED）',
    hint: '同名导出目录已存在：绝不覆盖既有导出，请先自行确认或换一个目标位置。',
  },
  AGENT_EXPORT_TARGET_INVALID: {
    kind: 'blocked',
    label: '导出目标位置不可用（BLOCKED）',
    hint: '目标位置只能由主进程按既有 token 解析：链接/越界/不可写都直接拒绝。',
  },
  AGENT_EXPORT_APPID_FAILED: {
    kind: 'failed',
    label: 'AppID 写入失败（FAILED）',
    hint: 'AppID 后处理未通过自检：本次目标目录已清理，没有产生可用导出物。',
  },
  AGENT_EXPORT_FAILED: {
    kind: 'failed',
    label: '导出执行失败（FAILED）',
    hint: '复制或复核失败：本次创建的目标目录已删除，不留半成品。',
  },
  AGENT_EXPORT_IDENTITY_MISMATCH: {
    kind: 'stale',
    label: '版本身份不一致（STALE）',
    hint: '请求的 attempt/版本与当前版本指针或采用记录不一致：先采用，再按该 adopted 版本导出。',
  },
  AGENT_STATIC_GATE_FAILED: {
    kind: 'blocked',
    label: '静态门禁 BLOCKED',
    hint: '四项冻结检查没有全部 PASS：候选被门禁挡住，不能提交/采用。',
  },  AGENT_ADOPTION_FAILED: {
    kind: 'blocked',
    label: '采用被拒（BLOCKED）',
    hint: '采用条件不满足（状态/证据/门禁），没有落地任何版本。',
  },
  UI_PARTIAL_CONFIRM_REQUIRED: {
    kind: 'blocked',
    label: '待二次确认（BLOCKED）',
    hint: 'submission.partial=true：必须先勾选“已知是不完整候选仍要采用”，否则不能采用。',
  },
  UI_CONSENT_REQUIRED: {
    kind: 'blocked',
    label: '未同意发图（BLOCKED）',
    hint: '已选参考图但没有勾选同意：不允许把图发给模型，也不允许假装按图改过源码。',
  },
  UI_UTTERANCE_REQUIRED: {
    kind: 'blocked',
    label: '设想为空（BLOCKED）',
    hint: '先写一句“想怎么改”，空白设想不发起模型调用。',
  },
  UI_EXPORT_BLOCKED: {
    kind: 'blocked',
    label: '导出入口不可用（BLOCKED）',
    hint: '导出必须基于已采用的版本；本次点击没有产生任何导出物。',
  },
  AGENT_TARGET_PAGE_UNSUPPORTED: {
    kind: 'blocked',
    label: '目标页面不可用（BLOCKED）',
    hint: '该页面本轮没有开放或平台未给出可改事实：不能选择。',
  },
  AGENT_IMAGE_INVALID: {
    kind: 'blocked',
    label: '参考图不可用（BLOCKED）',
    hint: '参考图类型/大小不合格：视觉分析 BLOCKED，本轮不得声称为按图修改。',
  },
  UI_IMAGE_ASSET_REQUIRED: {
    kind: 'blocked',
    label: '参考图未绑定项目资产（BLOCKED）',
    hint: '平台只认既有资产链登记的 assetId：本地预览/data URL/绝对路径都不算。重新「选择一张参考图」走项目资产链；不想发图就先「移除已选参考图」，此时视觉分析如实标 NOT_RUN。',
  },
  AGENT_CANCELLED: {
    kind: 'cancelled',
    label: '已取消（AGENT_CANCELLED）',
    hint: '在途取消不写回合元数据、不写检查证据、不改候选树摘要；输入已保留。',
  },
  AGENT_ATTEMPT_BUSY: {
    kind: 'busy',
    label: '同一 attempt 已有在途调用（BUSY）',
    hint: '单 attempt 单在途：等上一次结束再操作，不重试轰炸。',
  },
  AGENT_TURN_LIMIT: {
    kind: 'limit',
    label: '回合预算用尽（TURN_LIMIT）',
    hint: 'startRun 占第 1 次、continueTurn 最多 1 次；失败/取消也不回退，没有免费重试。',
  },
  AGENT_TIMEOUT: {
    kind: 'timeout',
    label: '超时（TIMEOUT）',
    hint: '请求超时：不视为失败以外的任何“部分成功”，输入已保留可重试。',
  },
  AGENT_PAYLOAD_INVALID: {
    kind: 'failed',
    label: '请求无效（PAYLOAD_INVALID）',
    hint: '请求参数被平台拒绝：输入已保留，修正后可重试。',
  },
});

export const WS_DEFAULT_ERROR_PRESENTATION = Object.freeze({
  kind: 'failed',
  label: '失败',
  hint: '请求失败：输入已保留，可以修正后重试；失败不是通过。',
});

export const WS_CHECK_IDS = Object.freeze(['source.check', 'composer.dry-run', 'mini.check', 'output.consistency']);

export const WS_CHECK_LABELS = Object.freeze({
  'source.check': '源码静态检查',
  'composer.dry-run': 'Composer 组装 dry-run',
  'mini.check': '小程序静态校验',
  'output.consistency': '产物一致性检查',
});

export const WS_FILE_STATUS_LABELS = Object.freeze({
  added: '新增',
  modified: '修改',
  deleted: '删除',
});

export const WS_ATTEMPT_STATUS_LABELS = Object.freeze({
  open: '进行中（open）',
  submitted: '已提交（submitted）',
  adopted: '已采用（adopted）',
});

/** 候选视图“没读到”的显式口径：NOT_RUN 不是空。 */
export const WS_CANDIDATE_EMPTY_TEXT =
  '还没有候选视图（NOT_RUN）：先运行一次，候选 diff / 四检查 / issues 才有事实可看';

/* ------------------------------------------------------------------ */
/* 四检查的触发归属（E-F2）：Agent/Runtime 触发，UI 只读                 */
/*                                                                     */
/* 四项冻结检查（source.check / composer.dry-run / mini.check /         */
/* output.consistency）只能由运行时里模型调用 `run_check` 工具产生，     */
/* 绑定当前 attempt + treeDigest。工作区面板没有任何检查触发入口，       */
/* `runCheck/verifyWechat` 只是 facade 方法名，不是 UI 入口。            */
/* 因此本轮不新增「重跑检查」按钮，只把归属写在面板上。                   */
/* ------------------------------------------------------------------ */

export const WS_CHECKS_OWNERSHIP_TEXT =
  '四项检查由 Agent / Runtime 在运行与修复回合里触发（模型调用 run_check 工具，绑定当前 attempt + treeDigest）；'
  + '本面板只读展示，不提供「重跑检查」入口，用户不能单独重跑任何检查';

/** 没有任何检查事实时的显式口径：空 checks 一律读作 NOT_RUN，不得当成 PASS。 */
export const WS_CHECKS_NOT_RUN_TEXT =
  '四项检查：NOT_RUN（本轮还没有任何检查事实）。空 checks 不是 PASS：只有 Runtime 在运行/修复回合里真正跑过并回写状态，才可能显示 PASS';

export const WS_VERIFICATION_EMPTY_TEXT =
  '还没有真实微信截图（BLOCKED）：微信验证不可用时如实标 BLOCKED，不得用 React 预览截图顶替';

export const WS_EXPORT_HOST_MISSING_TEXT =
  '导出入口已就绪，但宿主还没接入导出执行器（T3 只提供入口；执行在 T4/Composer）：本次点击没有产生导出物';

/* ------------------------------------------------------------------ */
/* 「同源导出」判据（T12）                                             */
/*                                                                     */
/* 平台没有“按 adopted 版本再导出一次”的命令（24 个 facade 方法里没有， */
/* `agent:versions` 也不含导出树摘要）。因此“同源导出”只能表达成两件事： */
/*   1) 采用期按同一 treeSha256 口径复算、并与四处证据比对通过的摘要绑定； */
/*   2) 导出物仍走**项目既有**的「部署与导出」入口。                     */
/* 本模块只给判据与文案口径，绝不产出“已导出”字样。                     */
/* ------------------------------------------------------------------ */

export const WS_EXPORT_BINDING_STATUSES = Object.freeze({
  notAdopted: 'NOT_ADOPTED',
  ready: 'READY',
  missing: 'MISSING',
  stale: 'STALE',
  bridgeMissing: 'AGENT_RUNTIME_TOOL_MISSING',
});

export const WS_EXPORT_NOT_ADOPTED_TEXT =
  '尚未采用，无导出判据（NOT_ADOPTED）：采用之后才有 adoptedVersionId + treeDigest + exportTreeDigest 可绑定';

export const WS_EXPORT_SAME_SOURCE_TEXT =
  '同源判定：采用期按同一 treeSha256 口径重算派生导出树，并与候选树 / dry-run 证据 / 提交证据逐项比对通过；'
  + '导出物只能走项目既有「部署与导出」入口，本面板只给判据，永不显示「已导出」';

export const WS_EXPORT_DIGEST_SEMANTICS_TEXT =
  'treeDigest = 候选/版本源码树摘要，exportTreeDigest = 派生导出树摘要；两棵不同的树，语义不同，不得互相顶替';

export const WS_EXPORT_HOST_MISSING_LINE =
  '宿主导出执行器：MISSING（本应用未接 Composer 导出执行器）｜点击不产生导出物，也不会显示「已导出」';

/* ------------------------------------------------------------------ */
/* E-F3：adopted 版本树 → 可交付目录的导出执行器未接（如实降级）          */
/*                                                                     */
/* 本轮**不实现**新的导出执行器，也不新扩 Composer/IPC 导出链。          */
/* 面板只做两件事：                                                      */
/*   1) 展示同源判据（adoptedVersionId + treeDigest + exportTreeDigest）； */
/*   2) 指向项目既有「部署与导出」入口 —— 那个入口导出的是**项目组合计划**  */
/*      （Composer plan），不是这里展示的 adopted 版本树，两者不是同一对象。*/
/* 任何分支都不许出现「已导出」或暗示版本树导出已完成。                    */
/* ------------------------------------------------------------------ */

export const WS_EXPORT_EXECUTOR_NOT_IMPLEMENTED_TEXT =
  'adopted 版本树 → 可交付目录的导出执行器：MISSING / NOT_RUN'
  + '（执行器已接线，但本次还没有真实调用：只有真实导出并复核通过，状态才写 EXPORTED）';

export const WS_EXPORT_PROJECT_ENTRY_TEXT =
  '「去项目的导出入口」是**另一条链**：它打开项目既有的「部署与导出」，导出项目组合计划（Composer plan），'
  + '不是本面板展示的 adopted 版本树；两者不是同一对象，不能用它冒充版本树导出';

/* ------------------------------------------------------------------ */
/* P2/E-CLOSE：adopted 版本树 → 可交付目录的**真实导出执行器**（已接线）  */
/*                                                                     */
/* 事实来源：`agent:export-adopted`（主进程 `export-adopted.cjs`）。     */
/* 口径：                                                              */
/*   1) UI 只有「导出采用版本」一个入口，参数只有目标位置 token；        */
/*   2) 状态只有真实调用后才前进：NOT_RUN → RUNNING → EXPORTED/FAILED；  */
/*      EXPORTED 只在主进程返回真实结果（目录名 + 文件数 + 摘要）后写；   */
/*   3) 失败保留真实错误码与原因，绝不预写、也不假装「已导出」；         */
/*   4) 项目既有「部署与导出」入口是**另一条链**（composer 组合计划），   */
/*      与本面板的 adopted 版本树导出不是同一对象，文案必须写明。        */
/* ------------------------------------------------------------------ */

/** 既有安全目标位置 token（与主进程 `export-adopted.cjs#TARGET_TOKENS` 一致）。 */
export const WS_EXPORT_TARGET_TOKENS = Object.freeze(['__default__', '__preview__']);

export const WS_EXPORT_TARGET_LABELS = Object.freeze({
  __default__: '默认导出位置',
  __preview__: '应用内预览位置',
});

/** 执行器状态（只有这五个；EXPORTED 只能来自真实调用结果）。 */
export const WS_EXPORT_EXECUTOR_STATES = Object.freeze({
  notRun: 'NOT_RUN',
  running: 'RUNNING',
  exported: 'EXPORTED',
  failed: 'FAILED',
  blocked: 'BLOCKED',
  stale: 'STALE',
  cancelled: 'CANCELLED',
  requested: 'REQUESTED',
});

export const WS_EXPORT_ADOPTED_EXECUTOR_TEXT =
  'adopted 版本树 → 可交付目录：主进程按 adoptedVersionId 复用 adopt 期已校验的派生导出树，'
  + '重算候选 treeDigest 与 exportTreeDigest 后才复制；目标目录必须不存在或为空，绝不覆盖既有导出';

export const WS_EXPORT_ADOPTED_CHAIN_TEXT =
  '本按钮导出的是**adopted 版本树**（`agent:export-adopted`，另一条链上独立的执行器）；'
  + '项目既有「部署与导出」导出的是**项目组合计划**（Composer plan）。两条链不同源、不同产物，不得互相顶替';

export const WS_EXPORT_EXPORTED_NOTE_TEXT =
  'EXPORTED 只表示主进程真实完成复制并复核通过（目录名 + 文件数 + 导出树摘要都在上方）；'
  + '它不等于微信运行时验收，也不改动 adopted 版本与候选树摘要';

/** 控制器产出的导出执行结果 → 展示层口径（有界、去噪、不回传任何路径）。 */
export function describeExportExecution(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const allowed = Object.values(WS_EXPORT_EXECUTOR_STATES);
  const status = allowed.includes(source.status) ? source.status : WS_EXPORT_EXECUTOR_STATES.notRun;
  return Object.freeze({
    status,
    versionId: boundedText(source.versionId, 64) || null,
    targetToken: WS_EXPORT_TARGET_TOKENS.includes(source.targetToken) ? source.targetToken : null,
    targetName: boundedText(source.targetName, 96) || null,
    fileCount: Number.isInteger(source.fileCount) && source.fileCount > 0 ? source.fileCount : null,
    exportTreeDigest: boundedText(source.exportTreeDigest, 80) || null,
    sourceExportTreeDigest: boundedText(source.sourceExportTreeDigest, 80) || null,
    appidKind: boundedText(source.appidKind, 24) || null,
    code: boundedText(source.code, 48) || null,
    note: boundedText(source.note, 240),
    at: source.at || null,
  });
}

/** 执行器状态的可读名称（UIA `Name` 直接读状态值，不靠反推）。 */
export function exportExecutorLabel(described) {
  const view = described && described.status ? described : describeExportExecution(null);
  const target = view.targetName ? `｜目标目录 ${view.targetName}` : '';
  const files = view.fileCount ? `｜文件数 ${view.fileCount}` : '';
  const digest = view.exportTreeDigest ? `｜导出树摘要 ${view.exportTreeDigest}` : '';
  return `版本树导出执行器：${view.status}${target}${files}${digest}`;
}

/** 控制器产出的只读导出判据 → 展示层口径（有界、去噪、不回传任何路径）。 */
export function normalizeExportBinding(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const allowed = Object.values(WS_EXPORT_BINDING_STATUSES);
  const status = allowed.includes(source.status) ? source.status : WS_EXPORT_BINDING_STATUSES.notAdopted;
  const digest = (value) => {
    const text = boundedText(value, 80);
    return text || null;
  };
  return Object.freeze({
    status,
    adoptedVersionId: boundedText(source.adoptedVersionId, 64) || null,
    currentVersionId: boundedText(source.currentVersionId, 64) || null,
    sourceTreeDigest: digest(source.sourceTreeDigest),
    exportTreeDigest: digest(source.exportTreeDigest),
    exportRelative: boundedText(source.exportRelative, 160) || null,
    submissionExportTreeDigest: digest(source.submissionExportTreeDigest),
    matchesSubmission: typeof source.matchesSubmission === 'boolean' ? source.matchesSubmission : null,
    hostExecutor: boundedText(source.hostExecutor, 24) || 'MISSING',
    note: boundedText(source.note, 240),
    at: source.at || null,
  });
}

/** 导出判据的标题 + 说明（组件只用这两个字符串，不在 JSX 里另编一套文案）。 */
export function describeExportBinding(raw) {
  const binding = normalizeExportBinding(raw);
  const ready = binding.status === WS_EXPORT_BINDING_STATUSES.ready;
  let explanation = WS_EXPORT_SAME_SOURCE_TEXT;
  if (binding.status === WS_EXPORT_BINDING_STATUSES.notAdopted) explanation = WS_EXPORT_NOT_ADOPTED_TEXT;
  else if (binding.status === WS_EXPORT_BINDING_STATUSES.missing) {
    explanation = `导出树摘要缺失（MISSING）：${binding.note || 'core 没有返回 exportTreeDigest，同源无法证明'}｜${WS_EXPORT_HOST_MISSING_LINE}`;
  } else if (binding.status === WS_EXPORT_BINDING_STATUSES.stale) {
    explanation = `判据失效（STALE）：${binding.note || '当前版本指针已不是被采用的版本'}`;
  } else if (binding.status === WS_EXPORT_BINDING_STATUSES.bridgeMissing) {
    explanation = '桥不可用（AGENT_RUNTIME_TOOL_MISSING）：读不到导出判据，更不得显示「已导出」';
  }
  const headline = ready
    ? `导出同源判据：READY（已采用 ${binding.adoptedVersionId || '未知版本'}）`
    : `导出同源判据：${binding.status}`;
  return Object.freeze({ binding, ready, headline, explanation });
}

/**
 * T19：三个状态节点的**无障碍可读名称**（UIA `Name` 直接读值，不做推反）。
 *
 * 为什么需要：`<p aria-label="导出同源判据标题">` 这类静态标签会让 UIA 只读到标签本身，
 * 真实状态值 NOT_ADOPTED / READY / MISSING 读不到，验收只能靠“哪个子块渲染了”反推。
 * 这里把状态值直接写进名称，状态一变名称就变：
 * - headline：`导出同源判据：<status>`（READY 时带 adoptedVersionId）
 * - explain ：`导出同源判定说明（<status>）：<一句话解释>`
 * - host    ：`宿主导出执行器：<READY|MISSING>`
 */
export function exportBindingLabels(described, hostExecutor) {
  const view = described && described.binding ? described : describeExportBinding(null);
  const status = view.binding.status;
  const host = hostExecutor === 'READY' ? 'READY' : 'MISSING';
  return Object.freeze({
    headline: view.headline,
    explain: `导出同源判定说明（${status}）：${view.explanation}`,
    host: `宿主导出执行器：${host}${host === 'READY' ? '（已接宿主执行器）' : '（未接宿主执行器，本应用不产生导出物）'}`,
  });
}

function boundedText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function readStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const text = boundedText(item, 160);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function integerOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

/** 错误呈现归一：接受 envelope（{code,message}）或裸 code。 */
export function describeFailure(input) {
  const source = typeof input === 'string' ? { code: input } : (input && typeof input === 'object' ? input : {});
  const code = typeof source.code === 'string' && source.code ? source.code : 'AGENT_PAYLOAD_INVALID';
  const base = WS_ERROR_PRESENTATION[code] || WS_DEFAULT_ERROR_PRESENTATION;
  return Object.freeze({
    code,
    kind: base.kind,
    label: base.label,
    hint: base.hint,
    message: boundedText(source.message, 240) || base.label,
  });
}

export function isBlockingErrorKind(kind) {
  return ['bridge-missing', 'blocked', 'missing', 'stale', 'not-run', 'busy', 'limit', 'timeout', 'failed'].includes(kind);
}

/**
 * 本轮页面策略：**只开放 menu**，其它 7 页禁用并给出原因。
 * `raw` 来自平台 `getContext.targetPages[{id,enabled,reasons}]`；未加载时（空数组）按本轮策略先开放菜单页，
 * 平台仍会在 runTurn 时复核（UI 不替平台盖章）。
 */
export function normalizeERoundTargetPages(raw) {
  const input = Array.isArray(raw) ? raw : [];
  const byId = new Map();
  const rejected = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id : '';
    if (!E0_TARGET_PAGE_IDS.includes(id)) {
      if (id) rejected.push(id);
      continue;
    }
    byId.set(id, item);
  }
  const factsLoaded = input.length > 0;
  const pages = E0_TARGET_PAGE_IDS.map((id) => {
    const item = byId.get(id) || null;
    const platformEnabled = Boolean(item && item.enabled === true);
    const allowedInRound = WS_E_ROUND_ALLOWED_TARGET_PAGES.includes(id);
    const enabled = factsLoaded ? (allowedInRound && platformEnabled) : allowedInRound;
    const reasons = readStringList(item && item.reasons);
    let reason = '';
    if (!enabled) {
      if (!allowedInRound) reason = WS_E_ROUND_PAGE_DISABLED_REASON;
      else reason = reasons[0] || '平台没有给出该页面可改的事实（BLOCKED）';
    }
    return Object.freeze({
      id,
      label: E0_TARGET_PAGE_LABELS[id] || id,
      enabled,
      allowedInRound,
      platformEnabled,
      reason,
    });
  });
  const allDisabled = !pages.some((page) => page.enabled);
  const blockedReasons = readStringList(
    pages.find((page) => page.allowedInRound && !page.enabled)
      ? (byId.get(WS_E_ROUND_ALLOWED_TARGET_PAGES[0]) || {}).reasons
      : null,
  );
  return Object.freeze({
    pages: Object.freeze(pages),
    rejected: Object.freeze(rejected),
    factsLoaded,
    allDisabled,
    // 全部页面都被平台禁用时的**如实说明**：这是平台事实（例如 getContext 没带候选树），
    // UI 不替平台盖章去放开菜单页，只把平台给的原因原样说清楚。
    blockedNote: allDisabled
      ? `目标页全部被平台禁用（BLOCKED）：平台 getContext 返回的 8 页 enabled 都是 false${blockedReasons.length ? `，首个原因：${blockedReasons[0]}` : ''}；UI 不替平台放开菜单页，需平台提供候选树事实`
      : '',
    note: factsLoaded
      ? '页面事实来自平台 getContext；本轮只开放菜单页。'
      : '尚未读到平台页面事实（getContext 未返回）：按本轮策略先开放菜单页，平台仍会在运行时复核。',
  });
}

export function pickERoundTargetPage(pageState, id) {
  const pages = (pageState && Array.isArray(pageState.pages)) ? pageState.pages : [];
  const page = pages.find((entry) => entry.id === id) || null;
  if (!page) {
    return { ok: false, code: WS_UI_ERROR_CODES.targetPageLocked, message: '目标页面不在 8 页冻结枚举内' };
  }
  if (!page.enabled) {
    return { ok: false, code: WS_UI_ERROR_CODES.targetPageLocked, message: page.reason || WS_E_ROUND_PAGE_DISABLED_REASON, page };
  }
  return { ok: true, page };
}

/* ------------------------------------------------------------------ */
/* T20：参考图必须绑定项目资产（assetId），不许静默降级为纯文本           */
/* ------------------------------------------------------------------ */

/** 没有 assetId 时的如实口径：本地预览不算“能被模型看到的图”。 */
export const WS_IMAGE_ASSET_REQUIRED_TEXT =
  '参考图未绑定项目资产（BLOCKED）：平台只认既有资产链登记的 assetId（data URL / 绝对路径一律被拒），本轮默认不发图';

/** 浏览器模式（没有桌面资产链）时的如实口径。 */
export const WS_IMAGE_DESKTOP_REQUIRED_TEXT =
  '浏览器模式不会把参考图写进项目资产（DESKTOP_REQUIRED）：视觉分析 BLOCKED，本轮不能声称“按图改源码”';

/** 选图失败 / 取消但旧图没有 assetId 时的如实口径。 */
export const WS_IMAGE_PICK_FAILED_TEXT = '参考图选择或资产登记失败（BLOCKED）：本轮不会发送图片';

/**
 * run() 在没有 assetId 时的拦截文案：**没有绕过口子**（不接受“确认本轮纯文本运行”勾选）。
 * 要跑纯文本，必须先「移除已选参考图」，那时视觉分析如实标 NOT_RUN。
 */
export const WS_IMAGE_NOT_BOUND_RUN_TEXT =
  '参考图没有绑定项目资产（UI_IMAGE_ASSET_REQUIRED）：本轮不发送图片，也不允许运行。'
  + '请重新「选择一张参考图」走项目资产链（pickImages → attachImages → assetId），或先「移除已选参考图」再以纯文本运行（此时视觉分析 NOT_RUN）';

/** 完全未选图的普通文本运行：允许，但必须明示视觉分析 NOT_RUN（不得声称按图修改）。 */
export const WS_IMAGE_NOT_RUN_NOTICE =
  '本轮没有选择参考图：视觉分析 NOT_RUN（MISSING），只按文字设想改源码，不得声称「按图修改」';

/**
 * assetId 的短引用（UI 只显示尾 8 位，绝不展示完整 id 之外的路径/data URL）。
 * 空值返回 ''，调用方负责显示 BLOCKED 原因。
 */
export function shortAssetId(assetId) {
  if (typeof assetId !== 'string') return '';
  const value = assetId.trim();
  if (!value) return '';
  const tail = value.length <= 8 ? value : value.slice(-8);
  return `asset …${tail}`;
}

/**
 * 参考图描述：缺图必须同时露出 MISSING 与 BLOCKED，不许悄悄退化成纯文本生成。
 *
 * T20 起新增一条硬规则：**只有拿到 assetId 才允许 READY**；
 * 只有本地 File 预览（无 assetId）一律 BLOCKED，并给出该走哪条资产链的原因。
 */
export function describeReferenceImage(image) {
  if (!image || typeof image !== 'object') {
    return Object.freeze({
      state: 'MISSING',
      visionStatus: 'BLOCKED',
      canRunVision: false,
      consentRequired: false,
      assetBound: false,
      assetShortId: '',
      text: '未选择参考图（MISSING）：视觉分析 BLOCKED，本轮不能声称“按图改源码”',
    });
  }
  const assetShortId = shortAssetId(image.assetId);
  if (image.state === 'BLOCKED') {
    return Object.freeze({
      state: 'BLOCKED',
      visionStatus: 'BLOCKED',
      canRunVision: false,
      consentRequired: true,
      assetBound: Boolean(assetShortId),
      assetShortId,
      text: image.reason || '参考图不合格（BLOCKED）：换一张 PNG/JPEG/WebP 且不超过 2 MiB 的图',
    });
  }
  if (!assetShortId) {
    // 只做了本地预览：不许 READY，也不许静默降级
    return Object.freeze({
      state: 'BLOCKED',
      visionStatus: 'BLOCKED',
      canRunVision: false,
      consentRequired: false,
      assetBound: false,
      assetShortId: '',
      text: `${WS_IMAGE_ASSET_REQUIRED_TEXT}（当前：${image.name || '参考图'} 只有本地预览）`,
    });
  }
  return Object.freeze({
    state: 'READY',
    visionStatus: 'NOT_RUN',
    canRunVision: true,
    consentRequired: true,
    assetBound: true,
    assetShortId,
    text: `参考图已登记为项目资产（${assetShortId}），尚待模型读取像素（视觉分析 NOT_RUN）`,
  });
}

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '大小未知';
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
  return `${Math.max(1, Math.round(value / 1024))} KiB`;
}

export function formatDigest(digest) {
  const formatted = formatTreeDigest(typeof digest === 'string' ? digest : '');
  return Object.freeze({ full: formatted.full, short: formatted.short });
}

/**
 * 候选视图归一（`getCandidateView.returns`）。
 * 不静默丢任何东西：截断有 `filesTruncated`/`filesTruncatedCount`，未知检查态降级为 NOT_RUN 并保留原值。
 */
export function normalizeCandidateView(data) {
  const source = data && typeof data === 'object' ? data : {};
  const files = Array.isArray(source.files) ? source.files.slice(0, 64).map((item) => {
    const file = item && typeof item === 'object' ? item : {};
    const status = ['added', 'modified', 'deleted'].includes(file.status) ? file.status : 'modified';
    const added = integerOrNull(file.addedLines);
    const removed = integerOrNull(file.removedLines);
    return Object.freeze({
      path: boundedText(file.path, 240) || '(未命名文件)',
      status,
      statusLabel: WS_FILE_STATUS_LABELS[status],
      addedLines: added,
      removedLines: removed,
      deltaText: `+${added === null ? '?' : added} / -${removed === null ? '?' : removed}`,
    });
  }) : [];

  const checks = Array.isArray(source.checks) ? source.checks.map((item) => {
    const check = item && typeof item === 'object' ? item : {};
    const normalized = normalizeCheckStatus(check.status);
    const checkId = boundedText(check.checkId, 60) || '(未知检查项)';
    return Object.freeze({
      checkId,
      label: WS_CHECK_LABELS[checkId] || `未知检查项（${checkId}）`,
      status: normalized.status,
      statusLabel: normalized.unknown
        ? `${E0_STATUS_LABELS[normalized.status]}（原始值未被四态口径接受：${normalized.raw || '空'}）`
        : E0_STATUS_LABELS[normalized.status],
      statusUnknown: normalized.unknown,
      rawStatus: normalized.raw,
      stale: check.stale === true,
      staleText: check.stale === true ? '证据陈旧（stale）：需要重跑该检查' : '证据与当前候选一致',
      at: typeof check.at === 'string' ? check.at : null,
    });
  }) : [];

  const issues = Array.isArray(source.issues) ? source.issues.slice(0, 20).map((item) => {
    const issue = item && typeof item === 'object' ? item : {};
    const line = integerOrNull(issue.line);
    const file = boundedText(issue.file, 240);
    return Object.freeze({
      checkId: boundedText(issue.checkId, 60) || '(未知检查项)',
      code: boundedText(issue.code, 64) || 'CHECK_ISSUE',
      severity: ['low', 'medium', 'high'].includes(issue.severity) ? issue.severity : 'medium',
      file,
      line,
      message: boundedText(issue.message, 240) || '检查问题',
      locationText: file ? (line ? `${file}:${line}` : file) : (line ? `第 ${line} 行` : '位置未给出'),
    });
  }) : [];

  const blockReasons = Array.isArray(source.blockReasons) ? source.blockReasons.map((item) => {
    const reason = item && typeof item === 'object' ? item : {};
    return Object.freeze({
      code: boundedText(reason.code, 64) || 'AGENT_ADOPTION_FAILED',
      message: boundedText(reason.message, 240) || '平台未给出原因',
    });
  }) : [];

  const submission = source.submission && typeof source.submission === 'object'
    ? Object.freeze({
      candidateId: typeof source.submission.candidateId === 'string' ? source.submission.candidateId : null,
      revision: integerOrNull(source.submission.revision),
      treeDigest: typeof source.submission.treeDigest === 'string' ? source.submission.treeDigest : null,
      partial: source.submission.partial === true,
      at: typeof source.submission.at === 'string' ? source.submission.at : null,
    })
    : null;

  const adopted = source.adopted && typeof source.adopted === 'object'
    ? Object.freeze({
      versionId: typeof source.adopted.versionId === 'string' ? source.adopted.versionId : null,
      at: typeof source.adopted.at === 'string' ? source.adopted.at : null,
    })
    : null;

  const status = ['open', 'submitted', 'adopted'].includes(source.status) ? source.status : 'open';
  const filesTruncated = source.filesTruncated === true;
  const filesTruncatedCount = Number.isInteger(source.filesTruncatedCount) && source.filesTruncatedCount > 0
    ? source.filesTruncatedCount
    : 0;
  const digest = formatDigest(source.treeDigest);

  return Object.freeze({
    runId: typeof source.runId === 'string' ? source.runId : '',
    turnId: typeof source.turnId === 'string' ? source.turnId : '',
    attemptId: typeof source.attemptId === 'string' ? source.attemptId : '',
    status,
    statusLabel: WS_ATTEMPT_STATUS_LABELS[status],
    revision: Number.isInteger(source.revision) ? source.revision : 1,
    treeDigest: digest.full,
    treeDigestShort: digest.short,
    baseVersionId: typeof source.baseVersionId === 'string' ? source.baseVersionId : null,
    baseTreeDigest: typeof source.baseTreeDigest === 'string' ? source.baseTreeDigest : null,
    targetPage: typeof source.targetPage === 'string' ? source.targetPage : null,
    files: Object.freeze(files),
    fileCount: files.length,
    filesTruncated,
    filesTruncatedCount,
    filesTruncatedText: filesTruncated
      ? `变更文件已截断：另有 ${filesTruncatedCount} 个文件未列出（pages/** 优先，绝不静默丢页面改动）`
      : '变更文件未截断（完整变更集）',
    checks: Object.freeze(checks),
    checkStatuses: Object.freeze(checks.map((check) => check.status)),
    staleCheckIds: Object.freeze(checks.filter((check) => check.stale).map((check) => check.checkId)),
    issues: Object.freeze(issues),
    submission,
    partial: source.partial === true,
    adopted,
    canAdopt: source.canAdopt === true,
    canAdoptText: source.canAdopt === true
      ? '可以采用（已提交 + 四检查 PASS + 证据摘要一致）'
      : '当前不能采用：见下面的阻断原因',
    blockReasons: Object.freeze(blockReasons),
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : null,
  });
}

/**
 * 请求防串判定（runId / attemptId / revision）。
 * 旧响应**不得覆盖新候选**：序号过期、run/attempt 不匹配、revision 回退一律拒收。
 */
export function evaluateCandidateAcceptance(input) {
  const source = input && typeof input === 'object' ? input : {};
  const { seq, latestSeq, current, incoming, applied } = source;
  if (!Number.isInteger(seq) || !Number.isInteger(latestSeq) || seq !== latestSeq) {
    return Object.freeze({ accepted: false, reason: 'superseded' });
  }
  if (!incoming || typeof incoming !== 'object') {
    return Object.freeze({ accepted: false, reason: 'invalid' });
  }
  const currentRunId = current && typeof current.runId === 'string' ? current.runId : '';
  const incomingRunId = typeof incoming.runId === 'string' ? incoming.runId : '';
  if (!incomingRunId || incomingRunId !== currentRunId) {
    return Object.freeze({ accepted: false, reason: 'run-mismatch' });
  }
  const currentAttemptId = current && typeof current.attemptId === 'string' ? current.attemptId : '';
  const incomingAttemptId = typeof incoming.attemptId === 'string' ? incoming.attemptId : '';
  if (!incomingAttemptId || (currentAttemptId && incomingAttemptId !== currentAttemptId)) {
    return Object.freeze({ accepted: false, reason: 'attempt-mismatch' });
  }
  const incomingRevision = Number.isInteger(incoming.revision) ? incoming.revision : 0;
  if (applied && applied.runId === incomingRunId && applied.attemptId === incomingAttemptId
    && Number.isInteger(applied.revision) && incomingRevision < applied.revision) {
    return Object.freeze({ accepted: false, reason: 'revision-regression' });
  }
  return Object.freeze({ accepted: true, reason: null });
}

export function selectCandidateRejectionText(reason) {
  switch (reason) {
    case 'superseded':
      return '已丢弃一次过期候选视图响应：同一 attempt 已有更新的请求（旧响应不覆盖新候选）';
    case 'run-mismatch':
      return '已丢弃不属于当前 run 的候选视图响应（runId 不一致），旧 run 不得覆盖新候选';
    case 'attempt-mismatch':
      return '已丢弃不属于当前 attempt 的候选视图响应（attemptId 不一致）';
    case 'revision-regression':
      return '已丢弃 revision 回退的候选视图响应：旧 revision 不得覆盖新候选';
    default:
      return '已丢弃无法校验身份的候选视图响应';
  }
}

/** 进度：白名单 stage 走 E0 唯一口径；**未知 stage 也保留一步**并显示「未知阶段（x）」。 */
export function appendWorkspaceProgress(steps, payload) {
  return appendProgressStep(steps, payload);
}

export function windowWorkspaceProgress(steps, maxSteps = WS_LIMITS.maxProgressSteps) {
  return windowProgressSteps(steps, maxSteps);
}

export function isKnownWorkspaceStage(stage) {
  return isKnownStage(stage);
}

/**
 * 回合预算（`getAttempt.turnBudget`，R01-F3 冻结视图）：UI **只读事实**，不自己算、不 sleep。
 * `inFlight=true` → 禁止 continueTurn/submit/adopt；`turnLimitReached=true` → 继续回合禁用。
 */
export function normalizeTurnBudget(raw) {
  const source = raw && typeof raw === 'object' ? raw : null;
  if (!source) {
    return Object.freeze({
      known: false,
      directTurns: null,
      maxDirectTurns: null,
      remainingTurns: null,
      turnLimitReached: false,
      inFlight: false,
      text: '回合预算未知（getAttempt 还没返回）：按“不可再发回合”处理',
    });
  }
  const directTurns = Number.isInteger(source.directTurns) ? source.directTurns : null;
  const maxDirectTurns = Number.isInteger(source.maxDirectTurns) ? source.maxDirectTurns : null;
  const remainingTurns = Number.isInteger(source.remainingTurns) ? source.remainingTurns : null;
  const turnLimitReached = source.turnLimitReached === true;
  const inFlight = source.inFlight === true;
  const parts = [
    `已用 direct 回合 ${directTurns === null ? '?' : directTurns}/${maxDirectTurns === null ? '?' : maxDirectTurns}`,
    `剩余 ${remainingTurns === null ? '?' : remainingTurns}`,
    inFlight ? '有回合在途（inFlight）：继续/提交/采用都不可发' : '无在途回合',
    turnLimitReached ? '额度已用尽（第 3 次起恒为 AGENT_TURN_LIMIT）' : '额度仍可用',
  ];
  return Object.freeze({
    known: true,
    directTurns,
    maxDirectTurns,
    remainingTurns,
    turnLimitReached,
    inFlight,
    canContinue: !inFlight && !turnLimitReached,
    canSubmitOrAdopt: !inFlight,
    text: parts.join('｜'),
  });
}

export { E0_CHECK_STATUSES };
