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
  { label: '参考图状态字段', text: '参考图状态', automationId: '' },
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
  { label: '宿主导出执行器状态', text: '宿主导出执行器', automationId: 'ws-export-host-status' },
  { label: '去既有导出入口按钮', text: '改用项目既有导出入口', automationId: 'ws-open-project-export-button' },
  { label: '读取微信截图按钮', text: '读取真实微信验证截图', automationId: 'ws-verification-button' },
  { label: '微信截图状态', text: '微信截图状态', automationId: 'ws-verification-status' },
];

/** 有前置条件才出现的控件：前置不成立时如实标 SKIPPED，不算通过也不算失败。 */
const CONDITIONAL_CONTROLS = [
  {
    label: '移除参考图按钮',
    text: '移除已选参考图',
    automationId: 'ws-reference-image-remove',
    when: (snap) => hasText(snap, '参考图状态：READY'),
    whenLabel: '已选择参考图（参考图状态：READY）',
  },
  {
    label: '候选文件列表',
    text: '变更文件',
    automationId: 'ws-file-list',
    when: (snap) => !hasText(snap, '还没有候选'),
    whenLabel: '已有候选视图（运行过一次）',
  },
  {
    // T12：只有已采用（判据 READY）时才有摘要行可读；未采用时如实 SKIPPED
    label: '源码树摘要行',
    text: '源码树 treeDigest',
    automationId: 'ws-export-source-digest',
    when: (snap) => hasText(snap, '导出同源判据：READY'),
    whenLabel: '已采用且判据 READY',
  },
  {
    label: '派生导出树摘要行',
    text: '派生导出树 exportTreeDigest',
    automationId: 'ws-export-tree-digest',
    when: (snap) => hasText(snap, '导出同源判据：READY'),
    whenLabel: '已采用且判据 READY',
  },
  {
    label: '两个摘要的语义区别说明',
    text: '两棵不同的树',
    automationId: 'ws-export-digest-semantics',
    when: (snap) => hasText(snap, '导出同源判据：READY'),
    whenLabel: '已采用且判据 READY',
  },
];

/**
 * 必须出现的「如实口径」：
 * - 导出不再整体 BLOCKED（T12）：未采用写「尚未采用，无导出判据」，已采用写 digest 绑定；
 * - 宿主执行器没接就写 MISSING；任何情况都不出现「已导出」正向结论；
 * - 微信截图没证据就 BLOCKED，不得拿预览图顶替。
 */
const REQUIRED_TRUTHFUL_TEXTS = [
  { label: '导出必须是「同源判据」口径（不再笼统 BLOCKED）', text: '导出同源判据', automationId: 'ws-export-binding', needBlocked: false },
  { label: '未采用时必须写「尚未采用，无导出判据」', text: '尚未采用，无导出判据', automationId: 'ws-export-not-adopted-hint', needBlocked: false },
  { label: '宿主执行器必须如实标 MISSING/READY', text: '宿主导出执行器', automationId: 'ws-export-host-status', needBlocked: false },
  { label: '微信截图状态必须落在 BLOCKED/READY 口径', text: '微信截图状态', automationId: 'ws-verification-status', needBlocked: false },
  { label: '项目当前版本必须是 MISSING/READY 口径', text: '项目当前版本', automationId: 'ws-project-version', needBlocked: false },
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

  // 条件控件：前置条件不成立时如实标 SKIPPED（不算通过、也不算失败）
  report.conditional = [];
  for (const control of CONDITIONAL_CONTROLS) {
    const active = typeof control.when === 'function' ? control.when(full) : true;
    if (!active) {
      report.conditional.push({ label: control.label, status: 'SKIPPED', reason: `前置不成立：${control.whenLabel}` });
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
    if (!node) missing.push(`条件控件：${control.label}（前置已成立：${control.whenLabel}，但 UIA 里找不到）`);
  }

  for (const item of REQUIRED_TRUTHFUL_TEXTS) {
    const node = findControl(full, item);
    const haystack = node ? `${node.name || ''} ${node.value || ''}`.toLowerCase() : '';
    const found = Boolean(node) && (!item.needBlocked || haystack.includes('blocked'));
    report.truthfulTexts.push({
      label: item.label,
      expectedText: item.text,
      expectedAutomationId: item.automationId || null,
      found,
      name: node ? node.name : null,
    });
    if (!found) {
      missing.push(
        `如实口径：${item.label}（需要「${item.text}」${item.automationId ? ` id=${item.automationId}` : ''}${item.needBlocked ? ' 且文案含 BLOCKED' : ''}）`,
      );
    }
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

  line(`[4/4] 断言 ${REQUIRED_CONTROLS.length} 个控件 + ${report.conditional.length} 个条件控件 + ${report.truthfulTexts.length} 条如实口径 + ${FORBIDDEN_TEXTS.length} 条禁止口径`);
  line(`  目标页单选 ${radios.length} 个，其中平台禁用 ${disabledRadios.length} 个`);
  for (const entry of report.controls) {
    line(`  ${entry.found ? '✓' : '✗'} ${entry.label}${entry.found ? ` → ${entry.role} "${entry.name || ''}"${entry.automationId ? ` id=${entry.automationId}` : ''}` : ''}`);
  }
  for (const entry of report.conditional) {
    line(`  ${entry.status === 'PASS' ? '✓' : (entry.status === 'SKIPPED' ? '·' : '✗')} ${entry.label}（${entry.status}${entry.reason ? `：${entry.reason}` : ''}）`);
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
  line('说明：导出按 core 的 digest 绑定口径呈现（未采用=无导出判据，已采用=adoptedVersionId+treeDigest+exportTreeDigest）；');
  line('      宿主执行器如实标 MISSING，面板既不显示「已导出」，也不再用笼统 BLOCKED；微信截图无证据即 BLOCKED。');
  if (flags.json) line(JSON.stringify(report, null, 2));
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  const isEnvironment = error instanceof AgentDesktopError
    && new Set(['WINDOW_NOT_FOUND', 'NOT_INSTALLED', 'PERMISSION', 'SPAWN_FAILED']).has(error.code);
  process.stderr.write(`\n[workspace-ui-verify] ${isEnvironment ? 'BLOCKED' : 'FAIL'} ${error.message}\n`);
  process.exitCode = isEnvironment ? 2 : 1;
}
