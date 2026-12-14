'use strict';

/**
 * T3：桌面「编辑—验证」循环编排（frontend-code-edit.v1）�? *
 * 一次循�?= 可编译起�?attempt �?每轮 { code-turn（服务端只出有界补丁提案�? *   �?code-edit 沙箱应用 �?dry-run �?微信真实验证 �?可观察项对照 }
 *   �?未达标把**结构�?issues** + 当前文件清单摘要回灌下一轮�? *
 * 硬边界（改动必须保持）：
 * 1. 轮次：默�?`LIMITS.roundsDefault`�?）、硬上限 `LIMITS.roundsLimit`�?），
 *    任何越界配置一律拒绝，不做静默夹取�? * 2. 终态如实：`PASS / FAIL / BLOCKED / NOT_RUN`（语义复�?`verification-status.cjs`）�? *    **PASS 只能来自真实 `verifyRuntime`**；dry-run 通过 �?PASS；微信工具不可用一�? *    `BLOCKED`（证据里同时�?`NOT_RUN`），绝不�?React 截图或静态检查冒充�? * 3. 失败 / 超轮�?/ 取消 �?回滚到上一轮快照（`code-edit.cjs` 的字节级 rollback），
 *    证据保留：回滚不清证据目录�? * 4. 证据只落 diff 摘要（op/path/行数/字节）、编译与检查结果、截�?*相对路径**�? *    可观察项结论；不�?base64、整段源码、完�?prompt、密钥、绝对路径�? * 5. 本模块不�?fs 之外�?IO：不建网络连接、不起进程、不接受任意命令�? *    传输�?/ dry-run / verify / compare 全部由调用方注入（IPC 或测�?mock）�? *
 * 与服务端的分工见 `docs/frontend-code-edit.md` �? * `contracts/frontend-code-edit.v1.json`：服务端只出提案，落�?编译/验证在桌面主进程�? */

const fs = require('node:fs');
const path = require('node:path');

const digest = require('../../scripts/composer/digest.cjs');
const CONTRACT = require('./code-edit-contract.generated.cjs');
const { STATUS, normalizeStatus } = require('./verification-status.cjs');

const CONTRACT_VERSION = CONTRACT.CONTRACT_VERSION;
const PROPOSAL_SCHEMA_VERSION = CONTRACT.PROPOSAL_SCHEMA_VERSION;
const LIMITS = CONTRACT.LIMITS || {};
const REQUEST_LIMITS = CONTRACT.REQUEST_LIMITS || (LIMITS.requestLimits || {});
const ISSUE_CODES = Array.isArray(CONTRACT.ISSUE_CODES) ? CONTRACT.ISSUE_CODES : [];
const ISSUE_CODE_SET = new Set(ISSUE_CODES);

/* ------------------------------------------------------------------ *
 * 端点级错误码：单一 fallback 表（�?t10 生成物替换）
 * ------------------------------------------------------------------ */

/**
 * 服务�?`POST .../code-turn` 的端点级错误码（不在 code-edit 提案 issueCodes 里）�? *
 * t10（T1b）会�?`enums.turnErrorCodes` / `limits.requestLimits` 纳入
 * `contracts/frontend-code-edit.v1.json` 并重新生�?`code-edit-contract.generated.cjs`�? * 生成物已有这些字段时，`TURN_ERROR_CODE_SET` 自动包含契约值；**在此之前**这张表是
 * 唯一 fallback（与 `server/src/agent/frontend-reconstruct/code-edit-schema.ts` 同名），
 * 不允许在其它地方另写 `CODE_TURN_*` 字面量�? */
const TURN_ERROR_CODES = Object.freeze({
  REQUEST_INVALID: 'CODE_TURN_REQUEST_INVALID',
  CONTRACT_MISMATCH: 'CODE_TURN_CONTRACT_MISMATCH',
  IMAGE_INVALID: 'CODE_TURN_IMAGE_INVALID',
  MODEL_TRUNCATED: 'CODE_TURN_MODEL_TRUNCATED',
  TIME_LIMIT: 'CODE_TURN_TIME_LIMIT',
  MODEL_UNAVAILABLE: 'CODE_TURN_MODEL_UNAVAILABLE',
  ABORTED: 'CODE_TURN_ABORTED',
});

/** 契约生成物里若已登记端点级错误码，优先采信（t10 之后自动生效）□*/
const TURN_ERROR_CODES_FROM_CONTRACT = (() => {
  const raw = CONTRACT.TURN_ERROR_CODES || CONTRACT.turnErrorCodes;
  return Array.isArray(raw) ? raw.filter((item) => typeof item === 'string') : [];
})();

const TURN_ERROR_CODE_SET = new Set([
  ...Object.values(TURN_ERROR_CODES),
  ...TURN_ERROR_CODES_FROM_CONTRACT,
]);

const TURN_FAILURE_KIND = Object.freeze({
  ABORTED: 'aborted',
  TRUNCATED: 'truncated',
  TIME_LIMIT: 'time_limit',
  UNAVAILABLE: 'unavailable',
  REQUEST_INVALID: 'request_invalid',
  PROPOSAL_INVALID: 'proposal_invalid',
  UNKNOWN: 'unknown',
});

/** 把服务端/传输层返回的 code 归一到「下一步怎么走」□*/
function classifyTurnFailure(code) {
  if (typeof code !== 'string' || code === '') return TURN_FAILURE_KIND.UNKNOWN;
  if (code === TURN_ERROR_CODES.ABORTED) return TURN_FAILURE_KIND.ABORTED;
  if (code === TURN_ERROR_CODES.MODEL_TRUNCATED) return TURN_FAILURE_KIND.TRUNCATED;
  if (code === TURN_ERROR_CODES.TIME_LIMIT) return TURN_FAILURE_KIND.TIME_LIMIT;
  if (code === TURN_ERROR_CODES.MODEL_UNAVAILABLE) return TURN_FAILURE_KIND.UNAVAILABLE;
  if (code === TURN_ERROR_CODES.REQUEST_INVALID || code === TURN_ERROR_CODES.CONTRACT_MISMATCH
    || code === TURN_ERROR_CODES.IMAGE_INVALID) {
    return TURN_FAILURE_KIND.REQUEST_INVALID;
  }
  // 422：提案本身不合法，交给契�?issueCodes 判定（模型产物问�?�?回灌下一轮）�?
  if (ISSUE_CODE_SET.has(code)) return TURN_FAILURE_KIND.PROPOSAL_INVALID;
  return TURN_FAILURE_KIND.UNKNOWN;
}

const CODES = Object.freeze({
  PASS: 'CODE_LOOP_PASS',
  ROUNDS_EXHAUSTED: 'CODE_LOOP_ROUNDS_EXHAUSTED',
  TURN_TRUNCATED: 'CODE_LOOP_TURN_TRUNCATED',
  TURN_REJECTED: 'CODE_LOOP_TURN_REJECTED',
  RUNTIME_BLOCKED: 'CODE_LOOP_RUNTIME_BLOCKED',
  RUNTIME_FAILED: 'CODE_LOOP_RUNTIME_FAILED',
  OBSERVABLE_FAILED: 'CODE_LOOP_OBSERVABLE_FAILED',
  APPLY_REJECTED: 'CODE_LOOP_APPLY_REJECTED',
  PROJECTION_FAILED: 'CODE_LOOP_PROJECTION_FAILED',
  DRY_RUN_FAILED: 'CODE_LOOP_DRY_RUN_FAILED',
  TRANSPORT_FAILED: 'CODE_LOOP_TRANSPORT_FAILED',
  REQUEST_REJECTED: 'CODE_LOOP_REQUEST_REJECTED',
  CANCELLED: 'CODE_LOOP_CANCELLED',
  WALL_CLOCK_EXCEEDED: 'CODE_LOOP_WALL_CLOCK_EXCEEDED',
  CONFIG_INVALID: 'CODE_LOOP_CONFIG_INVALID',
  INPUT_INVALID: 'CODE_LOOP_INPUT_INVALID',
  EXPECTED_CHECK_MISSING: 'CODE_LOOP_EXPECTED_CHECK_MISSING',
  RUNTIME_SCREENSHOT_MISSING: 'CODE_LOOP_RUNTIME_SCREENSHOT_MISSING',
  EVIDENCE_FAILED: 'CODE_LOOP_EVIDENCE_FAILED',
  ROLLBACK_FAILED: 'CODE_LOOP_ROLLBACK_FAILED',
  // 预览模式（用户要求先看结果）：补丁已落盘但未跑后续校验，终态 NOT_RUN。
  PREVIEW_ONLY: 'CODE_LOOP_PREVIEW_ONLY',
});

const ROUNDS_DEFAULT = Number.isInteger(LIMITS.roundsDefault) ? LIMITS.roundsDefault : 3;
const ROUNDS_LIMIT = Number.isInteger(LIMITS.roundsLimit) ? LIMITS.roundsLimit : 5;

const DEFAULT_WALL_CLOCK_MS = 10 * 60 * 1000;
const MIN_WALL_CLOCK_MS = 30 * 1000;
const MAX_WALL_CLOCK_MS = 30 * 60 * 1000;

const MAX_ISSUES_PER_TURN = 8;
// 契约唯一事实源：候选清单条数不再本地写死（曾经本地 64、契约 32，超过 32 会被服务端 400 拒收）。
const MAX_CANDIDATE_FILES = Number.isInteger(REQUEST_LIMITS.maxCandidateFiles) ? REQUEST_LIMITS.maxCandidateFiles : 32;
// 目标页正文上限（2026-12-14）：模型之前只拿到 path+bytes，等于盲写，于是只敢改 CSS。
const MAX_FILE_CONTENT_CHARS = Number.isInteger(REQUEST_LIMITS.maxFileContentChars)
  ? REQUEST_LIMITS.maxFileContentChars
  : 12000;
const MAX_TOTAL_FILE_CONTENT_CHARS = Number.isInteger(REQUEST_LIMITS.maxTotalFileContentChars)
  ? REQUEST_LIMITS.maxTotalFileContentChars
  : 48000;
const MAX_TARGET_PAGES = Number.isInteger(REQUEST_LIMITS.maxTargetPages) ? REQUEST_LIMITS.maxTargetPages : 8;
const MAX_INSTRUCTIONS_CHARS = 500;
/**
 * 预览模式「再来一轮」时追加的要求。
 *
 * 2026-12-14 真实事故：一轮只 patch 了一个 `.wxss`（+32 行），页面看起来和模板一模一样，
 * 而预览模式上一轮能落盘就收工，于是半成品直接被当成"AI 改完的样子"给用户看。
 * 这里不替用户判断好不好看，只是把「照参考图重做版式」明确排成下一轮要求。
 */
const PREVIEW_CONTINUE_NUDGE = '上一轮只做了样式微调、没动页面结构：本轮请照参考图重做目标页面的 WXML/WXSS 版式'
  + '（可以整页重写、可以新建组件并删掉不用的旧组件），不要只改颜色和间距';
/**
 * 用户没写补充要求时的默认指令（2026-12-14）。
 *
 * 之前 instructions 为空，模型只收到「看图复刻 + 最小改动」，于是它选了最省事的一步：
 * 追加 32 行 CSS，页面看起来和模板一样。这里把默认预期写清楚：
 * 目标是「像参考图」，不是「最小 diff」。仍然是普通用户文本（有界、进证据），不是隐藏系统指令。
 */
const DEFAULT_PREVIEW_INSTRUCTIONS = '按参考图重做目标页面的版式与视觉：可以整页重写 WXML/WXSS，'
  + '可以新建组件、也可以删掉不用的旧组件，不要只改颜色和间距';
const MAX_MESSAGE_CHARS = 240;
const MAX_SUMMARY_CHARS = Number.isInteger(LIMITS.maxSummaryChars) ? LIMITS.maxSummaryChars : 240;
const MAX_CHECKS_IN_EVIDENCE = 12;
const MAX_SCREENSHOTS_IN_EVIDENCE = 12;

const EVIDENCE_SCHEMA_VERSION = 'frontend-code-loop.v1';
const EVIDENCE_FILE = 'code-loop.json';
const EVIDENCE_DIR_NAME = 'code-loop';
const ROUND_DIR_PREFIX = 'round-';
/**
 * 原文层（H10）：用户已明确同意把「本轮完整提案正文」落到本�?attempt 目录�? * 供离线重放器复现**我们这层**（apply �?投影刷新 �?dryRun �?verify �?compare）的失败形态�? * 边界：只�?`<attemptDir>/replay/`（私有目录，不进安装包、不上传）；参考图只存 imageDigest�? * 绝不�?base64；`wire` 不变�?00 响应�?7 键，模型 messages 不进响应）�? */
const REPLAY_DIR_NAME = 'replay';
const REPLAY_SCHEMA_VERSION = 'frontend-code-loop-replay.v1';
const SOURCE_EXTENSION_PATTERN = /\.(?:wxml|wxss|js|json|wxs)$/;
const ISSUE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{1,60}$/;
const REQUEST_ID_PATTERN = CONTRACT.REQUEST_ID_PATTERN instanceof RegExp
  ? CONTRACT.REQUEST_ID_PATTERN
  : /^fr-[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
const CHECK_ID_PATTERN = CONTRACT.CHECK_ID_PATTERN instanceof RegExp
  ? CONTRACT.CHECK_ID_PATTERN
  : /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*){0,3}$/;
const MAX_EXPECTED_CHECKS = Number.isInteger(LIMITS.maxExpectedChecks) ? LIMITS.maxExpectedChecks : 16;

/* ------------------------------------------------------------------ *
 * 小工具（纯函数，�?IO�? * ------------------------------------------------------------------ */

function ok(extra) {
  return Object.assign({ ok: true }, extra);
}

function fail(code, message, extra) {
  return Object.assign({ ok: false, code, message }, extra);
}

function truncate(value, limit) {
  const text = String(value === undefined || value === null ? '' : value);
  return text.length <= limit ? text : text.slice(0, limit) + '…';
}

/**
 * 证据/结论里绝不放绝对路径、base64 dataURL 或控制字符�? * 只做「擦掉」不做「改写语义」：擦掉的部分统一替换成固定占位串�? */
function sanitizeText(value, limit) {
  const max = Number.isInteger(limit) ? limit : MAX_MESSAGE_CHARS;
  const raw = String(value === undefined || value === null ? '' : value);
  const cleaned = raw
    .replace(/data:[A-Za-z0-9./+-]*;base64,[A-Za-z0-9+/=\s]+/gi, '<redacted-data-url>')
    .replace(/[A-Za-z]:[\\/][^\s，；,]*/g, '<local-path>')
    .replace(/\\\\[^\s，；,]+/g, '<local-path>')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  return truncate(cleaned, max);
}

function boundedDetail(error) {
  if (!error) return 'UNKNOWN';
  return truncate(String(error.code || error.message || error), 160);
}

function byteLength(text) {
  return Buffer.byteLength(String(text === undefined || text === null ? '' : text), 'utf8');
}

function isCancelled(signal) {
  if (!signal) return false;
  if (typeof signal.cancelled === 'boolean') return signal.cancelled;
  if (typeof signal.aborted === 'boolean') return signal.aborted;
  return false;
}

function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

function resolveRounds(value) {
  if (value === undefined || value === null) return ok({ rounds: ROUNDS_DEFAULT });
  if (!Number.isInteger(value) || value < 1) {
    return fail(CODES.CONFIG_INVALID, 'maxRounds 必须是 1 到 ' + ROUNDS_LIMIT + ' 的整数');
  }
  if (value > ROUNDS_LIMIT) {
    return fail(CODES.CONFIG_INVALID, 'maxRounds 不得超过硬上限' + ROUNDS_LIMIT + '（不得放宽契约）');
  }
  return ok({ rounds: value });
}

function resolveWallClock(value) {
  if (value === undefined || value === null) return ok({ wallClockMs: DEFAULT_WALL_CLOCK_MS });
  if (!Number.isInteger(value) || value < MIN_WALL_CLOCK_MS || value > MAX_WALL_CLOCK_MS) {
    return fail(CODES.CONFIG_INVALID, 'wallClockMs 必须是 ' + MIN_WALL_CLOCK_MS + ' 到 ' + MAX_WALL_CLOCK_MS + ' 的整数');
  }
  return ok({ wallClockMs: value });
}

/** 只保□`{code, path?, message?}`（与 code-turn 请求□issues 字段同名），其余一律丢弃□*/
function sanitizeIssues(list, limit) {
  const max = Number.isInteger(limit) ? limit : MAX_ISSUES_PER_TURN;
  const issues = [];
  const seen = new Set();
  let dropped = 0;
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') {
      dropped += 1;
      continue;
    }
    const code = typeof item.code === 'string' && ISSUE_CODE_PATTERN.test(item.code) ? item.code : null;
    if (!code) {
      dropped += 1;
      continue;
    }
    const rawPath = item.path;
    const issuePath = typeof rawPath === 'string' && rawPath !== ''
      && rawPath.length <= 160
      && !rawPath.includes('\\')
      && !/^[A-Za-z]:/.test(rawPath)
      && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(rawPath)
      ? rawPath
      : null;
    const key = code + '@' + (issuePath || '');
    if (seen.has(key)) {
      dropped += 1;
      continue;
    }
    seen.add(key);
    const entry = { code };
    if (issuePath) entry.path = issuePath;
    if (typeof item.message === 'string' && item.message !== '') {
      entry.message = sanitizeText(item.message, 160);
    }
    issues.push(entry);
  }
  const boundedIssues = issues.slice(0, max);
  dropped += issues.length - boundedIssues.length;
  return { ok: true, issues: boundedIssues, dropped };
}

function issuesFromRejected(rejected) {
  return (Array.isArray(rejected) ? rejected : []).map((entry) => {
    const issue = { code: entry && entry.code ? String(entry.code) : 'CODE_EDIT_SCHEMA_INVALID' };
    if (entry && typeof entry.path === 'string' && entry.path !== '') issue.path = entry.path;
    const detail = entry && (entry.message || entry.reason);
    if (detail) issue.message = String(detail);
    return issue;
  });
}

/** dry-run 结果里的 issues 已是结构化形态，这里只做过滤与截断□*/
function issuesFromDryRun(result) {
  const raw = result && Array.isArray(result.issues) ? result.issues : [];
  const issues = raw.map((entry) => {
    const issue = { code: entry && entry.code ? String(entry.code) : CODES.DRY_RUN_FAILED };
    if (entry && typeof entry.path === 'string' && entry.path !== '') issue.path = entry.path;
    if (entry && typeof entry.message === 'string' && entry.message !== '') issue.message = entry.message;
    return issue;
  });
  if (issues.length === 0) {
    issues.push({ code: result && result.code ? String(result.code) : CODES.DRY_RUN_FAILED });
  }
  return issues;
}

/** 微信验证失败：只把「页面未通过 / 关键交互失败」翻译成可回灌的结构□issue□*/
function issuesFromVerify(result) {
  const issues = [];
  for (const page of Array.isArray(result && result.pages) ? result.pages : []) {
    const status = normalizeStatus(page && page.status);
    if (status === STATUS.PASS) continue;
    const issue = { code: status === STATUS.FAIL ? 'CODE_EDIT_RUNTIME_PAGE_FAIL' : 'CODE_EDIT_RUNTIME_PAGE_NOT_RUN' };
    if (page && typeof page.route === 'string' && SOURCE_EXTENSION_PATTERN.test(page.route) === false) {
      issue.message = '页面 ' + truncate(page.route, 80) + ' 状态：' + status;
    }
    issues.push(issue);
  }
  for (const item of Array.isArray(result && result.interactions) ? result.interactions : []) {
    const status = normalizeStatus(item && item.status);
    if (status === STATUS.PASS || item && item.critical === false) continue;
    const label = truncate(item && (item.label || item.id), 60);
    // 2026-12-07：原来只回灌「关键交互 X 状态：BLOCKED」，把 detail 丢了 ——
    // 模型收到后不知道「期望什么 / 实际缺什么」，下一轮只能瞎猜。
    // detail 是宿主侧的真实观测（例如「首页未渲染 .home__cta、home.goMenu 动作锚点
    // 或可点击的「开始点餐」文案节点」），必须一并回灌，且不含源码/路径/密钥。
    const detail = typeof (item && item.detail) === 'string' && item.detail !== ''
      ? '；实际：' + truncate(item.detail, 120)
      : '';
    issues.push({
      code: status === STATUS.FAIL ? 'CODE_EDIT_RUNTIME_INTERACTION_FAIL' : 'CODE_EDIT_RUNTIME_INTERACTION_NOT_RUN',
      message: '关键交互 ' + label + ' 状态：' + status + detail,
    });
  }
  if (issues.length === 0) {
    issues.push({ code: result && result.code ? String(result.code) : CODES.RUNTIME_FAILED });
  }
  return issues;
}

function issuesFromObservable(result) {
  const raw = result && Array.isArray(result.issues) ? result.issues : [];
  const issues = raw.map((entry) => {
    const issue = { code: entry && entry.code ? String(entry.code) : CODES.OBSERVABLE_FAILED };
    if (entry && typeof entry.path === 'string' && entry.path !== '') issue.path = entry.path;
    if (entry && typeof entry.message === 'string' && entry.message !== '') issue.message = entry.message;
    return issue;
  });
  if (issues.length === 0) issues.push({ code: CODES.OBSERVABLE_FAILED });
  return issues;
}

/** 提案摘要：只登记 op/path/字节/增删行数/**正文摘要**，绝不落正文□*/
function summarizeOperations(proposal) {
  const operations = Array.isArray(proposal && proposal.operations) ? proposal.operations : [];
  const summary = [];
  let payloadBytes = 0;
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') continue;
    const op = typeof operation.op === 'string' ? operation.op : 'unknown';
    const operationPath = typeof operation.path === 'string' ? operation.path : '';
    const entry = { op, path: operationPath, bytes: 0, addedLines: 0, removedLines: 0, sha256: null };
    if (op === 'write' && typeof operation.content === 'string') {
      entry.bytes = byteLength(operation.content);
      entry.addedLines = operation.content.split('\n').length;
      entry.sha256 = digest.sha256(operation.content);
    } else if (op === 'patch' && typeof operation.unifiedDiff === 'string') {
      entry.bytes = byteLength(operation.unifiedDiff);
      const lines = operation.unifiedDiff.split('\n');
      entry.addedLines = lines.filter((line) => line.startsWith('+') && !line.startsWith('+++')).length;
      entry.removedLines = lines.filter((line) => line.startsWith('-') && !line.startsWith('---')).length;
      entry.diffLines = lines.length;
      entry.sha256 = digest.sha256(operation.unifiedDiff);
    } else {
      // delete 等没有正文的操作：正文摘要固定为空串摘要（稳定可比，且不含任何原文）�?      entry.sha256 = digest.sha256('');
    }
    payloadBytes += entry.bytes;
    summary.push(entry);
  }
  return {
    operations: summary.slice(0, LIMITS.maxOperationsPerTurn || 8),
    operationsCount: operations.length,
    payloadBytes,
    summaryChars: typeof (proposal && proposal.summary) === 'string'
      ? truncate(proposal.summary, MAX_SUMMARY_CHARS).length
      : 0,
    expectedChecksCount: Array.isArray(proposal && proposal.expectedChecks) ? proposal.expectedChecks.length : 0,
  };
}

/* ------------------------------------------------------------------ *
 * 对齐摘要（H9）：只写摘要，不写任何原�? *
 * 一次真实运行的证据要能回答「这次运行能不能重放对齐」。为此每�?round.json
 * 额外登记 4 类标量：提案规范化摘要、逐操作正文摘要、参考图指纹、补充要求摘要，
 * 以及桌面包内能力快照的哈希（`capabilitiesSha256Local`，Local 后缀表示这是
 * **本地**包里的那份；服务端侧快照哈希�?T-B 决定后再对齐）�? *
 * 红线：这些字段里**永远**不出现提案正文、提示词原文、参考图 base64 或源码片段�? * 因此失败轮即使被 finalize 回滚掉正文，仍能靠摘要与重放结果对齐（纯重放层面）�? * ------------------------------------------------------------------ */

const CAPABILITIES_SNAPSHOT_RELATIVE = path.join(
  'server',
  'src',
  'agent',
  'frontend-reconstruct',
  'capabilities.snapshot.json',
);
/** 参考图尺寸解析只扫□64KB（足够覆盖头部，不把整图读进内存也够用）□*/
const IMAGE_HEADER_SCAN_BYTES = 64 * 1024;

/**
 * 键排序的确定�?JSON（不依赖 digest.canonical 的整数限制，遇到异常值也不抛）�? * 同一份提�?�?同一�?�?同一 sha256，这是「重放对齐」的前提�? */
function stableJson(value) {
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(walk);
    const out = {};
    for (const key of Object.keys(node).sort()) {
      if (node[key] === undefined) continue;
      out[key] = walk(node[key]);
    }
    return out;
  };
  try {
    return JSON.stringify(walk(value));
  } catch (error) {
    return null;
  }
}

/** 提案的规范化摘要。取不到（循环引用等极端情况）就如实□null，绝不写原文□*/
function canonicalDigestOf(value) {
  const text = stableJson(value);
  return typeof text === 'string' ? digest.sha256(text) : null;
}

/** 参考图尺寸：只读文件头（PNG / JPEG / WebP），解不出来□null（不猜）□*/
function readImageSize(buffer) {
  const unknown = { width: null, height: null };
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return unknown;
  try {
    // PNG�? 字节签名 + IHDR 的宽�?
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    // JPEG：扫�?SOFn 段取宽高
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const segmentLength = buffer.readUInt16BE(offset + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
        }
        offset += 2 + segmentLength;
      }
      return unknown;
    }
    // WebP：RIFF....WEBP 后按变体取宽�?
    if (buffer.slice(0, 4).toString('latin1') === 'RIFF' && buffer.slice(8, 12).toString('latin1') === 'WEBP') {
      const variant = buffer.slice(12, 16).toString('latin1');
      if (variant === 'VP8X') {
        return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
      }
      if (variant === 'VP8 ') {
        return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
      }
      if (variant === 'VP8L') {
        const packed = buffer.readUInt32LE(21);
        return { width: (packed & 0x3fff) + 1, height: ((packed >> 14) & 0x3fff) + 1 };
      }
      return unknown;
    }
  } catch (error) {
    return unknown;
  }
  return unknown;
}

/**
 * 参考图指纹：`{mime,width,height,sha256}`，sha256 �?*解码后字�?*的摘要�? * 绝不�?base64、dataURL 或图片路径�? */
function imageDigestOf(image) {
  if (!image || typeof image !== 'object') return null;
  const mime = typeof image.mediaType === 'string'
    ? image.mediaType
    : (typeof image.mime === 'string' ? image.mime : null);
  const base64 = typeof image.dataBase64 === 'string' ? image.dataBase64 : null;
  if (base64 === null) return { mime, width: null, height: null, sha256: null };
  let buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch (error) {
    return { mime, width: null, height: null, sha256: null };
  }
  const size = readImageSize(buffer.slice(0, IMAGE_HEADER_SCAN_BYTES));
  return { mime, width: size.width, height: size.height, sha256: digest.sha256(buffer) };
}

/** 补充要求摘要：只留「按发送形态截断后的字符数 + sha256」，不留原文□*/
function instructionsDigestOf(instructions) {
  const text = typeof instructions === 'string' ? truncate(instructions.trim(), MAX_INSTRUCTIONS_CHARS) : '';
  return { chars: text.length, sha256: digest.sha256(text) };
}

/**
 * 桌面包内能力快照文件�?sha256（`capabilitiesSha256Local`）�? * 默认取应用包里的 `server/src/agent/frontend-reconstruct/capabilities.snapshot.json`�? * 不可读时如实返回 null（不猜、不拿别的文件顶替）�? */
function capabilitiesSha256Local(options) {
  const explicit = options && typeof options.capabilitiesSnapshotPath === 'string' && options.capabilitiesSnapshotPath !== ''
    ? options.capabilitiesSnapshotPath
    : null;
  const file = explicit || path.resolve(__dirname, '..', '..', CAPABILITIES_SNAPSHOT_RELATIVE);
  try {
    return digest.fileSha256(file);
  } catch (error) {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * code-turn 请求体（有界、可审计；与 server wire 一一对应�? * ------------------------------------------------------------------ */

function buildTurnRequest(input) {
  const source = input || {};
  const body = {
    contractVersion: CONTRACT_VERSION,
    requestId: source.requestId,
    turn: source.round,
    targetPages: Array.isArray(source.targetPages) ? source.targetPages.slice(0, MAX_TARGET_PAGES) : [],
  };
  // 参考图只允许恰好 1 张；多于 1 张直接不发（服务端也会 400，不在本地猜）。
  // 2026-12-07 真实踩到：桌面侧 normalizeImage() 返回的是 {mediaType,dataBase64,bytes}，
  // 直接透传会同时踩两条服务端硬规则 —— 多一个 `bytes`（assertExactKeys 报 $.images[0].bytes）、
  // 少一个 `kind`（服务端要求恰好 kind==='reference'）。两条都会让整轮在 9ms 内被 400 拒绝，
  // 用户只看到「本轮未通过」。这里按 wire 键白名单重建，与下面 candidateFiles 的做法一致：
  // wire 上只认 kind/mediaType/dataBase64，bytes 留在桌面自己用，不上送。
  if (Array.isArray(source.images) && source.images.length === 1) {
    const raw = source.images[0];
    if (raw && typeof raw === 'object'
      && typeof raw.mediaType === 'string' && raw.mediaType !== ''
      && typeof raw.dataBase64 === 'string' && raw.dataBase64 !== '') {
      body.images = [{ kind: 'reference', mediaType: raw.mediaType, dataBase64: raw.dataBase64 }];
    }
  }
  const files = prioritizeCandidateFiles(source.candidateFiles, source.targetPages).slice(0, MAX_CANDIDATE_FILES);
  if (files.length > 0) {
    body.candidateFiles = files.map((file) => {
      const entry = { path: toPosix(file.path) };
      if (Number.isInteger(file.bytes)) entry.bytes = file.bytes;
      if (typeof file.digest === 'string') entry.digest = file.digest;
      if (typeof file.summary === 'string' && file.summary !== '') entry.summary = truncate(file.summary, 80);
      // 目标页正文（可选）：只在宿主真的读到文件时才有，上限走契约 requestLimits.maxFileContentChars。
      if (typeof file.content === 'string' && file.content !== '') {
        entry.content = truncate(file.content, MAX_FILE_CONTENT_CHARS);
      }
      return entry;
    });
  }
  const issues = Array.isArray(source.issues) ? source.issues.slice(0, MAX_ISSUES_PER_TURN) : [];
  if (issues.length > 0) body.issues = issues;
  if (typeof source.instructions === 'string' && source.instructions.trim() !== '') {
    body.instructions = truncate(source.instructions.trim(), MAX_INSTRUCTIONS_CHARS);
  }
  return body;
}

/* ------------------------------------------------------------------ *
 * 证据目录（只�?attempt 内；不含源码/绝对路径�? * ------------------------------------------------------------------ */

/* ---------------------------------------------------------------------- *
 * 目标页源码（2026-12-14 用户要求：按参考图真改，不是盲写）
 * ---------------------------------------------------------------------- */

/** 目标页的页面四件套（相对候选根）；按「先结构、后样式、再注册、最后逻辑」排，保证上限内优先贴关键文件。 */
const PAGE_FILE_SUFFIXES = Object.freeze(['index.wxml', 'index.wxss', 'index.json', 'index.js']);

/**
 * 给目标页文件补上正文。
 *
 * 之前只发 `{path, bytes}`，模型看不见自己要改的页面，只能猜；它猜不起整页重写，
 * 就退化成「追加 32 行 CSS」——页面看起来和模板一样（2026-12-14 真实踩到）。
 * 这里只读目标页的四件套，按契约上限单文件裁剪、整轮总量封顶；读不到就跳过，绝不编。
 *
 * @param {{attemptDir: string, rootRelative?: string, targetPages?: string[], files?: object[]}} input
 * @returns {object[]} 新的文件清单（不改入参）
 */
function attachTargetPageSources(input) {
  const source = input || {};
  const files = Array.isArray(source.files) ? source.files.map((file) => Object.assign({}, file)) : [];
  if (files.length === 0) return files;
  const pages = Array.isArray(source.targetPages) ? source.targetPages : [];
  if (pages.length === 0) return files;
  const root = path.resolve(source.attemptDir, source.rootRelative || 'candidate');
  const byPath = new Map(files.map((file) => [file.path, file]));
  let total = 0;
  for (const page of pages.slice(0, MAX_TARGET_PAGES)) {
    if (typeof page !== 'string' || page === '') continue;
    for (const suffix of PAGE_FILE_SUFFIXES) {
      const relative = 'pages/' + page + '/' + suffix;
      const absolute = path.join(root, relative);
      // 目标页文件即使不在清单里也要补进来：清单是「宿主看到的目录」，正文是「模型要改的原文」，
      // 两者缺一都会让模型回到盲写（2026-12-14 之前清单按字母序截断，pages/ 常常进不去）。
      let entry = byPath.get(relative);
      let text;
      try {
        text = fs.readFileSync(absolute, 'utf8');
      } catch (error) {
        continue;
      }
      if (typeof text !== 'string' || text === '') continue;
      if (!entry) {
        entry = { path: relative };
        try {
          entry.bytes = fs.statSync(absolute).size;
        } catch (error) {
          /* 字节数只是元数据，读不到就不写 */
        }
        byPath.set(relative, entry);
        files.push(entry);
      }
      const clipped = truncate(text, MAX_FILE_CONTENT_CHARS);
      const size = Array.from(clipped).length;
      // 超总量就整份跳过：宁可少贴一个文件，也不要只贴半截让模型照着残缺代码改。
      if (total + size > MAX_TOTAL_FILE_CONTENT_CHARS) continue;
      entry.content = clipped;
      total += size;
    }
  }
  return files;
}

/**
 * 一轮「改得够不够」的判断（只用于预览模式决定要不要再来一轮）。
 *
 * 结构性 = 动过页面结构（.wxml/.json）或写了 ≥2 个文件。
 * 2026-12-14 真实事故：模型只 patch 了一个 .wxss（+32 行），页面看起来和模板一样，
 * 预览模式下「第一轮成功就收工」直接把这种半成品交给用户，所以这里要再给一轮。
 */
function previewStepSize(proposal, applied) {
  const operations = proposal && Array.isArray(proposal.operations) ? proposal.operations : [];
  const files = applied && Array.isArray(applied.files) ? applied.files : [];
  const touched = files.length > 0 ? files.length : operations.length;
  const touchedMarkup = operations.some((op) => typeof op.path === 'string' && /\.(wxml|json)$/i.test(op.path));
  return { touched, structural: touchedMarkup || touched >= 2 };
}

function resolveEvidenceDir(attemptDir, evidenceDir) {
  if (typeof attemptDir !== 'string' || !path.isAbsolute(attemptDir)) {
    return fail(CODES.INPUT_INVALID, 'attemptDir 必须是绝对路径');
  }
  const base = typeof evidenceDir === 'string' && evidenceDir !== ''
    ? evidenceDir
    : path.join(attemptDir, EVIDENCE_DIR_NAME);
  if (!path.isAbsolute(base)) return fail(CODES.INPUT_INVALID, 'evidenceDir 必须是绝对路径');
  const relative = path.relative(attemptDir, base);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return fail(CODES.INPUT_INVALID, 'evidenceDir 必须位于本次 attempt 目录内');
  }
  return ok({ dir: base, relative: toPosix(relative) });
}

function writeJsonFile(dir, name, value) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n', 'utf8');
    return { ok: true, file: path.join(dir, name) };
  } catch (error) {
    return { ok: false, message: boundedDetail(error) };
  }
}

/**
 * 原文层目录：默认 `<attemptDir>/replay`，只允许落在本次 attempt 内�? * `replayDir: null` 可关闭（测试/诊断用），生产路径（IPC）不传即开启�? */
function resolveReplayDir(attemptDir, replayDir) {
  if (typeof attemptDir !== 'string' || !path.isAbsolute(attemptDir)) {
    return fail(CODES.INPUT_INVALID, 'attemptDir 必须是绝对路径');
  }
  const base = typeof replayDir === 'string' && replayDir !== ''
    ? replayDir
    : path.join(attemptDir, REPLAY_DIR_NAME);
  if (!path.isAbsolute(base)) return fail(CODES.INPUT_INVALID, 'replayDir 必须是绝对路径');
  const relative = path.relative(attemptDir, base);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return fail(CODES.INPUT_INVALID, 'replayDir 必须位于本次 attempt 目录内');
  }
  return ok({ dir: base, relative: toPosix(relative) });
}

/**
 * 原文层落盘：目录 0o700、文�?0o600�? * NTFS �?POSIX 权限位语义有限（ACL 才是权威），因此 chmod �?*尽力而为**�? * 失败不阻断落盘，但一定要真的尝试过（�?docs/frontend-code-edit.md §5.2）�? */
function writePrivateJson(dir, name, value) {
  const file = path.join(dir, name);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch (error) {
      /* NTFS / 只读挂载：尽力而为 */
    }
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch (error) {
      /* NTFS / 只读挂载：尽力而为 */
    }
    return { ok: true, file };
  } catch (error) {
    return { ok: false, message: boundedDetail(error) };
  }
}

/** 只保留契约里允许出现□wire 上的操作字段，正□*原样**保留（这就是原文层的目的）□*/
function rawOperationsOf(proposal) {
  const operations = Array.isArray(proposal && proposal.operations) ? proposal.operations : [];
  return operations.map((operation) => {
    if (!operation || typeof operation !== 'object') return null;
    const entry = {
      op: typeof operation.op === 'string' ? operation.op : null,
      path: typeof operation.path === 'string' ? operation.path : null,
    };
    if (typeof operation.content === 'string') entry.content = operation.content;
    if (typeof operation.unifiedDiff === 'string') entry.unifiedDiff = operation.unifiedDiff;
    return entry;
  }).filter((entry) => entry !== null);
}

/** 原文层用的提案快照：正文原样 + 其余元数据，写入前做一□JSON 克隆（避免后续被改写）□*/
function rawProposalOf(proposal) {
  if (!proposal || typeof proposal !== 'object') return null;
  const raw = {
    contractVersion: proposal.contractVersion === undefined ? null : proposal.contractVersion,
    requestId: typeof proposal.requestId === 'string' ? proposal.requestId : null,
    baseTurn: Number.isInteger(proposal.baseTurn) ? proposal.baseTurn : null,
    operations: rawOperationsOf(proposal),
    summary: typeof proposal.summary === 'string' ? proposal.summary : null,
    expectedChecks: Array.isArray(proposal.expectedChecks)
      ? proposal.expectedChecks.filter((item) => typeof item === 'string')
      : [],
  };
  try {
    return JSON.parse(JSON.stringify(raw));
  } catch (error) {
    return null;
  }
}

function normalizeChecks(checks) {
  const out = [];
  for (const item of Array.isArray(checks) ? checks : []) {
    if (!item || typeof item !== 'object') continue;
    const entry = {
      id: sanitizeText(item.id, 60),
      status: normalizeStatus(item.status === 'pass' ? STATUS.PASS
        : item.status === 'fail' ? STATUS.FAIL
          : item.status === 'not_run' ? STATUS.NOT_RUN
            : item.status),
      message: sanitizeText(item.message, 200),
    };
    if (!entry.id) continue;
    out.push(entry);
    if (out.length >= MAX_CHECKS_IN_EVIDENCE) break;
  }
  return out;
}

function normalizeScreenshots(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue;
    const shotPath = typeof item.path === 'string' ? toPosix(item.path) : '';
    // 只接受相对路径；绝对路径不外泄（回滚/截图归属�?verify 自己保证）�?
    if (!shotPath || path.isAbsolute(shotPath) || shotPath.startsWith('..')) continue;
    out.push({
      label: sanitizeText(item.label, 40),
      path: truncate(shotPath, 160),
      bytes: Number.isInteger(item.bytes) ? item.bytes : 0,
    });
    if (out.length >= MAX_SCREENSHOTS_IN_EVIDENCE) break;
  }
  return out;
}

function countsOf(list) {
  const counts = { total: 0, PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: 0 };
  for (const item of Array.isArray(list) ? list : []) {
    counts.total += 1;
    counts[normalizeStatus(item && item.status)] += 1;
  }
  return counts;
}

/* ------------------------------------------------------------------ *
 * 默认投影刷新：候选正文改了，overlay 里的副本必须跟着重建
 * ------------------------------------------------------------------ */

const MAX_PROJECTION_BYTES = 2 * 1024 * 1024;

function readCandidateFiles(root) {
  const listed = require('./code-edit.cjs').listTree(root);
  if (!listed.ok) return fail(CODES.INPUT_INVALID, '候选树不可读：' + boundedDetail(listed.message || listed.code));
  const files = new Map();
  let total = 0;
  for (const relative of listed.files) {
    let buffer;
    try {
      buffer = fs.readFileSync(path.join(root, relative));
    } catch (error) {
    return fail(CODES.INPUT_INVALID, '候选文件不可读：' + toPosix(relative));
    }
    total += buffer.length;
    if (total > MAX_PROJECTION_BYTES) {
    return fail(CODES.INPUT_INVALID, '候选正文合计超过投影上限 ' + MAX_PROJECTION_BYTES + ' 字节');
    }
    files.set(relative, buffer);
  }
  if (files.size === 0) return fail(CODES.INPUT_INVALID, '候选树为空，无法重建 overlay 投影');
  return ok({ files });
}

/**
 * 默认投影刷新（生产路径）。
 *
 * 2026-12-07 改法（code-edit 链路不再借用 DSL 的资产打包器）：
 * 旧实现把候选整棵树交给 `registry-overlay.cjs` 打包成 frontend-pack 资产，
 * 而那套要求候选里必须有 `manifest.json` 与 `preview/` 四态 JSON —— 那是 DSL
 * 渲染器的产物（`render.cjs` 生成）。DSL 下线后本链路从 Base 骨架直接物化，
 * 根本没有这两个文件，于是每轮投影必然失败：
 *   `CODE_LOOP_PROJECTION_FAILED` / 「候选资产必须包含 manifest.json」
 * 而且 Composer 侧（`scripts/composer/registry.cjs`）读 manifest 后还会施加
 * DSL 时代的 7 道内容闸（禁 script/import、禁新增组件、禁改绑组件路径…），
 * 那正是「限制模型表达形式」的遗留，与本链路「AI 自己写完整小程序代码」相悖。
 *
 * 现在改为：候选本身就是一棵**完整可运行的小程序工程**（app.json + pages/ +
 * components/ + services/ + domain/ 全在），overlay 就是它的逐字节副本。
 * 返回形状与旧实现完全一致（overlayDir / overlayRegistryRoot / assetRoots /
 * integrity），调用方与 dry-run 的硬闸（`overlayRegistryRoot` 必须等于
 * `overlayDir`）都不用改。
 *
 * 仍然 fail-closed 的两条：候选必须含 `app.json`、必须含 `pages/` 目录 ——
 * 没有它们就谈不上「小程序工程」，不在这里替调用方猜。
 */
function defaultReproject(input) {
  const source = input || {};
  const attemptDir = source.attemptDir;
  const round = source.round;
  if (typeof attemptDir !== 'string' || !path.isAbsolute(attemptDir)) {
    return fail(CODES.INPUT_INVALID, 'attemptDir 必须是绝对路径');
  }
  const candidate = source.candidate;
  if (!candidate || typeof candidate.id !== 'string' || typeof candidate.version !== 'string') {
    return fail(CODES.INPUT_INVALID, '缺少候选身份（id/version），无法重建 overlay 投影');
  }
  const read = readCandidateFiles(path.join(attemptDir, 'candidate'));
  if (!read.ok) return read;

  // fail-closed：候选必须真的是一棵小程序工程，否则 dry-run/微信验证无从谈起。
  if (!read.files.has('app.json')) {
    return fail(CODES.PROJECTION_FAILED, '候选缺少 app.json，不是可运行的小程序工程');
  }
  let hasPagesDir = false;
  for (const relative of read.files.keys()) {
    if (relative.startsWith('pages/')) { hasPagesDir = true; break; }
  }
  if (!hasPagesDir) {
    return fail(CODES.PROJECTION_FAILED, '候选缺少 pages/ 目录，没有可验证的页面');
  }

  const overlayDir = path.join(attemptDir, 'code-edit-overlays', 'overlay-' + round);
  // 必须先清空：同一个 attempt 重跑同一轮时 overlay 已存在，残留的旧文件会让
  // dry-run/微信验证对着「上一轮的副本 + 本轮新文件」混合体，得到不可信的结论。
  try {
    fs.rmSync(overlayDir, { recursive: true, force: true });
    fs.mkdirSync(overlayDir, { recursive: true });
  } catch (error) {
    return fail(CODES.PROJECTION_FAILED, 'overlay 目录重建失败：' + boundedDetail(error));
  }

  for (const [relative, buffer] of read.files) {
    const target = path.join(overlayDir, relative);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buffer);
    } catch (error) {
      return fail(CODES.PROJECTION_FAILED, 'overlay 投影落盘失败：' + toPosix(relative));
    }
  }

  // integrity 仍要给：它让「投影与候选是否一致」可校验（t44 的重放器靠它自证没被改写）。
  // 对整棵树做确定性摘要：路径排序 + 逐文件 sha256，这样同一棵树两次投影得到同一值。
  // 注意 digest.sha256 返回值已带 `sha256:` 前缀，不要再加一层。
  const treeDigest = [];
  for (const relative of [...read.files.keys()].sort()) {
    treeDigest.push(relative + ':' + digest.sha256(read.files.get(relative)));
  }
  const integrity = digest.sha256(treeDigest.join('\n'));
  return ok({
    overlayDir,
    overlayRegistryRoot: overlayDir,
    assetRoots: [overlayDir],
    integrity: typeof integrity === 'string' && integrity.startsWith('sha256:') ? integrity : 'sha256:' + integrity,
  });
}

/* ------------------------------------------------------------------ *
 * 默认依赖（生产路径；测试全部注入 mock�? * ------------------------------------------------------------------ */

/** 默认落盘执行器：`code-edit.cjs` 的沙箱（全或□+ 写前快照）□*/
function defaultApplyEdit(input) {
  return require('./code-edit.cjs').applyProposal(input);
}

/** 默认回滚：`code-edit.cjs` 的字节级 rollback（复□sha256）□*/
function defaultRollback(input) {
  return require('./code-edit.cjs').rollback({ attemptDir: input.attemptDir, snapshot: input.snapshot });
}

/** 默认文件清单：只读路径与字节数（不读正文、不落正文）□*/
/**
 * 候选清单排序（2026-12-14）：目标页文件优先。
 *
 * 之前 `listTree` 出来的清单按字母序直接截断到 32 个，而 `components/` 排在 `pages/` 前面，
 * 结果目标页 `pages/home/*` 根本没进清单——模型连自己的页面文件名都没见过，只能盲改。
 * 现在：带正文的排最前（宿主已确认要改），其次目标页目录，最后其它文件（顺序保持稳定）。
 */
function prioritizeCandidateFiles(files, targetPages) {
  const list = Array.isArray(files) ? files : [];
  const prefixes = (Array.isArray(targetPages) ? targetPages : [])
    .filter((page) => typeof page === 'string' && page !== '')
    .map((page) => 'pages/' + page + '/');
  const rankOf = (file) => {
    if (file && typeof file.content === 'string' && file.content !== '') return 0;
    const relative = file && typeof file.path === 'string' ? file.path : '';
    if (prefixes.some((prefix) => relative.startsWith(prefix))) return 1;
    return 2;
  };
  return list
    .map((file, index) => ({ file, index, rank: rankOf(file) }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map((entry) => entry.file);
}

function defaultListCandidateFiles(input) {
  const root = path.resolve(input.attemptDir, input.rootRelative || 'candidate');
  const listed = require('./code-edit.cjs').listTree(root);
  if (!listed.ok) return fail(CODES.INPUT_INVALID, '候选文件清单不可用：' + boundedDetail(listed.message || listed.code));
  const files = [];
  for (const relative of listed.files) {
    if (!SOURCE_EXTENSION_PATTERN.test(relative)) continue;
    let bytes = 0;
    try {
      bytes = fs.statSync(path.join(root, relative)).size;
    } catch (error) {
      bytes = 0;
    }
    files.push({ path: toPosix(relative), bytes });
  }
  // 先排好再截断：目标页文件必须进清单，否则模型看不见自己要改的页面（2026-12-14）。
  return ok({ files: prioritizeCandidateFiles(files, input.targetPages).slice(0, MAX_CANDIDATE_FILES) });
}

/* ------------------------------------------------------------------ *
 * 默认可观察项对照（代码模式：对照提案 expectedChecks + 真实运行时证据）
 * ------------------------------------------------------------------ */

/**
 * 代码模式没有 DSL Draft，因�?*不能**复用 `compare.cjs`（它�?Draft 逐节点对照）�? * 这里只做「提案自己声明的可观察项」与「真实证据」的对照�? * - 每条 `expectedChecks` 必须�?dry-run 检查里有明�?PASS 结论�? * - 微信运行时必须真的产出截图（没有截图 = 没有可观察证据，如实 NOT_RUN）�? * 任何一条没结论 �?`ok:false` 并给出可回灌的结构化 issue�? */
function defaultCompare(input) {
  const source = input || {};
  const proposal = source.proposal;
  const dry = source.dryRun;
  const verified = source.verify;
  const expected = (Array.isArray(proposal && proposal.expectedChecks) ? proposal.expectedChecks : [])
    .filter((id) => typeof id === 'string' && CHECK_ID_PATTERN.test(id))
    .slice(0, MAX_EXPECTED_CHECKS);
  const dryChecks = Array.isArray(dry && dry.checks) ? dry.checks : [];
  const checks = [];
  const issues = [];
  for (const id of expected) {
    const matched = dryChecks.find((entry) => entry && typeof entry.id === 'string'
      && (entry.id === id || entry.id.endsWith(id)));
    const passed = Boolean(matched) && normalizeStatus(
      matched.status === 'pass' ? STATUS.PASS : matched.status === 'fail' ? STATUS.FAIL : matched.status,
    ) === STATUS.PASS;
    checks.push({
      id: 'expected:' + id,
      status: passed ? STATUS.PASS : STATUS.NOT_RUN,
      message: passed ? '提案声明的可观察项在本地检查里通过' : '提案声明的可观察项没有取得通过结论',
    });
    if (!passed) {
      issues.push({
        code: CODES.EXPECTED_CHECK_MISSING,
        message: '可观察项未取得结论：' + id,
      });
    }
  }
  const screenshots = verified && verified.artifacts && Array.isArray(verified.artifacts.screenshots)
    ? verified.artifacts.screenshots
    : [];
  checks.push({
    id: 'runtime-screenshots',
    status: screenshots.length > 0 ? STATUS.PASS : STATUS.NOT_RUN,
      message: '微信运行时截图 ' + screenshots.length + ' 张',
  });
  if (screenshots.length === 0) {
    issues.push({
      code: CODES.RUNTIME_SCREENSHOT_MISSING,
      message: '微信运行时没有截图证据，不能判定可观察项达标',
    });
  }
  return {
    ok: issues.length === 0,
    checks,
    issues,
    counts: {
      total: checks.length,
      pass: checks.filter((entry) => entry.status === STATUS.PASS).length,
      notRun: checks.filter((entry) => entry.status === STATUS.NOT_RUN).length,
    },
    summary: expected.length === 0
      ? '提案没有声明 expectedChecks；只核对运行时截图证据'
      : '可观察项 ' + checks.length + ' 项：通过 '
        + checks.filter((entry) => entry.status === STATUS.PASS).length + ' 项',
  };
}

/* ------------------------------------------------------------------ *
 * 主流�? * ------------------------------------------------------------------ */

function baseResult(status, code, summary, extra) {
  return Object.assign({
    ok: status === STATUS.PASS,
    status,
    code,
    summary: truncate(summary, 300),
    rounds: 0,
    turns: 0,
    issues: [],
    evidence: null,
    rollback: null,
  }, extra || {});
}

/**
 * 跑一次「编辑—验证」循环�? *
 * @param {object} options
 * @param {string} [options.attemptDir]   已有可编译起�?attempt 目录（绝对路径）�? *                                        �?`options.start` 二选一
 * @param {() => Promise<object>} [options.start]  起点物化（materializeCandidate）：
 *                                        返回 `{ok, attemptDir, attempt}`
 * @param {(request:object, ctx:object) => Promise<object>} options.transport
 *        code-turn 传输：成�?`{ok:true, proposal}`；失�?`{ok:false, code}`（端点级错误码）
 * @param {(input:object) => Promise<object>} [options.applyEdit]  默认 = code-edit 沙箱
 * @param {(input:object) => Promise<object>} options.dryRun         候�?dry-run
 * @param {(input:object) => Promise<object>} options.verify         真实微信验证
 * @param {(input:object) => Promise<object>|object} options.compare 可观察项对照
 * @param {(input:object) => Promise<object>} [options.rollback]     默认 = code-edit rollback
 * @param {(input:object) => object} [options.listFiles]             当前文件清单
 * @param {string[]} [options.targetPages]                          目标�?id（≤8�? * @param {Array<object>} [options.images]                          参考图（恰�?1 张，可选）
 * @param {string} [options.instructions]                           用户补充要求（≤500 字）
 * @param {number} [options.maxRounds]                              默认 3、硬上限 5
 * @param {number} [options.wallClockMs]                            默认 10 分钟
 * @param {string} [options.evidenceDir]                            默认 <attemptDir>/code-loop
 * @param {object} [options.signal]                                 取消信号
 * @param {() => number} [options.now]                              时钟注入（测试）
 * @param {(requestId:string, round:number) => string} [options.requestIdFactory]
 * @param {(event:object) => void} [options.onEvent]                进度回调（不含源码）
 */
async function runCodeLoop(options) {
  const opts = options || {};
  const signal = opts.signal;
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const emit = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
  const startedAt = Number(clock());

  const roundsCheck = resolveRounds(opts.maxRounds);
  if (!roundsCheck.ok) return baseResult(STATUS.NOT_RUN, roundsCheck.code, roundsCheck.message);
  const wallClockCheck = resolveWallClock(opts.wallClockMs);
  if (!wallClockCheck.ok) return baseResult(STATUS.NOT_RUN, wallClockCheck.code, wallClockCheck.message);
  const maxRounds = roundsCheck.rounds;
  const wallClockMs = wallClockCheck.wallClockMs;

  for (const name of ['transport', 'dryRun', 'verify']) {
    if (typeof opts[name] !== 'function') {
    return baseResult(STATUS.NOT_RUN, CODES.CONFIG_INVALID, '缺少依赖实现：' + name);
    }
  }
  const deps = {
    transport: opts.transport,
    dryRun: opts.dryRun,
    verify: opts.verify,
    compare: typeof opts.compare === 'function' ? opts.compare : defaultCompare,
    applyEdit: typeof opts.applyEdit === 'function' ? opts.applyEdit : defaultApplyEdit,
    reproject: typeof opts.reproject === 'function' ? opts.reproject : defaultReproject,
    rollback: typeof opts.rollback === 'function' ? opts.rollback : defaultRollback,
    listFiles: typeof opts.listFiles === 'function' ? opts.listFiles : defaultListCandidateFiles,
  };

  // ---- 起点：可直接�?attemptDir，或注入 start（materialize）现物化一�?----
  let attemptDir = typeof opts.attemptDir === 'string' ? opts.attemptDir : null;
  let attempt = Number.isInteger(opts.attempt) ? opts.attempt : null;
  if (!attemptDir) {
    if (typeof opts.start !== 'function') {
    return baseResult(STATUS.NOT_RUN, CODES.INPUT_INVALID, '必须提供 attemptDir 或 start 物化入口');
    }
    emit({ stage: 'start' });
    let started;
    try {
      started = await opts.start({ signal });
    } catch (error) {
    return baseResult(STATUS.NOT_RUN, CODES.INPUT_INVALID, '起点物化异常：' + boundedDetail(error));
    }
    if (!started || started.ok !== true || typeof started.attemptDir !== 'string') {
      return baseResult(
        STATUS.NOT_RUN,
        CODES.INPUT_INVALID,
      '起点物化失败：' + sanitizeText((started && (started.message || started.code)) || 'UNKNOWN'),
      );
    }
    attemptDir = started.attemptDir;
    attempt = Number.isInteger(started.attempt) ? started.attempt : null;
  }
  if (!path.isAbsolute(attemptDir)) {
    return baseResult(STATUS.NOT_RUN, CODES.INPUT_INVALID, 'attemptDir 必须是绝对路径');
  }
  const evidenceResolved = resolveEvidenceDir(attemptDir, opts.evidenceDir);
  if (!evidenceResolved.ok) {
    return baseResult(STATUS.NOT_RUN, evidenceResolved.code, evidenceResolved.message);
  }
  const evidenceDir = evidenceResolved.dir;
  const evidenceCreated = writeJsonFile(evidenceDir, '.keep', { schemaVersion: EVIDENCE_SCHEMA_VERSION });
  if (!evidenceCreated.ok) {
    return baseResult(STATUS.NOT_RUN, CODES.EVIDENCE_FAILED, '证据目录不可写：' + evidenceCreated.message);
  }
  // 原文层：`replayDir: null` 显式关闭，其余情况一律开启（用户已同意，见常量注释）�?
  const replayResolved = opts.replayDir === null
    ? ok({ dir: null, relative: null })
    : resolveReplayDir(attemptDir, opts.replayDir);
  if (!replayResolved.ok) {
    return baseResult(STATUS.NOT_RUN, replayResolved.code, replayResolved.message);
  }
  const replayDir = replayResolved.dir;
  if (replayDir) {
    const replayCreated = writePrivateJson(replayDir, '.keep', { schemaVersion: REPLAY_SCHEMA_VERSION });
    if (!replayCreated.ok) {
    return baseResult(STATUS.NOT_RUN, CODES.EVIDENCE_FAILED, '原文层目录不可写：' + replayCreated.message);
    }
  }

  const targetPages = (Array.isArray(opts.targetPages) ? opts.targetPages : [])
    .filter((page) => typeof page === 'string' && page !== '')
    .slice(0, MAX_TARGET_PAGES);
  const images = Array.isArray(opts.images) && opts.images.length === 1 ? [opts.images[0]] : [];
  const instructions = typeof opts.instructions === 'string' && opts.instructions.trim() !== ''
    ? opts.instructions.trim()
    // 预览模式（用户先看结果）不给空要求：空要求会被模型读成「只做最小改动」。
    : (opts.previewOnly === true ? DEFAULT_PREVIEW_INSTRUCTIONS : '');
  // 本轮实际下发的补充要求：预览模式决定「再来一轮」时会换成更明确的重做要求（见 PREVIEW_CONTINUE_NUDGE）。
  let roundInstructions = instructions;
  const requestIdFor = typeof opts.requestIdFactory === 'function'
    ? opts.requestIdFactory
    : (round) => {
      const stamp = Number(clock()).toString(36).replace(/[^a-z0-9]/gi, '');
      const candidate = 'fr-loop-' + stamp + '-r' + round;
      return REQUEST_ID_PATTERN.test(candidate) ? candidate : 'fr-loop-r' + round;
    };

  const rounds = [];
  let roundsDone = 0;
  let turns = 0;
    let lastApplied = null; // 最近一次**真正写入**的快照（终态非 PASS 时回滚到它）
  let previousIssues = [];
  let consecutiveTruncations = 0;
  let consecutiveRejections = 0;
  let lastRuntimeStatus = STATUS.NOT_RUN;

  // 整次运行不变的「对齐用标量」：每轮都写�?round.json，失败轮也一样�?
  const runImageDigest = imageDigestOf(images.length === 1 ? images[0] : null);
  const runInstructionsDigest = instructionsDigestOf(instructions);
  const runCapabilitiesSha256Local = capabilitiesSha256Local(opts);

  const evidenceSummary = () => ({
    dir: evidenceDir,
    relative: evidenceResolved.relative,
    file: EVIDENCE_FILE,
    rounds: rounds.map((item) => ({
      round: item.round,
      relative: item.relative,
      turn: item.turn,
    })),
  });

  // 原文层当前轮的捕获状态（H10）：request/proposal 原样，图片只�?imageDigest�?
  let captureRound = null;
  const writeCapture = (record) => {
    if (!replayDir || !captureRound) return;
    const payload = {
      schemaVersion: REPLAY_SCHEMA_VERSION,
      round: record.round,
      turn: record.turn,
      attempt,
      generatedAt: record.generatedAt,
      candidate: captureRound.candidate,
      // 本轮输入（模型那一步的输入）：instructions 原样、targetPages 原样�?      // candidateFiles 只有 path/digest/bytes、参考图只有 imageDigest（绝不写 base64）�?
      request: captureRound.request,
      // 完整提案正文（op/path/content/unifiedDiff 原样）：这是「重放」唯一需要固定的东西�?
      proposal: captureRound.proposal,
      proposalDigest: record.proposalDigest === undefined ? null : record.proposalDigest,
      imageDigest: record.imageDigest === undefined ? null : record.imageDigest,
      instructionsDigest: record.instructionsDigest === undefined ? null : record.instructionsDigest,
      capabilitiesSha256Local: record.capabilitiesSha256Local === undefined ? null : record.capabilitiesSha256Local,
      status: record.status,
      // 本步结果�?round.json 同节奏刷新：失败轮也留在盘上（回滚只�?candidate/，不碰这里）�?
      steps: {
        apply: record.apply,
        projection: record.projection,
        dryRun: record.dryRun,
        verify: record.verify,
        observable: record.observable,
      },
    };
    const written = writePrivateJson(replayDir, 'round-' + record.round + '.json', payload);
    if (!written.ok) captureRound.error = written.message;
  };

  const writeRound = (record) => {
    const dir = path.join(evidenceDir, ROUND_DIR_PREFIX + record.round);
    const relative = toPosix(path.relative(attemptDir, dir));
    const written = writeJsonFile(dir, 'round.json', record);
    writeCapture(record);
    return Object.assign({ relative }, written);
  };

  /**
   * 收尾必落盘（H12）：**每一轮结束时都必须经过它**�?   *
   * 之前各失败分支只�?`record.status` 写进内存�?`return finalize(...)` / `continue`�?   * 于是 `round-N/round.json` 的顶�?status 停在 `NOT_RUN`，而这一轮实际是 `FAIL` —�?   * 逐轮证据会撒谎，而失败轮恰恰是最需要拿它当第一手证据的那一轮�?   *
   * 统一出口保证：落盘的状�?= 这一轮真实的终态（PASS / FAIL / BLOCKED / NOT_RUN），
   * 并且以后新增分支只要走它就不可能再漏写。它**不改判定**：状态由调用点决定，
   * 本函数只负责「写下去」并返回落盘的状态�?   */
  const finishRound = (record, status) => {
    record.status = normalizeStatus(status);
    writeRound(record);
    return record.status;
  };

  const finalize = async (status, code, summary, extra) => {
    const normalizedStatus = normalizeStatus(status);
    let rollbackInfo = null;
    // 预览模式（2026-12-07 用户要求先看结果）：补丁必须留着给用户看，
    // 所以**不回滚**。这与「非 PASS 一律回滚」的默认规则相反，因此必须显式区分 ——
    // 其它任何非 PASS 终态仍然回滚，避免把坏候选留在盘上被误用。
    // 生产 IPC 始终传 previewOnly=true；旧重放夹具仍可显式跑历史验证分支。
    const keepApplied = opts.previewOnly === true && normalizedStatus === STATUS.NOT_RUN;
    if (normalizedStatus !== STATUS.PASS && lastApplied && !keepApplied) {
      const target = lastApplied;
      lastApplied = null;
      try {
        const rolled = await deps.rollback({ attemptDir, snapshot: target.snapshot, round: target.round, signal });
        rollbackInfo = rolled && rolled.ok
          ? {
            ok: true,
            round: target.round,
            snapshotId: target.snapshot && target.snapshot.id ? target.snapshot.id : null,
            restored: Array.isArray(rolled.restored) ? rolled.restored.length : 0,
            removed: Array.isArray(rolled.removed) ? rolled.removed.length : 0,
          }
          : {
            ok: false,
            round: target.round,
            snapshotId: target.snapshot && target.snapshot.id ? target.snapshot.id : null,
            code: rolled && rolled.code ? String(rolled.code) : CODES.ROLLBACK_FAILED,
            message: sanitizeText(rolled && rolled.message ? rolled.message : '回滚失败'),
          };
      } catch (error) {
        rollbackInfo = {
          ok: false,
          round: target.round,
          snapshotId: target.snapshot && target.snapshot.id ? target.snapshot.id : null,
          code: CODES.ROLLBACK_FAILED,
          message: sanitizeText(boundedDetail(error)),
        };
      }
      if (!rollbackInfo.ok) {
        code = CODES.ROLLBACK_FAILED;
        summary = '回滚失败（可能存在部分写入，需人工核对）：' + summary;
      }
    }
    const result = baseResult(normalizedStatus, code, summary, Object.assign({
      attempt,
      attemptDir,
      rounds: roundsDone,
      turns,
      evidence: evidenceSummary(),
      rollback: rollbackInfo,
    }, extra || {}));
    if (normalizedStatus !== STATUS.PASS && normalizedStatus !== STATUS.FAIL) {
      result.notRunReason = sanitizeText(summary);
    }
    const finalRecord = {
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      generatedAt: new Date(Number(clock())).toISOString(),
      contractVersion: CONTRACT_VERSION,
      proposalSchemaVersion: PROPOSAL_SCHEMA_VERSION,
      attempt,
      status: result.status,
      code: result.code,
      summary: result.summary,
      // 微信运行时没�?PASS 时，证据必须同时写明 NOT_RUN，避�?部分"被读�?通过"�?
      runtimeStatus: lastRuntimeStatus,
      runtimeNote: normalizedStatus === STATUS.PASS
        ? null
        : (opts.previewOnly === true
          ? 'NOT_RUN：未运行微信实时验收，验收由用户自行完成'
          : 'NOT_RUN：微信运行时未取得 PASS，本次不得视为验收通过'),
      rounds: roundsDone,
      turns,
      maxRounds,
      wallClockMs,
      issues: result.issues,
      rollback: rollbackInfo,
      roundEvidence: evidenceSummary().rounds,
      // 原文层位置（相对路径）：诊断/过程卡可以据此指�?replay/round-<n>.json�?
      replay: replayResolved.dir
        ? {
          relative: replayResolved.relative,
          schemaVersion: REPLAY_SCHEMA_VERSION,
          rounds: roundsDone,
        }
        : null,
    };
    const written = writeJsonFile(evidenceDir, EVIDENCE_FILE, finalRecord);
    if (written.ok) result.evidence.file = toPosix(path.relative(attemptDir, written.file));
    emit({ stage: 'done', status: result.status, code: result.code, rounds: roundsDone });
    return result;
  };

  emit({ stage: 'run', maxRounds });
  for (let round = 1; round <= maxRounds; round += 1) {
    if (isCancelled(signal)) {
      return finalize(STATUS.NOT_RUN, CODES.CANCELLED, '编辑—验证循环被取消（第 ' + round + ' 轮开始前）');
    }
    if (Number(clock()) - startedAt > wallClockMs) {
      return finalize(STATUS.NOT_RUN, CODES.WALL_CLOCK_EXCEEDED, '编辑—验证循环超出墙钟上限（' + wallClockMs + 'ms）');
    }

    roundsDone = round;
    const record = {
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      round,
      turn: round,
      generatedAt: new Date(Number(clock())).toISOString(),
      request: { issues: previousIssues.map((issue) => ({ code: issue.code, path: issue.path || null })).slice(0, MAX_ISSUES_PER_TURN) },
      // 对齐用标量（H9）：只有摘要，没有正�?参考图/提示词原文；失败轮与回滚后同样保留�?
      proposalDigest: null,
      imageDigest: runImageDigest,
      instructionsDigest: instructionsDigestOf(roundInstructions),
      capabilitiesSha256Local: runCapabilitiesSha256Local,
      proposal: null,
      apply: null,
      dryRun: null,
      verify: null,
      observable: null,
      status: STATUS.NOT_RUN,
    };
    emit({ stage: 'round', round, maxRounds });

    // ---- 1) code-turn：服务端只出有界补丁提案 ----
    const listed = deps.listFiles({ attemptDir, round, rootRelative: opts.rootRelative, targetPages });
    const candidateFiles = attachTargetPageSources({
      attemptDir,
      rootRelative: opts.rootRelative,
      targetPages,
      files: listed && listed.ok && Array.isArray(listed.files) ? listed.files : [],
    });
    const request = buildTurnRequest({
      round,
      requestId: requestIdFor(round),
      targetPages,
      images,
      candidateFiles,
      issues: previousIssues,
      instructions: roundInstructions,
    });
    record.request = Object.assign({}, record.request, {
      requestId: request.requestId,
      bytes: byteLength(JSON.stringify(request)),
      candidateFiles: candidateFiles.length,
      images: images.length,
      targetPages: targetPages.length,
    });
      // 原文层的本轮输入：instructions 原样（发送形态）、targetPages 原样；
      // candidateFiles 也是实际下发的形态（含目标页 content，2026-12-14 起）、参考图只留 imageDigest。
      captureRound = {
      candidate: {
        id: opts.candidate && typeof opts.candidate.id === 'string' ? opts.candidate.id : null,
        version: opts.candidate && typeof opts.candidate.version === 'string' ? opts.candidate.version : null,
      },
      request: {
        requestId: request.requestId,
        turn: round,
        targetPages: Array.isArray(request.targetPages) ? request.targetPages.slice() : [],
        // wire 上的 issues（含 message 全文）原样保留：这是模型那一步的输入，重放时只用来对照�?
        issues: Array.isArray(request.issues) ? JSON.parse(JSON.stringify(request.issues)) : [],
        instructions: typeof request.instructions === 'string' ? request.instructions : null,
        images: runImageDigest ? [runImageDigest] : [],
        candidateFiles: Array.isArray(request.candidateFiles) ? JSON.parse(JSON.stringify(request.candidateFiles)) : [],
      },
      proposal: null,
    };
    writeRound(record);

    turns = round;
    let response;
    try {
      response = await deps.transport(request, { round, signal, attemptDir });
    } catch (error) {
      if (isCancelled(signal)) {
        finishRound(record, STATUS.NOT_RUN);
      return finalize(STATUS.NOT_RUN, CODES.CANCELLED, '编辑—验证循环在 code-turn 期间被取消');
      }
      finishRound(record, STATUS.BLOCKED);
      return finalize(
        STATUS.BLOCKED,
        CODES.TRANSPORT_FAILED,
        '第 ' + round + ' 轮无法取得补丁提案（传输层失败）：' + boundedDetail(error),
      );
    }
    if (isCancelled(signal)) {
      finishRound(record, STATUS.NOT_RUN);
      return finalize(STATUS.NOT_RUN, CODES.CANCELLED, '编辑—验证循环在 code-turn 之后被取消（响应丢弃）');
    }
    if (!response || response.ok !== true) {
      const failureCode = response && typeof response.code === 'string' ? response.code : null;
      const kind = classifyTurnFailure(failureCode);
      record.turnFailure = {
        kind,
        code: failureCode ? truncate(failureCode, 60) : null,
        // 证据里只留服务端错误�?code + requestId + turn（不�?prompt、正文或上游 message）�?
        requestId: request.requestId,
        turn: round,
      };
      // 本轮真实终态是 FAIL（拿不到可用提案）：统一收尾落盘后再决定退出还是下一轮。
      finishRound(record, STATUS.FAIL);

      if (kind === TURN_FAILURE_KIND.ABORTED) {
      return finalize(STATUS.NOT_RUN, CODES.CANCELLED, '第 ' + round + ' 轮被服务端标记为已中止');
      }
      if (kind === TURN_FAILURE_KIND.UNAVAILABLE) {
        return finalize(
          STATUS.BLOCKED,
          TURN_ERROR_CODES.MODEL_UNAVAILABLE,
        '第 ' + round + ' 轮模型服务不可用，本次没有可验证的补丁',
        );
      }
      if (kind === TURN_FAILURE_KIND.REQUEST_INVALID) {
        return finalize(
          STATUS.FAIL,
          CODES.REQUEST_REJECTED,
        '第 ' + round + ' 轮请求被服务端拒绝（本地编排缺陷）：' + (failureCode || 'UNKNOWN'),
          { issues: [] },
        );
      }
      if (kind === TURN_FAILURE_KIND.TRUNCATED || kind === TURN_FAILURE_KIND.TIME_LIMIT) {
        // 截断/超时不重试同一提案：直接进下一轮并计入轮次；连续两轮截断视为失败并回滚。
        consecutiveTruncations += 1;
        previousIssues = sanitizeIssues([
          { code: failureCode || TURN_ERROR_CODES.MODEL_TRUNCATED, message: '上一轮补丁提案被截断，请拆更小的补丁' },
        ]).issues;
        if (consecutiveTruncations >= 2) {
          return finalize(
            STATUS.FAIL,
            CODES.TURN_TRUNCATED,
        '连续 ' + consecutiveTruncations + ' 轮补丁提案被截断，已回滚到上一轮快照',
            { issues: previousIssues },
          );
        }
        if (round >= maxRounds) {
          return finalize(
            STATUS.FAIL,
            CODES.ROUNDS_EXHAUSTED,
        '已用完 ' + maxRounds + ' 轮仍未拿到完整补丁提案',
            { issues: previousIssues },
          );
        }
        continue;
      }
      if (kind === TURN_FAILURE_KIND.PROPOSAL_INVALID) {
        // 422 = 本轮没有可用补丁（模型信息不足时也会以空提案被拒）。
        // 计一次失败轮次、把 code/摘要回灌下一轮；连续两轮 422 直接 FAIL（不是 BLOCKED）。
        consecutiveRejections += 1;
        const rejectionMessage = typeof response.message === 'string' && response.message !== ''
          ? sanitizeText(response.message, 160)
        : '服务端拒绝了本轮补丁提案（信息不足或提案非法）';
        previousIssues = sanitizeIssues([{ code: failureCode, message: rejectionMessage }]).issues;
        if (consecutiveRejections >= 2) {
          return finalize(
            STATUS.FAIL,
            CODES.TURN_REJECTED,
        '连续 ' + consecutiveRejections + ' 轮补丁提案被服务端拒绝（' + failureCode + '），已回滚到上一轮快照',
            { issues: previousIssues },
          );
        }
        if (round >= maxRounds) {
          return finalize(
            STATUS.FAIL,
            CODES.ROUNDS_EXHAUSTED,
        '已用完 ' + maxRounds + ' 轮：提案始终未通过契约校验',
            { issues: previousIssues },
          );
        }
        continue;
      }
      return finalize(
        STATUS.BLOCKED,
        CODES.TRANSPORT_FAILED,
        '第 ' + round + ' 轮返回了无法归类的失败：' + (failureCode || 'UNKNOWN'),
      );
    }
    consecutiveTruncations = 0;
    consecutiveRejections = 0;

    const proposal = response.proposal;
    if (!proposal || typeof proposal !== 'object') {
      finishRound(record, STATUS.BLOCKED);
      return finalize(STATUS.BLOCKED, CODES.TRANSPORT_FAILED, '第 ' + round + ' 轮响应缺少补丁提案');
    }
    // 摘要与逐操作 sha256 在**应用之前**就落盘：即使本轮随后失败并被回滚，
    // 「最需要重放对齐的那一轮」仍然留下可比的指纹（正文本来就没落过盘）。
    record.proposalDigest = canonicalDigestOf(proposal);
    record.proposal = summarizeOperations(proposal);
    // 原文层：完整提案正文（op/path/content/unifiedDiff 原样）在这里固定下来；之后
    // apply 失败 / dryRun 失败 / 回滚都不会删掉它（replay/ 只增不减，见 docs §5.2）。
    if (captureRound) captureRound.proposal = rawProposalOf(proposal);
    writeRound(record);

    // ---- 2) code-edit 沙箱应用（全或无 + 写前快照�?----
    emit({ stage: 'apply', round });
    let applied;
    try {
      applied = await deps.applyEdit({
        proposal,
        attemptDir,
        round,
        signal,
        userDataDir: opts.userDataDir,
        allowlistFile: opts.allowlistFile,
        urlAllowlist: opts.urlAllowlist,
        logger: typeof opts.logger === 'function' ? opts.logger : undefined,
      });
    } catch (error) {
      finishRound(record, STATUS.FAIL);
      return finalize(STATUS.FAIL, CODES.APPLY_REJECTED, '第 ' + round + ' 轮沙箱应用异常：' + boundedDetail(error));
    }
    const appliedOk = Boolean(applied && applied.ok === true && applied.applied === true);
    record.apply = appliedOk
      ? {
        ok: true,
        files: (Array.isArray(applied.files) ? applied.files : []).slice(0, 24).map((file) => ({
          path: toPosix(file.path),
          op: file.op,
          action: file.action,
          bytes: Number.isInteger(file.bytes) ? file.bytes : 0,
        })),
        stats: applied.stats && typeof applied.stats === 'object'
          ? {
            operations: Number.isInteger(applied.stats.operations) ? applied.stats.operations : 0,
            written: Number.isInteger(applied.stats.written) ? applied.stats.written : 0,
            deleted: Number.isInteger(applied.stats.deleted) ? applied.stats.deleted : 0,
            bytes: Number.isInteger(applied.stats.bytes) ? applied.stats.bytes : 0,
          }
          : null,
        snapshotId: applied.snapshot && applied.snapshot.id ? String(applied.snapshot.id) : null,
      }
      : {
        ok: false,
        rejected: (Array.isArray(applied && applied.rejected) ? applied.rejected : []).slice(0, MAX_ISSUES_PER_TURN).map((entry) => ({
          code: entry && entry.code ? String(entry.code) : null,
          reason: entry && entry.reason ? String(entry.reason) : null,
          path: entry && typeof entry.path === 'string' ? toPosix(entry.path) : null,
        })),
        code: applied && applied.code ? String(applied.code) : null,
      };
    writeRound(record);

    if (!appliedOk) {
      // 沙箱是全或无：被拒时 0 字节写入，因此不需要回滚，只需把结构化 issues 回灌。
      previousIssues = sanitizeIssues(issuesFromRejected(applied && applied.rejected)).issues;
      if (previousIssues.length === 0) {
        previousIssues = sanitizeIssues([{ code: (applied && applied.code) || CODES.APPLY_REJECTED }]).issues;
      }
      // 本轮真实终态是 FAIL：无论接着进下一轮还是用满轮次退出，都必须先落盘。
      finishRound(record, STATUS.FAIL);
      if (round >= maxRounds) {
        return finalize(
          STATUS.FAIL,
          CODES.ROUNDS_EXHAUSTED,
        '已用完 ' + maxRounds + ' 轮：补丁始终无法通过沙箱校验',
          { issues: previousIssues },
        );
      }
      continue;
    }
    if (applied.snapshot && applied.snapshot.id) {
      lastApplied = { snapshot: applied.snapshot, round };
    }

    if (isCancelled(signal)) {
      finishRound(record, STATUS.NOT_RUN);
      return finalize(STATUS.NOT_RUN, CODES.CANCELLED, '编辑—验证循环在应用补丁之后被取消');
    }

    // ---- 预览模式（2026-12-07 用户要求）：落盘 + 静态校验，跳过微信真实验证 ----
    // 用户要的是「能采用候选、按骨架继续生成小程序、看到它长什么样」。
    // 采用链路（adoptCandidate）需要两份证据：
    //   1. verification/dry-run/frontend-dry-run.json  → 静态门禁（latestDryRun）
    //   2. verification/runtime/frontend-runtime.json  → 微信运行时状态（NOT_RUN 时走 partialConfirmed）
    // 所以预览模式仍然跑投影刷新 + dryRun（纯静态、秒级、不碰微信），并写出这两份证据；
    // 只跳过微信真实验证与可观察项对照。终态如实为 NOT_RUN，绝不写 PASS ——
    // 采用时走既有的 partialConfirmed 分支（用户显式确认「知道没跑微信验证」）。
    if (opts.previewOnly === true) {
      // 1) 投影刷新（adopt 与后续构建都依赖 overlay）
      emit({ stage: 'project', round });
      let projection;
      try {
        projection = await deps.reproject({ attemptDir, attempt, round, candidate: opts.candidate, signal });
      } catch (error) {
        finishRound(record, STATUS.FAIL);
        return finalize(STATUS.FAIL, CODES.PROJECTION_FAILED, '预览模式：重建 overlay 投影异常：' + boundedDetail(error));
      }
      if (!projection || projection.ok !== true) {
        record.projection = { ok: false, code: projection && projection.code ? String(projection.code) : CODES.PROJECTION_FAILED };
        finishRound(record, STATUS.FAIL);
        return finalize(STATUS.FAIL, CODES.PROJECTION_FAILED, '预览模式：无法重建 overlay 投影：' + sanitizeText(projection && projection.message ? projection.message : ''));
      }
      record.projection = {
        ok: true,
        overlayRelative: typeof projection.overlayDir === 'string' && path.isAbsolute(projection.overlayDir)
          ? toPosix(path.relative(attemptDir, projection.overlayDir))
          : null,
        integrity: typeof projection.integrity === 'string' ? projection.integrity : null,
      };

      // 2) dry-run（静态校验：mini:check + 引用自洽）—— 采用链路的静态门禁靠它。
      emit({ stage: 'dry-run', round });
      let dry;
      try {
        dry = await deps.dryRun({
          attemptDir,
          attempt,
          materialized: { attemptDir, attempt, candidate: opts.candidate },
          projection,
          round,
          signal,
        });
      } catch (error) {
        finishRound(record, STATUS.FAIL);
        return finalize(STATUS.FAIL, CODES.DRY_RUN_FAILED, '预览模式：dry-run 异常：' + boundedDetail(error));
      }
      record.dryRun = {
        ok: Boolean(dry && dry.ok === true),
        code: dry && dry.code ? truncate(String(dry.code), 60) : null,
        summary: sanitizeText(dry && dry.summary ? dry.summary : ''),
        checks: normalizeChecks(dry && dry.checks),
        issues: sanitizeIssues(dry && dry.issues).issues.map((issue) => ({ code: issue.code, path: issue.path || null })),
      };

      // 3) 把两份证据写到 adopt 期望的位置。
      //    dry-run 证据：静态门禁（latestDryRun 读 verification/dry-run/frontend-dry-run.json）
      //    runtime 证据：如实写 NOT_RUN（latestRuntimeEvidence 读 verification/runtime/frontend-runtime.json），
      //    让 adopt 走 partialConfirmed 分支，而不是误以为跑过微信验证。
      const verificationDir = path.join(attemptDir, 'verification');
      const dryRunEvidence = {
        schemaVersion: 'frontend-dry-run.v1',
        generatedAt: new Date(Number(clock())).toISOString(),
        // 仅登记候选已生成；ok:false 明确不表示验收通过，也不据此卡采用。
        ok: false,
        code: CODES.PREVIEW_ONLY,
        staticOk: record.dryRun.ok,
        targetPages,
        summary: sanitizeText(dry && dry.summary ? dry.summary : ''),
        checks: normalizeChecks(dry && dry.checks),
        issues: sanitizeIssues(dry && dry.issues).issues,
        previewOnly: true,
        candidate: opts.candidate ? { id: opts.candidate.id, version: opts.candidate.version } : null,
      };
      const runtimeEvidence = {
        schemaVersion: 'frontend-runtime.v1',
        generatedAt: new Date(Number(clock())).toISOString(),
        status: STATUS.NOT_RUN,
        code: CODES.PREVIEW_ONLY,
        summary: '未运行微信实时验收；候选由用户自行验收',
        previewOnly: true,
        // B1：证据必须绑定当前候选，否则 adopt 会以「证据不属于当前候选」拒绝。
        candidate: opts.candidate
          ? { id: opts.candidate.id, version: opts.candidate.version, integrity: opts.candidate.integrity || null }
          : null,
        pages: [],
        interactions: [],
        screenshots: [],
      };
      const dryWrite = writeJsonFile(path.join(verificationDir, 'dry-run'), 'frontend-dry-run.json', dryRunEvidence);
      const runtimeWrite = writeJsonFile(path.join(verificationDir, 'runtime'), 'frontend-runtime.json', runtimeEvidence);
      const staticOk = Boolean(dry && dry.ok === true);
      // 这一轮是不是「结构性改动」：只调样式/只写一个文件就不算，预览模式据此再给一轮。
      const step = previewStepSize(proposal, applied);
      record.preview = {
        applied: true,
        skipped: ['verify', 'observable'],
        staticOk,
        // 脚本不做验收判定；静态结果只作为事实记录。
        acceptedByScript: false,
        evidenceWritten: { dryRun: dryWrite.ok, runtime: runtimeWrite.ok },
        step,
      };
      writeRound(record);
      finishRound(record, STATUS.NOT_RUN);
      if (!step.structural && round < maxRounds && !isCancelled(signal)) {
        // 预览模式：第一轮只是微调时不要直接收工，把「照参考图重做版式」排成下一轮要求再来一次。
        // 仍然不替用户验收——只是不让"只改了一个 .wxss"这种半成品成为最终候选。
        roundInstructions = truncate(
          PREVIEW_CONTINUE_NUDGE + (instructions ? '；用户原始要求：' + instructions : ''),
          MAX_INSTRUCTIONS_CHARS,
        );
        emit({ stage: 'round', round, maxRounds, continuing: 'not-structural' });
        continue;
      }
      return finalize(
        STATUS.NOT_RUN,
        CODES.PREVIEW_ONLY,
        (staticOk
          ? '候选已生成：未运行微信实时验收；请预览确认后自行验收，再采用或继续修改'
          : '候选已生成，但本地静态编译未通过（见问题列表）；未运行微信实时验收，是否采用由你决定'),
        { staticOk },
      );
    }

    // ---- 2.5) 投影刷新：候选正文改了，overlay 副本与完整性摘要必须跟着重建 ----
    emit({ stage: 'project', round });
    let projection;
    try {
      projection = await deps.reproject({ attemptDir, attempt, round, candidate: opts.candidate, signal });
    } catch (error) {
      finishRound(record, STATUS.FAIL);
      return finalize(STATUS.FAIL, CODES.PROJECTION_FAILED, '第 ' + round + ' 轮重建 overlay 投影异常：' + boundedDetail(error));
    }
    if (!projection || projection.ok !== true) {
      record.projection = {
        ok: false,
        code: projection && projection.code ? String(projection.code) : CODES.PROJECTION_FAILED,
      };
      finishRound(record, STATUS.FAIL);
      return finalize(
        STATUS.FAIL,
        CODES.PROJECTION_FAILED,
        '第 ' + round + ' 轮无法重建 overlay 投影：' + sanitizeText(projection && projection.message ? projection.message : ''),
      );
    }
    record.projection = {
      ok: true,
      overlayRelative: typeof projection.overlayDir === 'string' && path.isAbsolute(projection.overlayDir)
        ? toPosix(path.relative(attemptDir, projection.overlayDir))
        : null,
      integrity: typeof projection.integrity === 'string' ? projection.integrity : null,
    };
    writeRound(record);

    // ---- 3) dry-run（编�?+ mini:check + 一致性） ----
    emit({ stage: 'dry-run', round });
    let dry;
    try {
      dry = await deps.dryRun({
        attemptDir,
        attempt,
        materialized: {
          attemptDir,
          attempt,
          candidate: opts.candidate,
        },
        projection,
        round,
        signal,
      });
    } catch (error) {
      finishRound(record, STATUS.FAIL);
      return finalize(STATUS.FAIL, CODES.DRY_RUN_FAILED, '第 ' + round + ' 轮 dry-run 异常：' + boundedDetail(error));
    }
    record.dryRun = {
      ok: Boolean(dry && dry.ok === true),
      code: dry && dry.code ? truncate(String(dry.code), 60) : null,
      summary: sanitizeText(dry && dry.summary ? dry.summary : ''),
      checks: normalizeChecks(dry && dry.checks),
      issues: sanitizeIssues(dry && dry.issues).issues.map((issue) => ({ code: issue.code, path: issue.path || null })),
    };
    writeRound(record);

    if (!(dry && dry.ok === true)) {
      previousIssues = sanitizeIssues(issuesFromDryRun(dry)).issues;
      finishRound(record, STATUS.FAIL);
      if (round >= maxRounds) {
        return finalize(
          STATUS.FAIL,
          CODES.ROUNDS_EXHAUSTED,
        '已用完 ' + maxRounds + ' 轮：候选仍未通过 dry-run',
          { issues: previousIssues },
        );
      }
      continue;
    }

    // ---- 4) 微信真实验证（PASS 的唯一来源�?----
    emit({ stage: 'verify', round });
    let verified;
    try {
      verified = await deps.verify({
        attemptDir,
        attempt,
        round,
        projection,
        dryRun: dry,
        signal,
        evidenceDir: path.join(evidenceDir, ROUND_DIR_PREFIX + round, 'runtime'),
      });
    } catch (error) {
      finishRound(record, STATUS.BLOCKED);
      return finalize(STATUS.BLOCKED, CODES.RUNTIME_BLOCKED, '第 ' + round + ' 轮微信验证执行异常：' + boundedDetail(error));
    }
    const runtimeStatus = normalizeStatus(verified && verified.status);
    lastRuntimeStatus = runtimeStatus;
    record.verify = {
      status: runtimeStatus,
      code: verified && verified.code ? truncate(String(verified.code), 60) : null,
      summary: sanitizeText(verified && verified.summary ? verified.summary : ''),
      screenshots: normalizeScreenshots(verified && verified.artifacts && verified.artifacts.screenshots),
      pages: countsOf(verified && verified.pages),
      interactions: countsOf(verified && verified.interactions),
    };
    writeRound(record);

    if (runtimeStatus === STATUS.BLOCKED || runtimeStatus === STATUS.NOT_RUN) {
      // 微信工具不可用 / 未取得结论：如实 BLOCKED（证据同时标 NOT_RUN），绝不冒充 PASS。
      finishRound(record, runtimeStatus === STATUS.BLOCKED ? STATUS.BLOCKED : STATUS.NOT_RUN);
      return finalize(
        runtimeStatus === STATUS.BLOCKED ? STATUS.BLOCKED : STATUS.NOT_RUN,
        runtimeStatus === STATUS.BLOCKED ? CODES.RUNTIME_BLOCKED : CODES.RUNTIME_FAILED,
        '第 ' + round + ' 轮微信验证未取得 PASS（' + runtimeStatus + '）：' + sanitizeText(verified && verified.summary),
        { issues: sanitizeIssues(issuesFromVerify(verified)).issues },
      );
    }

    if (runtimeStatus !== STATUS.PASS) {
      previousIssues = sanitizeIssues(issuesFromVerify(verified)).issues;
      finishRound(record, STATUS.FAIL);
      if (round >= maxRounds) {
        return finalize(
          STATUS.FAIL,
          CODES.RUNTIME_FAILED,
        '已用完 ' + maxRounds + ' 轮：微信真实运行仍未通过',
          { issues: previousIssues },
        );
      }
      continue;
    }

    // ---- 5) 可观察项对照（渲染在真实证据通过之后才做�?----
    emit({ stage: 'observable', round });
    let observed;
    try {
      observed = await deps.compare({ attemptDir, attempt, round, proposal, projection, dryRun: dry, verify: verified, signal });
    } catch (error) {
      finishRound(record, STATUS.FAIL);
      return finalize(STATUS.FAIL, CODES.OBSERVABLE_FAILED, '第 ' + round + ' 轮可观察项对照异常：' + boundedDetail(error));
    }
    record.observable = {
      ok: Boolean(observed && observed.ok === true),
      summary: sanitizeText(observed && observed.summary ? observed.summary : ''),
      counts: observed && observed.counts && typeof observed.counts === 'object' ? observed.counts : null,
      checks: normalizeChecks(observed && observed.checks),
    };
    writeRound(record);

    if (!(observed && observed.ok === true)) {
      previousIssues = sanitizeIssues(issuesFromObservable(observed)).issues;
      finishRound(record, STATUS.FAIL);
      if (round >= maxRounds) {
        return finalize(
          STATUS.FAIL,
          CODES.OBSERVABLE_FAILED,
        '已用完 ' + maxRounds + ' 轮：可观察项仍未达标',
          { issues: previousIssues },
        );
      }
      continue;
    }

    // PASS 也走同一个出口（行为与原来逐字相同：只写 status + round.json）。
    finishRound(record, STATUS.PASS);
    emit({ stage: 'round-pass', round });
    return finalize(
      STATUS.PASS,
      CODES.PASS,
        '第 ' + round + ' 轮微信真实验证 PASS，可观察项对照通过',
      { issues: [] },
    );
  }

  // 理论上不可达（每轮都已 finalize 或 continue）；兜底不静默通过。
  return finalize(STATUS.FAIL, CODES.ROUNDS_EXHAUSTED, '编辑—验证循环结束仍未通过');
}

module.exports = {
  CONTRACT_VERSION,
  PROPOSAL_SCHEMA_VERSION,
  LIMITS,
  ISSUE_CODES,
  TURN_ERROR_CODES,
  TURN_ERROR_CODES_FROM_CONTRACT,
  TURN_FAILURE_KIND,
  CODES,
  ROUNDS_DEFAULT,
  ROUNDS_LIMIT,
  DEFAULT_WALL_CLOCK_MS,
  MIN_WALL_CLOCK_MS,
  MAX_WALL_CLOCK_MS,
  MAX_ISSUES_PER_TURN,
  MAX_CANDIDATE_FILES,
  MAX_TARGET_PAGES,
  MAX_INSTRUCTIONS_CHARS,
  EVIDENCE_SCHEMA_VERSION,
  EVIDENCE_FILE,
  EVIDENCE_DIR_NAME,
  ROUND_DIR_PREFIX,
  classifyTurnFailure,
  resolveRounds,
  resolveWallClock,
  sanitizeText,
  sanitizeIssues,
  summarizeOperations,
  // 对齐摘要（H9）：只返回摘要，不返回原文。
  stableJson,
  canonicalDigestOf,
  readImageSize,
  imageDigestOf,
  instructionsDigestOf,
  capabilitiesSha256Local,
  CAPABILITIES_SNAPSHOT_RELATIVE,
  buildTurnRequest,
  // 2026-12-14：目标页正文下发 + 「这一轮改得够不够」的判定（都给测试与诊断用）。
  attachTargetPageSources,
  previewStepSize,
  prioritizeCandidateFiles,
  defaultListCandidateFiles,
  PAGE_FILE_SUFFIXES,
  DEFAULT_PREVIEW_INSTRUCTIONS,
  PREVIEW_CONTINUE_NUDGE,
  resolveEvidenceDir,
  issuesFromVerify,
  issuesFromRejected,
  issuesFromDryRun,
  issuesFromObservable,
  defaultCompare,
  defaultReproject,
  readCandidateFiles,
  runCodeLoop,
};
