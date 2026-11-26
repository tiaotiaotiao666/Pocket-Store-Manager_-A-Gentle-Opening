#!/usr/bin/env node
'use strict';

/**
 * E1-D（T4）：工作区面板（参考图改源码）的 UIA 控件断言。
 *
 * 为什么单独一条：`npm run agent:smoke` 走的是「工作台 → 设置页 → 返回」的闭环，
 * 本脚本只负责**新增关键控件**是否真的进了 Windows 无障碍树（UIA），
 * 断言缺失即退出码 1，环境不可用退出码 2 —— 两种情况都不写 PASS。
 *
 * 事实口径：
 * - 名称/automation_id 都来自真实快照（agent-desktop 读 UIA），不是读源码猜的；
 * - 面板挂在既有右栏「项目信息」卡片里，所以脚本会先打开一个项目并切到「项目信息」；
 * - 微信验证位置必须是 BLOCKED（不得用 React 预览截图顶替微信运行时截图）；
 * - 导出入口必须显式 BLOCKED（核心没有按 adopted 版本导出的入口）。
 *
 * 用法：
 *   node scripts/workspace-ui-verify.cjs [--window-id w-xxx] [--timeout-ms 25000] [--json]
 *
 * 退出码：0 全部断言通过；1 断言失败（控件缺失/文案不符）；2 环境不可用（未启动/无无障碍）。
 */

const {
  AgentDesktopError,
  findWindow,
  getStatus,
  snapshot,
  clickByQuery,
  hasText,
} = require('./agent-debug.cjs');

const PANEL_TEXT = '参考图改源码';
const PROJECT_INFO_TAB = '项目信息';

/** 新增关键控件：每条都要能在无障碍树里按「可读名称」或「automation_id」找到。 */
const REQUIRED_CONTROLS = [
  { label: '工作区容器', text: '参考图改源码', automationId: 'ws-workspace-panel' },
  { label: '目标页选择字段', text: '目标页面选择', automationId: 'ws-target-page-field' },
  { label: '目标页单选组', text: '目标页面（一次只改一个页面）', automationId: '' },
  { label: '菜单页单选', text: '菜单页（menu）', automationId: 'ws-target-page-menu' },
  { label: '参考图状态字段（读值：READY 带资产短引用 / BLOCKED 带原因）', text: '参考图状态', automationId: 'ws-reference-image-state' },
  { label: '参考图选择按钮', text: '选择一张参考图', automationId: 'ws-reference-image-pick' },
  { label: '参考图同意勾选', text: '同意把参考图发给模型', automationId: 'ws-consent-checkbox' },
  { label: '设想输入框', text: '设想内容', automationId: 'ws-utterance-input' },
  { label: '运行按钮', text: '运行一次', automationId: 'ws-run-button' },
  { label: '取消按钮', text: '取消当前运行', automationId: 'ws-cancel-button' },
  { label: '继续修复回合按钮', text: '追加一次修复回合', automationId: 'ws-continue-button' },
  { label: '候选面板', text: '候选视图', automationId: 'ws-candidate-panel' },
  { label: '候选说明输入框', text: '候选说明', automationId: 'ws-submit-summary' },
  { label: '提交候选按钮', text: '提交当前候选', automationId: 'ws-submit-button' },
  { label: '采用候选按钮', text: '采用已提交的候选', automationId: 'ws-adopt-button' },
  { label: 'partial 二次确认勾选', text: '二次确认：已知候选不完整仍要采用', automationId: 'ws-partial-confirm-checkbox' },
  { label: '撤销按钮', text: '撤销：回到上一个版本', automationId: 'ws-undo-button' },
  { label: '重做按钮', text: '重做：前进到下一个版本', automationId: 'ws-redo-button' },
  { label: '重开项目按钮', text: '重开项目：恢复当前版本与工作区', automationId: 'ws-reopen-button' },
  { label: '刷新版本指针按钮', text: '刷新项目当前版本指针', automationId: 'ws-refresh-versions-button' },
  { label: '项目当前版本指针', text: '项目当前版本', automationId: 'ws-project-version' },
  { label: '核对导出判据按钮', text: '核对导出同源判据', automationId: 'ws-export-button' },
  { label: '导出同源判据区块', text: '导出同源判据', automationId: 'ws-export-binding' },
  // T19：三个状态节点改为「名称里带真实状态值」，UIA 直接读值，不再靠子块反推
  { label: '导出判据标题（读值 NOT_ADOPTED/READY/MISSING/STALE）', text: '导出同源判据：', automationId: 'ws-export-binding-headline' },
  { label: '导出判据判定说明（读值）', text: '导出同源判定说明（', automationId: 'ws-export-binding-explain' },
  { label: '宿主导出执行器（读值 MISSING/READY）', text: '宿主导出执行器：', automationId: 'ws-export-host-status' },
  { label: '导出状态说明', text: '导出状态', automationId: 'ws-export-status' },
  { label: '去既有导出入口按钮', text: '改用项目既有导出入口', automationId: 'ws-open-project-export-button' },
  // E-F3：adopted 版本树 → 可交付目录的导出执行器本轮未接，面板必须如实写 MISSING / NOT_RUN
  { label: '版本树导出执行器状态（读值 MISSING / NOT_RUN）', text: '版本树导出执行器状态', automationId: 'ws-export-executor-not-implemented' },
  // E-F2：四项检查由 Agent/Runtime 触发、UI 只读（不新增触发入口）
  { label: '四项检查触发归属说明', text: '四项检查触发归属', automationId: 'ws-checks-ownership' },
  { label: '读取微信截图按钮', text: '读取真实微信验证截图', automationId: 'ws-verification-button' },
  { label: '微信截图状态', text: '微信截图状态', automationId: 'ws-verification-status' },
];

/* ------------------------------------------------------------------ */
/* 条件控件：观测器 + SKIPPED 文案                                      */
/*                                                                     */
/* 教训（T18）：原先把“前提没满足”直译成一句话，把前提条件当成当前事实写出来     */
/* （`…：已选择参考图（参考图状态：READY）`），而真实快照是 `参考图状态：MISSING`，  */
/* 验收只读日志时会把两种口径读反。                                                   */
/* 现在一律：**前置条件用「仅在…时」表述**，**当前事实直接抄当前快照**，  */
/* 两者分开写，且当前事实只从 snapshot 里读，不再由静态文案臆造。        */
/* ------------------------------------------------------------------ */

/** 取某个 id 节点的可读名称（找不到返回 ''）。 */
function readNodeName(snap, automationId) {
  if (!snap || !Array.isArray(snap.nodes)) return '';
  const node = snap.nodes.find((item) => item && item.automationId === automationId);
  return node && typeof node.name === 'string' ? node.name : '';
}

/** 当前参考图状态（直接读 `参考图状态：xxx` 这行的真实文本）。 */
function observeReferenceImage(snap) {
  if (!snap || !Array.isArray(snap.nodes)) return '参考图状态未知（快照不可用）';
  const node = snap.nodes.find((item) => item && item.role === 'status' && /参考图状态：/.test(item.name || ''));
  if (node && node.name) return node.name;
  const byText = snap.nodes.find((item) => item && /参考图状态：/.test(item.name || ''));
  return byText && byText.name ? byText.name : '参考图状态：未读到（快照里没有该行）';
}

/** 当前候选视图状态（NOT_RUN = 还没跑过）。 */
function observeCandidateView(snap) {
  if (!snap || !Array.isArray(snap.nodes)) return '候选视图状态未知（快照不可用）';
  const joined = snap.nodes.map((item) => (item && item.name) || '').join('\n');
  if (/还没有候选/.test(joined)) return '候选视图：NOT_RUN（面板显示「还没有候选」）';
  return '候选视图：已就绪（面板已有候选内容）';
}

/** 导出判据区块里“READY 才渲染”的子块 id（任一可见即视为判据已就绪）。 */
const EXPORT_READY_NODE_IDS = ['ws-export-source-digest', 'ws-export-tree-digest', 'ws-export-relative', 'ws-export-digest-semantics'];

/**
 * 当前导出同源判据状态——只用无障碍树里**真读得到**的事实推出来：
 * 1) 有「尚未采用，无导出判据」提示 → NOT_ADOPTED；
 * 2) 有 READY 才渲染的摘要行 → READY；
 * 3) 万一将来标题文本被暴露到树里，直接抄 `导出同源判据：xxx`；
 * 4) 都没有 → 如实说“读不到”，绝不猜 READY。
 */
function observeExportBinding(snap) {
  if (!snap || !Array.isArray(snap.nodes)) return '导出同源判据状态：读不到（快照不可用）';
  const hasNode = (id) => snap.nodes.some((node) => node && node.automationId === id);
  // 1) 首选直接读值：T19 起 headline 的可读名称就是「导出同源判据：<状态值>」
  const headline = snap.nodes.find((node) => node && node.automationId === 'ws-export-binding-headline');
  const headlineName = headline && typeof headline.name === 'string' ? headline.name : '';
  if (new RegExp(`导出同源判据：(${EXPORT_BINDING_VALUES.join('|')})`).test(headlineName)) return headlineName;
  // 2) 兜底：旧版本/精简快照里标题不可读时，按哪个子块渲染了如实推断（不许猜 READY）
  if (hasNode('ws-export-not-adopted-hint')) {
    return '导出同源判据：NOT_ADOPTED（由「尚未采用，无导出判据」提示推断）';
  }
  if (EXPORT_READY_NODE_IDS.some((id) => hasNode(id))) {
    return '导出同源判据：READY（由摘要行推断）';
  }
  return '导出同源判据状态：读不到（既无「尚未采用」提示，也无摘要行）';
}

/**
 * 条件控件：`requires` 是**前提条件**（只在满足时该控件才出现），
 * `observe` 是**当前事实**（只从当前快照读），`when` 必须与 observe 同源。
 */
const CONDITIONAL_CONTROLS = [
  {
    label: '移除参考图按钮',
    text: '移除已选参考图',
    automationId: 'ws-reference-image-remove',
    requires: '已选择参考图（参考图状态=READY）',
    observe: observeReferenceImage,
    when: (snap) => /READY/.test(observeReferenceImage(snap)),
  },
  {
    label: '候选文件列表',
    text: '变更文件',
    automationId: 'ws-file-list',
    requires: '已经跑过一次、候选视图已就绪（不是 NOT_RUN）',
    observe: observeCandidateView,
    when: (snap) => !/NOT_RUN/.test(observeCandidateView(snap)),
  },
  {
    // T12：只有已采用（判据 READY）时才有摘要行可读；未采用时如实 SKIPPED
    label: '源码树摘要行',
    text: '源码树 treeDigest',
    automationId: 'ws-export-source-digest',
    requires: '已采用且导出判据=READY',
    observe: observeExportBinding,
    when: (snap) => /：READY/.test(observeExportBinding(snap)),
  },
  {
    label: '派生导出树摘要行',
    text: '派生导出树 exportTreeDigest',
    automationId: 'ws-export-tree-digest',
    requires: '已采用且导出判据=READY',
    observe: observeExportBinding,
    when: (snap) => /：READY/.test(observeExportBinding(snap)),
  },
  {
    label: '两个摘要的语义区别说明',
    text: '两棵不同的树',
    automationId: 'ws-export-digest-semantics',
    requires: '已采用且导出判据=READY',
    observe: observeExportBinding,
    when: (snap) => /：READY/.test(observeExportBinding(snap)),
  },
];

/**
 * SKIPPED 原因：把「前提条件」与「当前事实」分成两句，方向不可能读反。
 * 例：`该控件仅在【已选择参考图（参考图状态=READY）】时才出现；当前快照是
 * 【参考图状态：MISSING】→ 本轮确实未出现（SKIPPED，不算失败）`
 */
function buildSkippedReason(control, snap) {
  const requires = (control && control.requires) || '前置条件成立';
  const observed = typeof (control && control.observe) === 'function'
    ? control.observe(snap)
    : '（无观测器）';
  return `该控件仅在【${requires}】时才出现；当前快照是【${observed}】→ 本轮确实未出现（SKIPPED，不算失败）`;
}

/**
 * 防反读自检：只看原因里「当前快照」那一段，不许出现与实测事实矛盾的 READY。
 *
 * 注意：`requires` 里本来就会写 READY（那是**前提条件**），所以不能对整句做判断，
 * 必须先把「当前快照是【…】」这一段抽出来单独比对。
 */
function skippedReasonContradicts(reason, observed) {
  const text = typeof reason === 'string' ? reason : '';
  const match = text.match(/当前快照是【([^】]*)】/);
  const currentFact = match ? match[1] : text;
  const saysReady = /READY/.test(currentFact);
  const observedReady = /READY/.test(typeof observed === 'string' ? observed : '');
  return saysReady && !observedReady;
}

/** 导出同源判据的合法状态值（与 core/UI 常量一致）。 */
const EXPORT_BINDING_VALUES = Object.freeze(['READY', 'NOT_ADOPTED', 'MISSING', 'STALE', 'AGENT_RUNTIME_TOOL_MISSING']);
const EXPORT_BINDING_VALUE_GROUP = EXPORT_BINDING_VALUES.join('|');

/**
 * 必须出现的「如实口径」，T19 起导出三项改为**直接读状态值**：
 * - headline 名称必须形如「导出同源判据：<状态值>」；
 * - explain 名称必须形如「导出同源判定说明（<状态值>）：…」；
 * - host-status 名称必须形如「宿主导出执行器：READY|MISSING」；
 * - 未采用时 headline 必须就是 NOT_ADOPTED（与「尚未采用，无导出判据」提示同源）；
 * - 微信截图没证据就 BLOCKED，不得拿预览图顶替。
 */
const REQUIRED_TRUTHFUL_TEXTS = [
  {
    label: '导出判据标题必须直接读出真实状态值',
    automationId: 'ws-export-binding-headline',
    pattern: new RegExp(`导出同源判据：(${EXPORT_BINDING_VALUE_GROUP})`),
  },
  {
    label: '导出判定说明必须带当前状态值',
    automationId: 'ws-export-binding-explain',
    pattern: new RegExp(`导出同源判定说明（(${EXPORT_BINDING_VALUE_GROUP})）`),
  },
  {
    label: '宿主执行器必须直接读出 MISSING/READY',
    automationId: 'ws-export-host-status',
    pattern: /宿主导出执行器：(READY|MISSING)/,
  },
  {
    label: '未采用时必须读出「尚未采用，无导出判据」',
    text: '尚未采用，无导出判据',
    automationId: 'ws-export-not-adopted-hint',
    // 提示容器的可读名称是「导出禁用原因」，具体文案在它的子节点里 → 全树查文本
    anyNode: true,
  },
  { label: '微信截图状态必须落在 BLOCKED/READY 口径', text: '微信截图状态', automationId: 'ws-verification-status' },
  { label: '项目当前版本必须是 MISSING/READY 口径', text: '项目当前版本', automationId: 'ws-project-version' },
  {
    // T20：参考图必须绑定项目资产。READY 后面必须紧跟资产短引用；没资产只能 MISSING / BLOCKED。
    label: '参考图状态必须绑定项目资产（没 assetId 不许 READY）',
    automationId: 'ws-reference-image-state',
    pattern: /参考图状态：(MISSING（还没有选图）|BLOCKED（未绑定项目资产，见下方原因）|READY（asset …[0-9A-Za-z_-]+)/,
  },
];

/** 明确禁止的伪造口径：面板绝不能出现“已导出”的正向结论。 */
const FORBIDDEN_TEXTS = ['已导出成功', '导出完成', '已导出：', '候选版本导出：BLOCKED'];

function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--window-id') flags.windowId = argv[(index += 1)];
    else if (arg === '--timeout-ms') flags.timeoutMs = Number(argv[(index += 1)]);
    else if (arg === '--json') flags.json = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
  }
  return flags;
}

function usage() {
  return `工作区面板 UIA 控件断言

  node scripts/workspace-ui-verify.cjs [--window-id w-xxx] [--timeout-ms 25000] [--json]

前置：应用已启动（npm run agent:app），窗口标题含「口袋店长」。
退出码：0 通过；1 断言失败；2 环境不可用（未启动/无障碍不可用）。`;
}

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function nodeMatches(node, { text, automationId }) {
  if (automationId && node.automationId === automationId) return true;
  if (!text) return false;
  const name = (node.name || '').toLowerCase();
  const value = (node.value || '').toLowerCase();
  const wanted = text.toLowerCase();
  return name.includes(wanted) || value.includes(wanted);
}

function findControl(snap, control) {
  // 先按 automation_id 精确找（稳定锚点优先），找不到再退回名称/值包含匹配。
  // 这样「导出同源判据」这类文案既出现在按钮上又出现在区块上时，不会误把按钮当成区块。
  if (control.automationId) {
    const byId = snap.nodes.find((node) => node.automationId === control.automationId);
    if (byId) return byId;
  }
  return snap.nodes.find((node) => nodeMatches(node, control)) || null;
}

/** 轮询等待面板出现；超时返回最后一次快照（不抛错，交给断言给出真实结论）。 */
function waitForPanel(windowId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = snapshot({ windowId });
  while (Date.now() < deadline) {
    if (hasText(last, PANEL_TEXT)) return last;
    sleep(500);
    last = snapshot({ windowId });
  }
  return last;
}

/**
 * 让工作区面板出现在无障碍树里：
 * 1) 已在项目页就直接切「项目信息」（面板挂在既有右栏卡片里）；
 * 2) 还在工作台就打开第一个项目，再切「项目信息」。
 * 返回 `{ snap, openedProject, switchedTab, reason }`；面板仍不出现时 reason 说明真实原因。
 */
function ensurePanelVisible(windowId, timeoutMs) {
  let snap = snapshot({ windowId });
  let openedProject = false;
  let switchedTab = false;
  const notes = [];

  if (!hasText(snap, PANEL_TEXT)) {
    const picked = pickUniqueProjectCard(snap);
    if (picked.card) {
      clickByQuery(windowId, picked.card.ref);
      openedProject = true;
      snap = waitForPanel(windowId, Math.min(timeoutMs, 15000));
    } else if (picked.all.length > 0) {
      // 重名项目无法在 UIA 里唯一定位：如实记下来，不猜、不假装打开
      notes.push(`项目卡片重名，跳过打开：${picked.all.join('、')}`);
    }
  }

  if (!hasText(snap, PANEL_TEXT) && hasText(snap, PROJECT_INFO_TAB)) {
    const tab = snap.nodes.find((node) => node.name === PROJECT_INFO_TAB);
    clickByQuery(windowId, tab ? tab.ref : PROJECT_INFO_TAB);
    switchedTab = true;
    snap = waitForPanel(windowId, Math.min(timeoutMs, 10000));
  }

  const visible = hasText(snap, PANEL_TEXT);
  return {
    snap,
    openedProject,
    switchedTab,
    notes,
    visible,
    reason: visible ? '' : '无障碍树里没有「参考图改源码」面板（可能没有打开任何项目）',
  };
}

/**
 * 挑一张**名称唯一**的项目卡片。
 *
 * 工作台允许重名项目（本机就有两个「朝花里」），同名按钮在 UIA 里无法证明唯一，
 * 直接点名会 AMBIGUOUS_TARGET。这里只用「只出现一次」的卡片；都没有就如实说清楚。
 */
function pickUniqueProjectCard(snap) {
  const cards = snap.nodes.filter((node) => node.name && node.name.startsWith('打开项目：'));
  const counts = new Map();
  for (const card of cards) counts.set(card.name, (counts.get(card.name) || 0) + 1);
  const unique = cards.find((card) => counts.get(card.name) === 1);
  return { card: unique || null, all: cards.map((card) => card.name) };
}

function main(argv) {
  const flags = parseArgs(argv);
  if (flags.help) {
    line(usage());
    return 0;
  }
  const timeoutMs = flags.timeoutMs || 25000;
  const report = {
    kind: 'workspace-ui-verify.v1',
    controls: [],
    truthfulTexts: [],
    notes: [],
  };

  line('== 工作区面板 UIA 控件断言（参考图改源码）==');

  // 1) 环境：无障碍权限
  let status;
  try {
    status = getStatus();
  } catch (error) {
    line(`BLOCKED 环境不可用：agent-desktop status 失败：${error.message}`);
    report.result = 'BLOCKED';
    report.reason = error.message;
    if (flags.json) line(JSON.stringify(report, null, 2));
    return 2;
  }
  const accessibility = status.permissions?.accessibility;
  const accessibilityState = accessibility && typeof accessibility === 'object' ? accessibility.state : accessibility;
  if (accessibilityState !== 'granted') {
    line(`BLOCKED 无障碍权限不可用：${accessibilityState || 'unknown'}`);
    report.result = 'BLOCKED';
    report.reason = `accessibility=${accessibilityState || 'unknown'}`;
    if (flags.json) line(JSON.stringify(report, null, 2));
    return 2;
  }
  line(`[1/4] agent-desktop ok | 平台 ${status.platform} | 无障碍 granted`);

  // 2) 窗口
  let win;
  try {
    win = findWindow(flags.windowId);
  } catch (error) {
    line(`BLOCKED 窗口不可用：${error.message}`);
    report.result = 'BLOCKED';
    report.reason = error.message;
    if (flags.json) line(JSON.stringify(report, null, 2));
    return 2;
  }
  line(`[2/4] 窗口 ${win.id} | ${win.title} | accessible=${win.accessible}`);

  // 3) 面板可见性
  const prepared = ensurePanelVisible(win.id, timeoutMs);
  report.notes.push(...prepared.notes);
  if (!prepared.visible) {
    line(`BLOCKED 面板不可见：${prepared.reason}`);
    report.result = 'BLOCKED';
    report.reason = prepared.reason;
    report.snapshotId = prepared.snap.snapshotId;
    report.sampleNames = prepared.snap.nodes.slice(0, 40).map((node) => node.name).filter(Boolean);
    if (flags.json) line(JSON.stringify(report, null, 2));
    return 2;
  }
  line(
    `[3/4] 面板可见 snapshot=${prepared.snap.snapshotId} refs=${prepared.snap.refCount}`
    + `（${prepared.openedProject ? '已打开项目' : '已在项目页'}${prepared.switchedTab ? '，已切「项目信息」' : ''}）`,
  );

  // 断言用**完整**快照：容器（role=group/region）、role=status/note 这些非交互节点也要读得到；
  // 点击仍然用交互快照，两者不混。
  const full = snapshot({ windowId: win.id, interactiveOnly: false });
  report.fullSnapshot = { id: full.snapshotId, refs: full.refCount, nodes: full.nodes.length };

  const missing = [];
  for (const control of REQUIRED_CONTROLS) {
    const node = findControl(full, control);
    report.controls.push({
      label: control.label,
      expectedText: control.text,
      expectedAutomationId: control.automationId || null,
      found: Boolean(node),
      role: node ? node.role : null,
      name: node ? node.name : null,
      automationId: node ? node.automationId : null,
    });
    if (!node) missing.push(`${control.label}（名称含「${control.text}」${control.automationId ? ` 或 id=${control.automationId}` : ''}）`);
  }

  // 条件控件：前提条件不满足时如实标 SKIPPED（不算通过、也不算失败）。
  // 原因文案 = 「仅在【前提】时才出现」+「当前快照是【实测事实】」，两句分开，方向不会读反。
  report.conditional = [];
  report.skippedConsistency = [];
  for (const control of CONDITIONAL_CONTROLS) {
    const active = typeof control.when === 'function' ? control.when(full) : true;
    if (!active) {
      const observed = typeof control.observe === 'function' ? control.observe(full) : '（无观测器）';
      const reason = buildSkippedReason(control, full);
      const contradicts = skippedReasonContradicts(reason, observed);
      report.conditional.push({ label: control.label, status: 'SKIPPED', requires: control.requires, observed, reason });
      report.skippedConsistency.push({ label: control.label, observed, contradicts });
      if (contradicts) {
        missing.push(`条件控件不一致：${control.label} 的 SKIPPED 原因里出现 READY，但当前快照是「${observed}」`);
      }
      continue;
    }
    const node = findControl(full, control);
    report.conditional.push({
      label: control.label,
      status: node ? 'PASS' : 'FAIL',
      role: node ? node.role : null,
      name: node ? node.name : null,
      automationId: node ? node.automationId : null,
    });
    if (!node) missing.push(`条件控件：${control.label}（前提已成立：${control.requires}，但 UIA 树里找不到 → FAIL）`);
  }

  // 上限守卫：条件控件总数不超过 5 条（SKIPPED 自然也不超过 5 条），避免“条件跳过”变成遮羞布
  const skippedCount = report.conditional.filter((entry) => entry.status === 'SKIPPED').length;
  report.conditionalSummary = { total: report.conditional.length, skipped: skippedCount, limit: 5 };
  if (report.conditional.length > 5) {
    missing.push(`条件控件过多（${report.conditional.length} > 5）：不允许用条件跳过绕开必查控件`);
  }

  for (const item of REQUIRED_TRUTHFUL_TEXTS) {
    const node = findControl(full, item);
    const haystack = node ? `${node.name || ''} ${node.value || ''}`.toLowerCase() : '';
    const nodeName = node ? (node.name || '') : '';
    const textOk = !item.text
      || (item.anyNode
        ? full.nodes.some((other) => (other.name || '').includes(item.text) || (other.value || '').includes(item.text))
        : nodeName.includes(item.text));
    const patternOk = !item.pattern || item.pattern.test(nodeName);
    const found = Boolean(node) && textOk && patternOk && (!item.needBlocked || haystack.includes('blocked'));
    report.truthfulTexts.push({
      label: item.label,
      expectedText: item.text || null,
      expectedPattern: item.pattern ? String(item.pattern) : null,
      expectedAutomationId: item.automationId || null,
      found,
      name: nodeName || null,
    });
    if (!found) {
      missing.push(
        `如实口径：${item.label}（需要「${item.text || item.pattern}」${item.automationId ? ` id=${item.automationId}` : ''}${item.needBlocked ? ' 且文案含 BLOCKED' : ''}；实际读到 ${JSON.stringify(nodeName)}）`,
      );
    }
  }

  // 未采用 ↔ NOT_ADOPTED 必须同源一致：不允许「提示说尚未采用、标题却写 READY」这种自相矛盾
  const hintNode = findControl(full, { automationId: 'ws-export-not-adopted-hint' });
  const headlineName = (() => {
    const node = findControl(full, { automationId: 'ws-export-binding-headline' });
    return node ? (node.name || '') : '';
  })();
  const readsNotAdopted = /导出同源判据：NOT_ADOPTED/.test(headlineName);
  report.exportAdoptionConsistency = {
    hintPresent: Boolean(hintNode),
    headline: headlineName,
    readsNotAdopted,
  };
  if (hintNode && !readsNotAdopted) {
    missing.push(`导出口径不一致：面板显示「尚未采用，无导出判据」，但标题读到的却是 ${JSON.stringify(headlineName)}（应为 导出同源判据：NOT_ADOPTED）`);
  }
  if (!hintNode && readsNotAdopted) {
    missing.push('导出口径不一致：标题读到 NOT_ADOPTED，但面板没有「尚未采用，无导出判据」提示（状态与 UI 打架）');
  }

  // 目标页必须**如实**反映平台事实，两种合法形态都要严格校验（不许静默、不许替平台盖章）：
  //   A) 平台给出候选/基线树事实 → menu 可选，其余 7 页禁用且每条都带原因；
  //   B) 平台拿不到任何树（全部 disabled）→ 必须出现「目标页全部被平台禁用」的说明。
  const radios = full.nodes.filter((node) => node.role === 'radiobutton' && /^ws-target-page-/.test(node.automationId || ''));
  const isDisabled = (node) => node.states.includes('disabled') || /本轮不可选/.test(node.name || '');
  const disabledRadios = radios.filter((node) => isDisabled(node));
  const enabledRadios = radios.filter((node) => !isDisabled(node));
  const allDisabled = radios.length > 0 && disabledRadios.length === radios.length;
  report.targetPages = {
    radios: radios.length,
    disabled: disabledRadios.length,
    enabled: enabledRadios.map((node) => node.automationId),
    allDisabled,
    mode: allDisabled ? 'platform-blocked' : 'menu-open',
  };
  if (allDisabled) {
    const note = findControl(full, { automationId: 'ws-target-page-blocked', text: '目标页全部被平台禁用' });
    report.truthfulTexts.push({ label: '平台全禁用时必须如实说明（不替平台盖章）', expectedAutomationId: 'ws-target-page-blocked', found: Boolean(note), name: note ? note.name : null });
    if (!note) missing.push('如实口径：8 页全被平台禁用时，必须出现「目标页全部被平台禁用」说明（id=ws-target-page-blocked）');
  } else {
    // A 形态：只能开放菜单页；其余每页必须有原因说明
    const enabledIds = enabledRadios.map((node) => String(node.automationId || '').replace('ws-target-page-', ''));
    const extra = enabledIds.filter((id) => id !== 'menu');
    if (extra.length > 0) missing.push(`目标页策略：本轮只允许开放 menu，但 UIA 里还看到可选页面 ${extra.join('、')}`);
    if (!enabledIds.includes('menu')) missing.push('目标页策略：平台有树事实时 menu 必须可选（否则 runTurn 发不出去）');
    const reasons = full.nodes.filter((node) => /本轮不可选：/.test(node.name || ''));
    report.targetPages.reasonNodes = reasons.length;
    if (reasons.length < 7) missing.push(`目标页策略：其余 7 页禁用时必须逐页给出原因（当前只有 ${reasons.length} 条带原因的禁用项）`);
  }

  // 禁止伪造：面板里不能出现“已导出”这类正向结论（只允许“不显示已导出”的否定表述）
  report.forbidden = [];
  const allNames = full.nodes.map((node) => `${node.name || ''} ${node.value || ''}`).join(' \u0000 ');
  for (const forbidden of FORBIDDEN_TEXTS) {
    const hit = allNames.includes(forbidden);
    report.forbidden.push({ text: forbidden, present: hit });
    if (hit) missing.push(`禁止出现的伪造口径：「${forbidden}」（面板不得显示已导出/笼统 BLOCKED）`);
  }

  // T20：选区（ws-* 节点）里不得出现 data URL 或绝对路径（平台只认 assetId）
  const wsNodes = full.nodes.filter((node) => /^ws-/.test(node.automationId || '') || /^ws-/.test(node.ref || ''));
  const leaked = wsNodes
    .map((node) => `${node.name || ''} ${node.value || ''}`)
    .filter((text) => /data:image|data:application|[A-Za-z]:\\\\|file:\/\//.test(text));
  report.imageLeaks = { checked: wsNodes.length, leaked: leaked.length };
  if (leaked.length) missing.push(`工作区面板里出现了 data URL / 绝对路径（${leaked.length} 处）：平台只认 assetId，UI 不得暴露本机路径`);

  // T20 一致性：已经选了图（有「移除」按钮）时，状态不许还是 MISSING
  const imageStateNode = findControl(full, { automationId: 'ws-reference-image-state' });
  const imageRemoveNode = findControl(full, { automationId: 'ws-reference-image-remove' });
  const imageStateName = imageStateNode ? (imageStateNode.name || '') : '';
  report.imageState = { name: imageStateName, hasRemoveButton: Boolean(imageRemoveNode) };
  if (imageRemoveNode && /：MISSING/.test(imageStateName)) {
    missing.push(`参考图状态不一致：面板已有「移除已选参考图」按钮，但状态读作 ${JSON.stringify(imageStateName)}`);
  }

  line(`[4/4] 断言 ${REQUIRED_CONTROLS.length} 个必需控件 + ${report.conditional.length} 个条件控件（SKIPPED ${skippedCount}，上限 5） + ${report.truthfulTexts.length} 条如实口径（导出 3 项直接读值 + 参考图资产绑定） + ${FORBIDDEN_TEXTS.length} 条禁止口径`);
  line(`  目标页单选 ${radios.length} 个，其中平台禁用 ${disabledRadios.length} 个`);
  for (const entry of report.controls) {
    line(`  ${entry.found ? '✓' : '✗'} ${entry.label}${entry.found ? ` → ${entry.role} "${entry.name || ''}"${entry.automationId ? ` id=${entry.automationId}` : ''}` : ''}`);
  }
  for (const entry of report.conditional) {
    if (entry.status === 'SKIPPED') {
      // 分两行打印：前提条件 vs 当前快照事实，避免读成“已满足”
      line(`  · ${entry.label}（SKIPPED）`);
      line(`      前提条件：${entry.requires}`);
      line(`      当前快照：${entry.observed}`);
    } else {
      line(`  ${entry.status === 'PASS' ? '✓' : '✗'} ${entry.label}（${entry.status}）`);
    }
  }
  for (const entry of report.truthfulTexts) {
    line(`  ${entry.found ? '✓' : '✗'} ${entry.label}`);
  }

  if (missing.length) {
    report.result = 'FAIL';
    report.missing = missing;
    line('');
    line(`FAIL 控件断言失败：缺 ${missing.length} 项`);
    for (const item of missing) line(`  - ${item}`);
    if (flags.json) line(JSON.stringify(report, null, 2));
    return 1;
  }

  report.result = 'PASS';
  report.snapshotId = prepared.snap.snapshotId;
  line('');
  line('PASS 工作区面板新增控件全部可在 UIA 读到（目标页/参考图+同意/设想/运行/取消/候选/提交/采用/撤销/重做/重开/版本/导出同源判据/微信截图）');
  line(`口径：必需控件 ${REQUIRED_CONTROLS.length} 个 + 条件控件 ${report.conditional.length} 个（≤5，SKIPPED 逐条写「前提条件/当前快照」） + 如实口径 ${report.truthfulTexts.length} 条 + 禁止口径 ${FORBIDDEN_TEXTS.length} 条。`);
  line(`导出状态直接读值：headline=「导出同源判据：${report.exportAdoptionConsistency && report.exportAdoptionConsistency.readsNotAdopted ? 'NOT_ADOPTED' : '见上'}」，host=「宿主导出执行器：MISSING|READY」。`);
  line('说明：导出按 core 的 digest 绑定口径呈现（未采用=无导出判据，已采用=adoptedVersionId+treeDigest+exportTreeDigest）；');
  line('      宿主执行器如实标 MISSING，面板既不显示「已导出」，也不再用笼统 BLOCKED；微信截图无证据即 BLOCKED。');
  if (flags.json) line(JSON.stringify(report, null, 2));
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    const isEnvironment = error instanceof AgentDesktopError
      && new Set(['WINDOW_NOT_FOUND', 'NOT_INSTALLED', 'PERMISSION', 'SPAWN_FAILED']).has(error.code);
    process.stderr.write(`\n[workspace-ui-verify] ${isEnvironment ? 'BLOCKED' : 'FAIL'} ${error.message}\n`);
    process.exitCode = isEnvironment ? 2 : 1;
  }
}

// 纯函数对外暴露，供 node --test 直接单测 SKIPPED 文案与观测器（不触发任何 UIA 调用）
module.exports = {
  REQUIRED_CONTROLS,
  CONDITIONAL_CONTROLS,
  REQUIRED_TRUTHFUL_TEXTS,
  FORBIDDEN_TEXTS,
  readNodeName,
  observeReferenceImage,
  observeCandidateView,
  observeExportBinding,
  buildSkippedReason,
  skippedReasonContradicts,
  findControl,
};
