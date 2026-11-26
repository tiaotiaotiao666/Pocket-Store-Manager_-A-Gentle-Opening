#!/usr/bin/env node
'use strict';

/**
 * t14 独立交叉复核（不属于日常套件，随 t14 复审一次性使用）。
 *
 * 只验两件事，且刻意用与 T05 **不同**的参数，避免「照抄同一条用例」：
 *  1) 两出口（getCandidateView / get_diff）在**字节预算先撞线**与**文件数预算先撞线**两种情形下，
 *     变更集序列与截断数是否逐项一致；
 *  2) captain 给定的等价式是否成立：`view.files.length + view.filesTruncatedCount === diff.changedFileCount`，
 *     且 `diff.counts`（added+modified+deleted）是全树事实、不因截断失真、等于 changedFileCount。
 *
 * 用法：node scripts/e-all-verify/t14-crosscheck.cjs
 * 退出码：0 = 全部成立；1 = 有不成立项。
 */

const fixture = require('./lib/fixture.cjs');

const coordinatorMod = fixture.loadCoordinator();
const results = [];

function check(id, ok, detail) {
  results.push({ id, ok: ok === true, detail });
  console.log((ok === true ? '[ok]   ' : '[FAIL] ') + id + ' — ' + detail);
}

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

async function compare(label, files) {
  const env = stack(label.replace(/[^a-z0-9]+/gi, '').toLowerCase().slice(0, 12) || 't14');
  try {
    const writes = await fixture.writeFilesBatched(env.coordinator, env.ctx, files);
    check(label + ' 写入成功', writes.every((item) => item.result.ok === true),
      writes.length + ' 批，codes=' + JSON.stringify(writes.map((item) => item.result.code)));
    const view = env.coordinator.getCandidateView(env.ctx);
    const diff = await env.coordinator.invokeTool({ ...env.ctx, tool: 'get_diff', args: {} });
    check(label + ' get_diff 成功', diff.ok === true, 'code=' + String(diff.code || 'null'));
    const viewSeq = view.files.map((item) => item.path + ':' + item.status);
    const diffSeq = diff.data.files.map((item) => item.path + ':' + item.status);
    check(label + ' 两出口序列逐项相同', JSON.stringify(viewSeq) === JSON.stringify(diffSeq),
      'view=' + viewSeq.length + ' / diff=' + diffSeq.length
      + '，首项=' + String(viewSeq[0] || '-') + ' vs ' + String(diffSeq[0] || '-'));
    check(label + ' 截断数一致', view.filesTruncatedCount === diff.data.filesTruncatedCount,
      'view=' + view.filesTruncatedCount + ' / diff=' + diff.data.filesTruncatedCount);
    check(label + ' 等价式 files+truncated = changedFileCount',
      view.files.length + view.filesTruncatedCount === diff.data.changedFileCount,
      view.files.length + ' + ' + view.filesTruncatedCount + ' vs ' + diff.data.changedFileCount);
    const counted = (diff.data.counts.added || 0) + (diff.data.counts.modified || 0) + (diff.data.counts.deleted || 0);
    check(label + ' counts 全树事实 = changedFileCount', counted === diff.data.changedFileCount,
      'added=' + diff.data.counts.added + ' modified=' + diff.data.counts.modified
      + ' deleted=' + diff.data.counts.deleted + ' 合计=' + counted);
    check(label + ' 截断标志与预算情形相符',
      view.filesTruncated === true && diff.data.filesTruncated === true && diff.meta && diff.meta.truncated === true,
      'view.filesTruncated=' + view.filesTruncated + ' diff.filesTruncated=' + diff.data.filesTruncated
      + ' meta.truncated=' + Boolean(diff.meta && diff.meta.truncated));
    return { view, diff };
  } finally {
    env.ws.dispose();
  }
}

async function main() {
  // 情形 A：**字节预算**先撞线 —— 60 个 ~12 KiB 组件（~720 KiB > 512 KiB）+ 5 个页面，文件数远没到 64。
  const big = 'y'.repeat(12 * 1024);
  const caseA = [];
  for (let index = 0; index < 60; index += 1) {
    caseA.push({
      path: 'components/x' + String(index).padStart(2, '0') + '/index.js',
      content: 'module.exports = "' + big + '";\n',
    });
  }
  for (let index = 0; index < 5; index += 1) {
    caseA.push({ path: 'pages/menu/index' + index + '.wxml', content: '<view>' + index + '</view>\n' });
  }
  const runA = await compare('A字节预算', caseA);
  const pagesFirst = runA.view.files.slice(0, 5).every((item) => item.path.startsWith('pages/'));
  check('A字节预算 页面优先占前 5 项', pagesFirst,
    '前 5 项=' + JSON.stringify(runA.view.files.slice(0, 5).map((item) => item.path)));

  // 情形 B：**文件数预算**先撞线 —— 80 个小文件（合计远小于 512 KiB），截到 64。
  const caseB = [];
  for (let index = 0; index < 80; index += 1) {
    caseB.push({
      path: 'components/s' + String(index).padStart(2, '0') + '/index.wxss',
      content: '.c' + index + '{color:#fff;}\n',
    });
  }
  const runB = await compare('B文件数预算', caseB);
  check('B文件数预算 截到 64 且截断数 16',
    runB.view.files.length === 64 && runB.view.filesTruncatedCount === 16,
    'files=' + runB.view.files.length + ' truncatedCount=' + runB.view.filesTruncatedCount);

  const failed = results.filter((item) => !item.ok);
  console.log('\n合计 ' + results.length + ' 项断言，FAIL=' + failed.length);
  return failed.length === 0 ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error('[t14-crosscheck] 未捕获错误：' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
