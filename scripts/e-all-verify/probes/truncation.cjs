'use strict';

/**
 * T 组：截断可见性。
 *
 * 要求（R01-T4/F4 + R01-T3/F1）：
 *  - `filesTruncated` 恒存在（未截断时必须显式 false/0，UI 不必判 undefined）；
 *  - 变更数超过 64 时**页面改动不能被一批组件/未变更文件挤掉**；
 *  - 截断必须显式可见，不得静默丢文件。
 *
 * T03 额外覆盖模型可见的 `get_diff`：它是 repair/plan 回合唯一"相对基线的差异"来源，
 * 若 64 项预算被 unchanged 占满，变更页面在结果里根本不存在——那等于"页面 diff 被截断吞掉"。
 */

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual } = require('../lib/harness.cjs');

const GROUP = 'core-negative';
const coordinatorMod = fixture.loadCoordinator();
const MAX_FILES = 64;

function stack(prefix) {
  const ws = fixture.createWorkspace({ prefix });
  const direct = fixture.createDirectHarness({ modeFor: () => 'ok' });
  const coordinator = coordinatorMod.createRunCoordinator({
    userDataDir: ws.userDataDir,
    directRuntime: direct.runtime,
  });
  const { run, ctx } = fixture.startRunWith(coordinator, ws.projectId);
  return { ws, direct, coordinator, run, ctx };
}

/** 5 个页面文件 + N 个组件文件：页面路径在字母序里排在 components/* 之后，正是 F1 的现场。 */
function pageAndComponentChanges(componentCount) {
  const files = [];
  for (let index = 0; index < 5; index += 1) {
    files.push({
      path: index === 0 ? 'pages/menu/index.wxml' : 'pages/menu/index' + index + '.wxml',
      content: '<view class="probe">menu ' + index + '</view>\n',
    });
  }
  for (let index = 0; index < componentCount; index += 1) {
    files.push({
      path: 'components/probe-' + String(index).padStart(2, '0') + '/index.js',
      content: 'module.exports = ' + index + ';\n',
    });
  }
  return files;
}

const CASES = [
  {
    id: 'T01',
    group: GROUP,
    title: 'filesTruncated / filesTruncatedCount 恒存在（零改动=false/0，小改动=false/0，不出现 undefined）',
    expected: '视图恒有 filesTruncated:boolean 与 filesTruncatedCount:int；未截断时为 false/0',
    run: async ({ log, onCleanup }) => {
      const { ws, coordinator, ctx } = stack('t01');
      onCleanup(ws.dispose);

      const emptyView = coordinator.getCandidateView(ctx);
      log.step('零改动视图', {
        ok: emptyView.ok,
        files: emptyView.files.length,
        truncated: emptyView.filesTruncated,
        truncatedCount: emptyView.filesTruncatedCount,
      });
      assertEqual(emptyView.ok, true, '零改动时视图必须可读');
      assertEqual(typeof emptyView.filesTruncated, 'boolean', 'filesTruncated 必须是布尔（恒存在）');
      assertEqual(emptyView.filesTruncated, false, '零改动不得声称截断');
      assertEqual(typeof emptyView.filesTruncatedCount, 'number', 'filesTruncatedCount 必须是数字（恒存在）');
      assertEqual(emptyView.filesTruncatedCount, 0, '零改动截断计数必须为 0');

      await fixture.writeFilesBatched(coordinator, ctx, [
        { path: 'pages/menu/index.wxml', content: '<view>one</view>\n' },
      ]);
      const smallView = coordinator.getCandidateView(ctx);
      log.step('小改动视图', {
        files: smallView.files.length,
        truncated: smallView.filesTruncated,
        truncatedCount: smallView.filesTruncatedCount,
      });
      assertEqual(smallView.filesTruncated, false, '1 个改动不得截断');
      assertEqual(smallView.filesTruncatedCount, 0, '未截断时计数为 0');
      assertEqual(smallView.files.length, 1, '应只有 1 个变更条目（未变更文件不得进入 files）');

      for (const field of ['filesTruncated', 'filesTruncatedCount']) {
        assertEqual(Object.prototype.hasOwnProperty.call(emptyView, field), true, '视图必须始终带字段 ' + field);
        assertEqual(Object.prototype.hasOwnProperty.call(smallView, field), true, '视图必须始终带字段 ' + field);
      }
      return {
        detail: '两个字段恒存在且未截断时为 false/0；未变更文件不进入 files[]',
        observed: {
          empty: { truncated: emptyView.filesTruncated, count: emptyView.filesTruncatedCount },
          small: { truncated: smallView.filesTruncated, count: smallView.filesTruncatedCount },
        },
      };
    },
  },
  {
    id: 'T02',
    group: GROUP,
    title: '变更数 >64 时 pages/** 必须全部保留（不被 components/** 与字母序挤掉），且显式回传 filesTruncatedCount',
    expected: '70 个变更 → files 恰好 64 项、filesTruncated=true、filesTruncatedCount=6，且 5 个 pages/** 全部在 files 中',
    run: async ({ log, onCleanup }) => {
      const { ws, coordinator, ctx } = stack('t02');
      onCleanup(ws.dispose);
      const writes = await fixture.writeFilesBatched(coordinator, ctx, pageAndComponentChanges(65));
      assertEqual(writes.every((item) => item.result.ok === true), true,
        '分批写入必须全部成功：' + JSON.stringify(writes.map((item) => item.result.code)));

      const view = coordinator.getCandidateView(ctx);
      assertEqual(view.ok, true, '视图必须可读：' + JSON.stringify(view).slice(0, 300));
      const pagePaths = view.files.filter((item) => item.path.startsWith('pages/')).map((item) => item.path).sort();
      log.step('视图规模', {
        files: view.files.length,
        truncated: view.filesTruncated,
        truncatedCount: view.filesTruncatedCount,
        pages: pagePaths,
      });
      assertEqual(view.files.length, MAX_FILES, 'files 必须被截到上限 ' + MAX_FILES);
      assertEqual(view.filesTruncated, true, '超限必须显式 filesTruncated=true');
      assertEqual(view.filesTruncatedCount, 70 - MAX_FILES, '必须如实回传被截掉的 6 项');
      assertEqual(pagePaths.length, 5, '5 个页面改动必须全部保留（F1 回归）：' + JSON.stringify(pagePaths));
      assertEqual(view.files.filter((item) => item.status === 'unchanged').length, 0,
        'files[] 不得包含未变更条目');

      const diff = await coordinator.invokeTool({ ...ctx, tool: 'get_diff', args: {} });
      assertEqual(diff.ok, true, 'get_diff 必须成功');
      log.step('get_diff 规模', {
        files: diff.data.files.length,
        truncated: diff.meta ? diff.meta.truncated : null,
        counts: diff.data.counts,
      });
      assertEqual(diff.meta && diff.meta.truncated, true, '>64 条差异必须显式 truncated=true（不静默丢）');
      // 同一口径（不只是"两处恰好一致"）：两出口的变更序列必须逐项相同（顺序 + 状态），
      // 且都不含 unchanged、counts 都是全树事实。
      const viewSeq = view.files.map((item) => item.path + ':' + item.status);
      const diffSeq = diff.data.files.map((item) => item.path + ':' + item.status);
      log.step('两出口序列比较', { view: viewSeq.length, diff: diffSeq.length, same: JSON.stringify(viewSeq) === JSON.stringify(diffSeq) });
      assertEqual(JSON.stringify(diffSeq), JSON.stringify(viewSeq),
        'get_diff().files 与 getCandidateView().files 必须逐项同序同状态（同一份口径）');
      assertEqual(diff.data.files.filter((item) => item.status === 'unchanged').length, 0,
        'get_diff 的 files[] 不得包含 unchanged（unchanged 绝不占预算）');
      assertEqual(diff.data.changedFileCount, 70, 'changedFileCount 必须是变更总数 70');
      assertEqual(diff.data.filesTruncatedCount, 6, 'get_diff 也要如实回报被截掉的 6 项');
      assertEqual(diff.data.counts.unchanged > 64, true,
        'counts 是全树事实：未变更数应 > 64，实际 ' + (diff.data.counts && diff.data.counts.unchanged));
      assertEqual(diff.data.files.length + diff.data.filesTruncatedCount, diff.data.changedFileCount,
        'files + 截掉数必须等于变更总数（不静默丢）');
      return {
        detail: 'files=64、filesTruncated=true、filesTruncatedCount=6，5 个 pages/** 全部可见；get_diff 与视图序列逐项相同、unchanged 零占用、counts 全树事实',
        observed: {
          files: view.files.length,
          truncatedCount: view.filesTruncatedCount,
          pages: pagePaths,
          diffTruncated: diff.meta ? diff.meta.truncated : null,
          sameSequence: JSON.stringify(diffSeq) === JSON.stringify(viewSeq),
          unchangedInTree: diff.data.counts ? diff.data.counts.unchanged : null,
        },
      };
    },
  },
  {
    id: 'T03',
    group: GROUP,
    title: 'get_diff 的 64 项预算不得被 unchanged 占满：截断时变更条目必须仍然可见（模型可见的"页面 diff"）',
    expected: '把 pages/menu/index.wxml 改成新内容后，get_diff 结果里必须出现该变更条目（status=modified）；不得只返回 64 个 unchanged 条目',
    run: async ({ log, onCleanup }) => {
      const { ws, coordinator, ctx } = stack('t03');
      onCleanup(ws.dispose);
      await fixture.writeFilesBatched(coordinator, ctx, [
        { path: 'pages/menu/index.wxml', content: '<view class="probe">changed page</view>\n' },
      ]);

      const diff = await coordinator.invokeTool({ ...ctx, tool: 'get_diff', args: {} });
      assertEqual(diff.ok, true, 'get_diff 必须成功：' + JSON.stringify(diff).slice(0, 300));
      const counts = diff.data.counts;
      const changedTotal = counts.added + counts.modified + counts.deleted;
      const changedVisible = diff.data.files.filter((item) => item.status !== 'unchanged');
      log.step('get_diff', {
        returned: diff.data.files.length,
        truncated: diff.meta ? diff.meta.truncated : null,
        counts,
        changedVisible: changedVisible.map((item) => item.path + ':' + item.status),
      });
      assertEqual(changedTotal, 1, '探针只改了一个文件，counts.modified 必须为 1');
      const pageVisible = diff.data.files.some(
        (item) => item.path === 'pages/menu/index.wxml' && item.status === 'modified',
      );
      assert(pageVisible,
        'get_diff 的 64 项预算被未变更条目占满：只改 pages/menu/index.wxml，结果里却看不到它'
        + '（返回 ' + diff.data.files.length + ' 项、truncated=' + (diff.meta ? diff.meta.truncated : null)
        + '、可见变更 ' + changedVisible.length + ' 项、counts=' + JSON.stringify(counts) + '）');
      return {
        detail: '截断时变更条目仍可见（get_diff 只返回 changed）',
        observed: { changedVisible: changedVisible.map((item) => item.path) },
      };
    },
  },
  {
    id: 'T04',
    group: GROUP,
    title: 'checks[] 恒为四项冻结检查且状态/陈旧标记合法（UI 不必判 undefined）',
    expected: 'checks 长度 4、顺序固定，每项 checkId/status/stale/at 齐备，status ∈ {PASS,FAIL,BLOCKED,NOT_RUN}',
    run: async ({ log, onCleanup }) => {
      const { ws, coordinator, ctx } = stack('t04');
      onCleanup(ws.dispose);
      const view = coordinator.getCandidateView(ctx);
      assertEqual(view.ok, true, '视图必须可读');
      log.step('checks', view.checks);
      assertEqual(view.checks.length, 4, 'checks 必须恒为四项冻结检查');
      assertEqual(JSON.stringify(view.checks.map((item) => item.checkId)),
        JSON.stringify(['source.check', 'composer.dry-run', 'mini.check', 'output.consistency']),
        'checks 顺序必须与冻结展示顺序一致');
      for (const item of view.checks) {
        fixture.assertKeys(item, ['checkId', 'status', 'stale', 'at'], 'checks[] 项字段');
        assertEqual(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN'].includes(item.status), true,
          '非法检查状态：' + item.status);
        assertEqual(typeof item.stale, 'boolean', 'stale 必须是布尔');
        assertEqual(item.status === 'NOT_RUN', true, '无证据时必须如实 NOT_RUN（不得冒充 PASS）');
      }
      assertEqual(view.partial, true, '没有运行时证据时 partial 必须为 true（不能声称完整验证）');
      return {
        detail: '四项 checks 齐备、全部 NOT_RUN、partial=true（无证据不冒充通过）',
        observed: { checks: view.checks, partial: view.partial },
      };
    },
  },
  {
    id: 'T05',
    group: GROUP,
    title: '字节预算先于文件数预算撞线时，两出口（get_diff 与 getCandidateView）的变更集仍必须一致（同一口径的真实检验）',
    expected: '40 个大文件（合计 > diffMaxBytes）+ 3 个页面：两出口 files 序列逐项相同、截断数相同；不得一个按字节截、一个按文件数截',
    run: async ({ log, onCleanup }) => {
      const { ws, coordinator, ctx } = stack('t05');
      onCleanup(ws.dispose);
      // 每个 ~24 KiB、共 40 个 → 合计 ~960 KiB，必然先撞上 diffMaxBytes(512 KiB)，文件数预算(64)还没到。
      const body = 'x'.repeat(24 * 1024);
      const files = [];
      for (let index = 0; index < 40; index += 1) {
        files.push({
          path: 'components/big-' + String(index).padStart(2, '0') + '/index.js',
          content: 'module.exports = "' + body + '";\n',
        });
      }
      for (let index = 0; index < 3; index += 1) {
        files.push({ path: 'pages/menu/big' + index + '.wxml', content: '<view>' + index + '</view>\n' });
      }
      const writes = await fixture.writeFilesBatched(coordinator, ctx, files);
      assertEqual(writes.every((item) => item.result.ok === true), true,
        '分批写入必须全部成功：' + JSON.stringify(writes.map((item) => item.result.code)));

      const view = coordinator.getCandidateView(ctx);
      const diff = await coordinator.invokeTool({ ...ctx, tool: 'get_diff', args: {} });
      assertEqual(diff.ok, true, 'get_diff 必须成功');
      const viewSeq = view.files.map((item) => item.path + ':' + item.status);
      const diffSeq = diff.data.files.map((item) => item.path + ':' + item.status);
      log.step('字节预算下的两出口', {
        viewCount: viewSeq.length,
        diffCount: diffSeq.length,
        viewTruncated: view.filesTruncatedCount,
        diffTruncated: diff.data.filesTruncatedCount,
        same: JSON.stringify(viewSeq) === JSON.stringify(diffSeq),
      });
      const divergeAt = viewSeq.findIndex((item, index) => item !== diffSeq[index]);
      assert(JSON.stringify(diffSeq) === JSON.stringify(viewSeq),
        '字节预算生效时两出口 files 必须一致：view=' + viewSeq.length + ' 项 / diff=' + diffSeq.length
        + ' 项，首个分歧在第 ' + (divergeAt + 1) + ' 项（'
        + String(viewSeq[divergeAt] || '-') + ' vs ' + String(diffSeq[divergeAt] || '-')
        + '）→ 一个按文件数截、一个按字节截，UI 与模型看到的变更集不同');
      assert(diff.data.filesTruncatedCount === view.filesTruncatedCount,
        '两出口回报的截断数必须一致：view=' + view.filesTruncatedCount + ' / diff=' + diff.data.filesTruncatedCount);
      return {
        detail: '字节预算先撞线时两出口仍逐项一致（view ' + viewSeq.length + ' / diff ' + diffSeq.length + '）',
        observed: { viewCount: viewSeq.length, diffCount: diffSeq.length },
      };
    },
  },
];

module.exports = { GROUP, CASES };
