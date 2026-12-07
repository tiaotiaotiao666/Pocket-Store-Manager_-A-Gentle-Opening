'use strict';

/**
 * code-edit 链路的 dry-run（2026-12-07 新增）。
 *
 * 为什么不用 `dry-run.cjs`：
 * 那条路径把候选交给 Composer 编排成产物，而 Composer 对 `frontend-pack` 资产施加
 * DSL 时代的 7 道内容闸（`scripts/composer/emit.cjs:654-758`：WXML 禁 script/import、
 * 页面必须有插槽锚点、不得新增 Base 未声明的组件、不得改绑组件路径…）。
 * 那些约束的前提是「模型只产出视图层皮肤」，与本链路「AI 自己写完整小程序代码」相悖：
 * AI 新建组件、加 import、绑新事件都会被判非法。
 *
 * 本模块的立场：**候选本身就是最终产物**（app.json + pages/ + components/ +
 * services/ + domain/ 全在），所以校验的是「这棵工程树能不能跑」，而不是
 * 「它像不像一个 FrontendPack 资产」。
 *
 * 查什么：
 *   1. `mini:check`（复用 `scripts/validate-miniprogram.cjs` 的 `runChecks`）：
 *      app.json 的 pages 目录都存在、tabBar 页面已注册、组件四件套齐全、
 *      WXML 标签配对、事件处理函数存在、require 路径可解析。
 *   2. 自洽校验（本模块新增，见 `checkTreeConsistency`）：
 *      页面 json 的 `usingComponents` 指向的组件文件确实存在、
 *      `app.json` 的 `pages` 每一项都有 index.wxml。
 *
 * 明确不查什么（不是遗漏，是立场）：
 *   - 不查 WXML 有没有 script/wxs/import —— AI 可以用，mini:check 会管语法合法性
 *   - 不查有没有新增 Base 未声明的组件 —— AI 新建组件是本链路的核心能力
 *   - 不查事件是否在 Base 控制器里 —— AI 可以改控制器
 *   - 不比对 `composition.lock.json` —— 没有 Composer 就没有 Lock
 *
 * 返回形状与 `dry-run.cjs` 兼容（`ok / code / summary / checks / issues / artifacts`），
 * 其中 `artifacts.outputDir` 指向 overlay，让 `verifyFor` 自然拿到正确目录。
 */

const fs = require('node:fs');
const path = require('node:path');

const { runChecks } = require('../../scripts/validate-miniprogram.cjs');

const CODES = Object.freeze({
  OK: 'DRY_RUN_OK',
  INPUT_INVALID: 'DRY_RUN_INPUT_INVALID',
  MINI_CHECK_FAILED: 'MINI_CHECK_FAILED',
  CONSISTENCY_FAILED: 'CONSISTENCY_FAILED',
  CANCELLED: 'DRY_RUN_CANCELLED',
});

const MAX_MESSAGE = 240;
const MAX_CHECKS = 12;
const MAX_ISSUES = 16;

function truncate(value, limit) {
  const text = String(value === undefined || value === null ? '' : value);
  return text.length <= limit ? text : text.slice(0, limit) + '…';
}

function ok(extra) {
  return { ok: true, ...extra };
}

function fail(code, summary, extra) {
  return { ok: false, code, summary, ...extra };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 工程自洽校验：只查「引用是否指向存在的文件」，不查「引用是否被允许」。
 *
 * 这与 Composer 的方向相反：Composer 问「这个组件 Base 声明过吗」，
 * 这里只问「这个组件文件真的存在吗」。
 */
function checkTreeConsistency(root) {
  const problems = [];
  const appJson = readJson(path.join(root, 'app.json'));
  if (!appJson) {
    return { ok: false, problems: [{ file: 'app.json', message: 'app.json 无法解析' }] };
  }

  const pages = Array.isArray(appJson.pages) ? appJson.pages : [];
  for (const page of pages) {
    // app.json 的 pages 项是「不带扩展名的路径」（如 pages/home/index），
    // 真实文件是 index.wxml / index.js / index.json / index.wxss。
    const pagePath = String(page);
    const pageBase = path.join(root, pagePath);
    const wxml = pageBase + '.wxml';
    if (!fs.existsSync(wxml)) {
      problems.push({ file: pagePath + '.wxml', message: 'app.json 声明的页面缺少 WXML' });
      continue;
    }
    const pageDir = path.dirname(wxml);
    const pageJsonFile = path.join(pageDir, 'index.json');
    const pageJson = readJson(pageJsonFile);
    if (!pageJson) continue;
    const using = pageJson.usingComponents;
    if (!using || typeof using !== 'object') continue;
    for (const [tag, target] of Object.entries(using)) {
      if (typeof target !== 'string' || target === '') continue;
      // 相对路径按页面目录解析；绝对路径（/ 开头）按工程根解析。
      const resolved = target.startsWith('/')
        ? path.join(root, target.slice(1))
        : path.resolve(path.dirname(wxml), target);
      const hasAny = ['.wxml', '.js', '.json', '.wxss'].some((ext) => fs.existsSync(resolved + ext));
      if (!hasAny) {
        problems.push({
          file: pageJsonFile,
          message: `usingComponents 的 ${tag} 指向不存在的组件：${target}`,
        });
      }
    }
  }

  return { ok: problems.length === 0, problems };
}

/**
 * @param {object} input
 * @param {string} input.attemptDir  本次 attempt 目录（绝对路径）
 * @param {object} input.projection  code-loop 的投影结果（必须含 overlayDir）
 * @param {object} [input.signal]    取消信号（{ cancelled: boolean }）
 */
async function runCodeEditDryRun(input) {
  const source = input || {};
  const attemptDir = source.attemptDir;
  if (typeof attemptDir !== 'string' || !path.isAbsolute(attemptDir)) {
    return fail(CODES.INPUT_INVALID, 'attemptDir 必须是绝对路径', { checks: [], issues: [], artifacts: null });
  }
  const projection = source.projection && typeof source.projection === 'object' ? source.projection : {};
  const outputDir = projection.overlayDir;
  if (typeof outputDir !== 'string' || !path.isAbsolute(outputDir)) {
    return fail(CODES.INPUT_INVALID, 'projection.overlayDir 必须是绝对路径', { checks: [], issues: [], artifacts: null });
  }
  // 与 dry-run.cjs 同一道硬闸：overlay 必须在本次 attempt 内，且 registryRoot 必须等于 overlayDir
  // （防止回落到全局 Registry、拿 Base 冒充候选）。
  const resolvedOverlay = path.resolve(outputDir);
  const resolvedAttempt = path.resolve(attemptDir);
  if (!(resolvedOverlay === resolvedAttempt || resolvedOverlay.startsWith(resolvedAttempt + path.sep))) {
    return fail(CODES.INPUT_INVALID, 'overlay 目录必须位于本次 attempt 内', { checks: [], issues: [], artifacts: null });
  }
  if (typeof projection.overlayRegistryRoot === 'string'
    && path.resolve(projection.overlayRegistryRoot) !== resolvedOverlay) {
    return fail(CODES.INPUT_INVALID, 'overlayRegistryRoot 必须等于本次 overlayDir', { checks: [], issues: [], artifacts: null });
  }

  const signal = source.signal;
  const isCancelled = () => Boolean(signal && signal.cancelled === true);
  if (isCancelled()) {
    return fail(CODES.CANCELLED, '候选 dry-run 已取消', { checks: [], issues: [], artifacts: null });
  }

  const checks = [];
  const issues = [];

  // ---- 1) mini:check：复用既有静态校验，判定与归类口径与 dry-run.cjs 一致 ----
  let mini;
  try {
    mini = runChecks(outputDir);
  } catch (error) {
    mini = { ok: false, fatal: true, errors: ['mini:check 异常：' + truncate(error && error.message, 120)], warnings: [], stats: null };
  }
  if (mini && mini.ok) {
    checks.push({
      id: 'mini-check',
      status: 'pass',
      message: '小程序静态校验通过（' + (mini.stats ? mini.stats.pages : 0) + ' 页 / ' + (mini.stats ? mini.stats.components : 0) + ' 组件）',
    });
  } else {
    const errors = (mini && mini.errors) || [];
    checks.push({
      id: 'mini-check',
      status: 'fail',
      message: truncate(errors[0] || 'mini:check 未通过', MAX_MESSAGE),
    });
    for (const raw of errors.slice(0, MAX_ISSUES)) {
      const text = String(raw);
      const matched = text.match(/^([^:\s][^:]*\.(?:wxml|wxss|json|js)):\s*(.*)$/);
      issues.push({
        code: CODES.MINI_CHECK_FAILED,
        path: matched ? matched[1].replace(/\\/g, '/') : null,
        message: truncate('mini:check 未通过：' + (matched ? matched[2] : text), MAX_MESSAGE),
      });
    }
  }

  // ---- 2) 工程自洽：引用是否指向存在的文件 ----
  const consistency = checkTreeConsistency(outputDir);
  if (consistency.ok) {
    checks.push({ id: 'consistency', status: 'pass', message: '工程引用自洽（页面与 usingComponents 均指向存在的文件）' });
  } else {
    checks.push({
      id: 'consistency',
      status: 'fail',
      message: truncate(consistency.problems[0].message, MAX_MESSAGE),
    });
    for (const problem of consistency.problems.slice(0, MAX_ISSUES)) {
      issues.push({
        code: CODES.CONSISTENCY_FAILED,
        path: problem.file,
        message: truncate(problem.message, MAX_MESSAGE),
      });
    }
  }

  const failed = !(mini && mini.ok) || !consistency.ok;
  const artifacts = { attemptDir, outputDir, verificationDir: outputDir };
  if (failed) {
    return fail(
      mini && mini.ok ? CODES.CONSISTENCY_FAILED : CODES.MINI_CHECK_FAILED,
      '候选未通过校验：' + truncate((checks.find((c) => c.status === 'fail') || {}).message || '未知原因', 160),
      { checks: checks.slice(0, MAX_CHECKS), issues: issues.slice(0, MAX_ISSUES), artifacts },
    );
  }

  return ok({
    code: CODES.OK,
    summary: '候选工程校验通过（mini:check ' + (mini.stats ? mini.stats.pages : 0) + ' 页 / ' + (mini.stats ? mini.stats.components : 0) + ' 组件）',
    checks: checks.slice(0, MAX_CHECKS),
    issues: [],
    artifacts,
  });
}

module.exports = {
  CODES,
  runCodeEditDryRun,
  checkTreeConsistency,
};
