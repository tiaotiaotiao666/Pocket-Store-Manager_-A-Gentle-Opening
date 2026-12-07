#!/usr/bin/env node
'use strict';

/**
 * 口袋店长·轻启：agent-desktop 无障碍冒烟走查。
 *
 * 真实执行一次「快照 → 点击 → 重新快照验证 → 返回」闭环：
 *   项目工作台 → 设置与自检 → 返回项目工作台
 *
 * 先启动应用（推荐 npm run agent:app），再执行：
 *   node scripts/agent-smoke.cjs
 *   node scripts/agent-smoke.cjs --window-id w-1576746
 *
 * 退出码：0 通过；1 断言失败；2 环境问题（未启动应用、窗口不可访问）。
 */

const {
  AgentDesktopError,
  findWindow,
  getStatus,
  snapshot,
  clickByQuery,
  waitForText,
  hasText,
} = require('./agent-debug.cjs');

const WORKBENCH_TEXTS = ['我的项目', '新建项目：创建空白门店项目', '搜索项目'];
const SETTINGS_TEXTS = ['模型与 API', '返回项目', '重新自检', '保存设置'];
// 2026-11-20：参考图重构搬到「页面骨架」阶段；控件必须有唯一可读名称（UIA name）。
const FRONTEND_PANEL_TEXTS = [
  '参考图重构工作区',
  '上传截图',
  // 2026-12-07：DSL 控件默认下线（FRONTEND_DSL_ENABLED=false），主流程只剩
  // 「上传参考图 → 用 AI 重构前端（实验）→ 过程卡 → 采用」。这里断言新主按钮，
  // 不要改回「识别并生成候选方案」——那个按钮现在根本不渲染。
  '用 AI 重构前端（实验）',
  '补充要求',
  '目标页（首页或菜单页）',
  '返回模板库匹配',
];
const TIMING = [];

function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--window-id') flags.windowId = argv[(index += 1)];
    else if (arg === '--timeout-ms') flags.timeoutMs = Number(argv[(index += 1)]);
    else if (arg === '--help' || arg === '-h') flags.help = true;
  }
  return flags;
}

function usage() {
  return `口袋店长·轻启 · 无障碍调试冒烟走查

  node scripts/agent-smoke.cjs [--window-id w-xxx] [--timeout-ms 15000]

前置：应用已启动（npm run agent:app），窗口标题包含「口袋店长」，且 agent-desktop 已安装。`;
}

function record(label) {
  TIMING.push({ label, at: Date.now() });
}

function elapsedSinceLast() {
  if (TIMING.length < 2) return 0;
  return TIMING[TIMING.length - 1].at - TIMING[TIMING.length - 2].at;
}

function line(label, detail = '') {
  process.stdout.write(`${label}${detail ? ` ${detail}` : ''}\n`);
}

function assertSnap(snap, texts, label) {
  const missing = texts.filter((text) => !hasText(snap, text));
  if (missing.length) {
    throw new AgentDesktopError(
      `${label} 缺少文本：${missing.map((text) => `「${text}」`).join('、')}`,
      { code: 'ASSERTION_FAILED' },
    );
  }
  line(`  ✓ ${label}：${texts.join('、')}`);
}

function sleep(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // 同步等待：agent-smoke 是脚本，不需要事件循环让位。
  }
}

function waitForWorkbench(windowId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = snapshot({ windowId });
  let navigated = false;
  while (Date.now() < deadline) {
    if (hasText(last, '搜索项目')) return last;
    if (!navigated && hasText(last, '我的项目：打开工作台')) {
      clickByQuery(windowId, '我的项目：打开工作台');
      navigated = true;
    }
    sleep(400);
    last = snapshot({ windowId });
  }
  return last;
}

/** 轮询到面板出现；超时返回 null（不抛错，方便如实标 NOT_VISIBLE）。 */
function waitForFrontendPanel(windowId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = snapshot({ windowId });
  while (Date.now() < deadline) {
    if (FRONTEND_PANEL_TEXTS.every((text) => hasText(last, text))) return last;
    sleep(400);
    last = snapshot({ windowId });
  }
  return FRONTEND_PANEL_TEXTS.every((text) => hasText(last, text)) ? last : null;
}

function isReferenceStageReady(snap) {
  return FRONTEND_PANEL_TEXTS.every((text) => hasText(snap, text));
}

function findNodeName(snap, predicate) {
  return snap.nodes.find((node) => node.name && predicate(node.name)) || null;
}

/**
 * 进入「页面骨架 → 参考图重构」。
 * 先看当前页有没有入口；没有就点侧边栏「页面骨架」步骤（仅当可访问），再点入口。
 */
function openReferenceReconstruct(win, timeoutMs) {
  let snap = snapshot({ windowId: win.id });
  if (isReferenceStageReady(snap)) return { snap, reason: '' };
  const clickEntry = () => {
    const entry = findNodeName(snap, (name) => name === '按参考图重构');
    if (!entry) return false;
    clickByQuery(win.id, entry.ref);
    return true;
  };
  if (!clickEntry()) {
    const stage = findNodeName(snap, (name) => name.startsWith('第 ')
      && name.includes('页面骨架')
      && name.includes('：'));
    if (!stage) return { snap, reason: '当前项目还没有可访问的「页面骨架」步骤（前置步骤未完成）' };
    clickByQuery(win.id, stage.ref);
    sleep(900);
    snap = snapshot({ windowId: win.id });
    if (isReferenceStageReady(snap)) return { snap, reason: '' };
    if (!clickEntry()) {
      return { snap, reason: '「页面骨架」里没有「按参考图重构」入口（可能还在生成中或该步骤不可访问）' };
    }
  }
  snap = waitForFrontendPanel(win.id, Math.min(timeoutMs, 8000)) || snapshot({ windowId: win.id });
  return { snap, reason: isReferenceStageReady(snap) ? '' : '已点击入口但参考图重构工作区没有出现' };
}

/**
 * 挑一张**名称唯一**的项目卡片。
 *
 * 工作台允许重名项目（本机就有两个「朝花里」）；同名按钮在 UIA 里无法证明唯一，
 * 直接点名会 AMBIGUOUS_TARGET。这里只用「只出现一次」的卡片，都没有就如实跳过。
 */
function pickUniqueProjectCard(snap) {
  const cards = snap.nodes.filter((node) => node.name && node.name.startsWith('打开项目：'));
  const counts = new Map();
  for (const card of cards) counts.set(card.name, (counts.get(card.name) || 0) + 1);
  return { card: cards.find((card) => counts.get(card.name) === 1) || null, all: cards.map((card) => card.name) };
}

/**
 * UIA 断言：参考图重构工作区的控件必须能被无障碍树读到。
 *
 * 该工作区挂在「页面骨架」阶段。工作台里如果有项目卡片，就打开第一个项目，
 * 再按可访问的「页面骨架」步骤进入；前置步骤未完成时如实标 NOT_VISIBLE，不伪造通过。
 * 看完（或不在该阶段）用「我的项目：打开工作台」退回，保证走查可重复。
 */
function assertFrontendPanel(win, waitTimeoutMs) {
  let snap = snapshot({ windowId: win.id });
  let openedProject = false;
  if (!isReferenceStageReady(snap)) {
    const picked = pickUniqueProjectCard(snap);
    const card = picked.card;
    if (!card) {
      return {
        visible: false,
        reason: picked.all.length
          ? `项目卡片重名，无法在 UIA 里唯一定位：${picked.all.join('、')}`
          : '工作台里没有可打开的项目',
      };
    }
    // 项目卡片在无障碍树里可能出现同名包装 + 内层按钮两层：直接点快照里那一层的 ref，
    // 不要用名称再查一次（同名会 AMBIGUOUS_TARGET）。
    clickByQuery(win.id, card.ref);
    openedProject = true;
    sleep(900);
    snap = snapshot({ windowId: win.id });
  }

  let visible = false;
  let reason = '';
  if (isReferenceStageReady(snap)) {
    assertSnap(snap, FRONTEND_PANEL_TEXTS, '参考图重构工作区控件');
    visible = true;
  } else {
    const entered = openReferenceReconstruct(win, waitTimeoutMs);
    snap = entered.snap;
    if (isReferenceStageReady(snap)) {
      assertSnap(snap, FRONTEND_PANEL_TEXTS, '参考图重构工作区控件');
      visible = true;
    } else {
      reason = entered.reason || '打开的项目不在「页面骨架 → 参考图重构」阶段';
    }
  }

  // 回到工作台：侧边栏按钮的可读名称固定，不依赖项目标题。
  if (openedProject) {
    try {
      if (hasText(snap, '参考图重构工作区')) clickByQuery(win.id, '返回模板库匹配');
      clickByQuery(win.id, '我的项目：打开工作台');
      waitForWorkbench(win.id, waitTimeoutMs);
    } catch (error) {
      // 返回失败不掩盖主断言：上面已经给出真实结论。
      line(`  ! 从项目页返回工作台失败：${error.message}`);
    }
  }
  return { visible, reason };
}

/**
 * E1-D（T4）UIA 断言：工作区面板（参考图改源码）必须能被无障碍树读到。
 *
 * 面板挂在既有右栏「项目信息」卡片里：先打开一个项目，再切「项目信息」。
 * 面板本身不可见（没有项目/不在项目页）就如实标 NOT_VISIBLE，不伪造通过；
 * 详细逐控件断言由 `npm run workspace:ui:verify`（scripts/workspace-ui-verify.cjs）负责。
 */
const WORKSPACE_PANEL_TEXTS = [
  '参考图改源码',
  '目标页面（一次只改一个页面）',
  '设想内容',
  '运行一次',
  '候选视图',
  '项目当前版本',
  '读取真实微信验证截图',
];

function assertWorkspacePanel(win, waitTimeoutMs) {
  let snap = snapshot({ windowId: win.id });
  let openedProject = false;
  let switchedTab = false;

  if (!hasText(snap, '参考图改源码')) {
    const card = pickUniqueProjectCard(snap).card;
    if (card) {
      clickByQuery(win.id, card.ref);
      openedProject = true;
      const deadline = Date.now() + Math.min(waitTimeoutMs, 12000);
      while (Date.now() < deadline && !hasText(snap, '参考图改源码')) {
        sleep(400);
        snap = snapshot({ windowId: win.id });
      }
    }
  }
  if (!hasText(snap, '参考图改源码') && hasText(snap, '项目信息')) {
    const tab = snap.nodes.find((node) => node.name === '项目信息');
    clickByQuery(win.id, tab ? tab.ref : '项目信息');
    switchedTab = true;
    const deadline = Date.now() + Math.min(waitTimeoutMs, 10000);
    while (Date.now() < deadline && !hasText(snap, '参考图改源码')) {
      sleep(400);
      snap = snapshot({ windowId: win.id });
    }
  }

  let visible = false;
  let reason = '';
  if (hasText(snap, '参考图改源码')) {
    assertSnap(snap, WORKSPACE_PANEL_TEXTS, '工作区面板关键控件');
    visible = true;
  } else {
    reason = '无障碍树里没有「参考图改源码」面板（没有打开项目或不在项目页）';
  }

  if (openedProject) {
    try {
      clickByQuery(win.id, '我的项目：打开工作台');
      waitForWorkbench(win.id, waitTimeoutMs);
    } catch (error) {
      line(`  ! 从项目页返回工作台失败：${error.message}`);
    }
  }
  return { visible, reason, switchedTab };
}

function main(argv) {
  const flags = parseArgs(argv);
  if (flags.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const waitTimeoutMs = flags.timeoutMs || 15000;

  line('== 口袋店长·轻启 · 无障碍调试冒烟 ==');

  record('status');
  const status = getStatus();
  const accessibility = status.permissions?.accessibility;
  const accessibilityState = accessibility && typeof accessibility === 'object' ? accessibility.state : accessibility;
  if (accessibilityState !== 'granted') {
    throw new AgentDesktopError(`无障碍权限不可用：${accessibilityState || 'unknown'}`, { code: 'PERMISSION' });
  }
  line(`[1/8] agent-desktop ${status.version || ''} | 平台 ${status.platform} | 无障碍权限 granted`);

  record('window');
  const win = findWindow(flags.windowId);
  line(`[2/8] 窗口 ${win.id} | ${win.app_name} | ${win.title} | accessible=${win.accessible}`);

  record('snapshot');
  let snap = snapshot({ windowId: win.id, timeoutMs: flags.timeoutMs || undefined });
  line(`[3/8] 初始快照 ${snap.snapshotId} | refs=${snap.refCount} | ${elapsedSinceLast()}ms`);

  if (hasText(snap, '模型与 API')) {
    line('  检测到当前停在设置页，先点击「返回项目」。');
    clickByQuery(win.id, '返回项目');
  }
  snap = waitForWorkbench(win.id, waitTimeoutMs);

  assertSnap(snap, WORKBENCH_TEXTS, '项目工作台');
  const card = snap.nodes.find((node) => node.name.startsWith('打开项目：'));
  if (card) line(`  · 项目卡片：${card.name}`);

  record('open-settings');
  const { target } = clickByQuery(win.id, '设置与自检');
  line(`[4/8] 点击「设置与自检」→ ${target.ref}（语义 Click 已投递）`);

  record('settings-verify');
  const settings = waitForText(win.id, '模型与 API', { timeoutMs: waitTimeoutMs });
  line(`[5/8] 复查设置页 ${settings.snapshotId} | refs=${settings.refCount} | ${elapsedSinceLast()}ms`);
  assertSnap(settings, SETTINGS_TEXTS, '设置页');

  record('back');
  clickByQuery(win.id, '返回项目');
  const back = waitForWorkbench(win.id, waitTimeoutMs);
  assertSnap(back, WORKBENCH_TEXTS, '返回后的项目工作台');

  record('frontend-panel');
  line(`[6/8] 最终快照 ${back.snapshotId} | refs=${back.refCount} | ${elapsedSinceLast()}ms`);
  const frontend = assertFrontendPanel(win, waitTimeoutMs);
  if (frontend.visible) {
    line('[7/8] 参考图重构工作区控件已通过 UIA 断言（上传/识别/补充要求/目标页面/返回）');
  } else {
    line(`[7/8] 参考图重构工作区 NOT_VISIBLE：${frontend.reason}（未伪造断言）`);
  }

  record('workspace-panel');
  const workspace = assertWorkspacePanel(win, waitTimeoutMs);
  if (workspace.visible) {
    line('[8/8] 工作区面板（参考图改源码）关键控件已通过 UIA 断言');
  } else {
    line(`[8/8] 工作区面板 NOT_VISIBLE：${workspace.reason}（未伪造断言）`);
  }

  line('');
  if (!frontend.visible) {
    line('FAIL 参考图重构工作区未达到可见性与控件断言；基础闭环通过不能覆盖该项。');
    return 1;
  }
  line('PASS 无障碍调试闭环通过：snapshot → click → snapshot 验证 → 返回');
  line('提示：设置页曾显示「返回项目」按钮，说明该页由真实的 React 状态切换产生，不是静态占位。');
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`\n[agent-smoke] FAIL ${error.message}\n`);
  const environmentCodes = new Set(['WINDOW_NOT_FOUND', 'NOT_INSTALLED', 'PERMISSION', 'SPAWN_FAILED']);
  process.exitCode = environmentCodes.has(error.code) ? 2 : 1;
  if (error.code === 'WINDOW_NOT_FOUND') {
    process.stderr.write('请先在另一个终端执行 npm run agent:app，等待窗口出现后重试。\n');
  }
}
