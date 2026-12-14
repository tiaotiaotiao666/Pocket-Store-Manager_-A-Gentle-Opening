'use strict';

/**
 * code-edit 沙箱**策略**（T2，plan §3.3）：把「候选代码能不能被写、写什么内容」的规则集中成一份，
 * 只有这一份实现；IO/原子写/快照/回滚在 `code-edit.cjs` 里。
 *
 * 本文件里出现的每一条数字 / 正则 / 枚举 / 白名单**都取自**
 * `./code-edit-contract.generated.cjs`（契约 `contracts/frontend-code-edit.v1.json` 的生成物）。
 * 契约常量一律经 `contract.LIMITS` / `contract.ISSUE_CODES` / `contract.FORBIDDEN_*` 访问，
 * 不在本文件手写第二份字面量，避免契约改了而执行器悄悄放宽。
 *
 * 五件事：
 * 1. 路径闸门：候选内 POSIX 相对路径 + 写作用域（`writeScopeRoots`）+ 禁改清单
 *    （`forbiddenAbsolutePaths` / `forbiddenPathPrefixes`，外加任何层级出现 templates/miniprogram 段）；
 * 2. 内容扫描：复用契约 `forbiddenContentPatterns`（eval / new Function、外部包 require、
 *    child_process / exec、wx.requestPayment|login|getUserProfile、明文密钥、内联 base64 dataURL），
 *    命中只回稳定 `code` + `reason` + 契约里的中文说明，**绝不回显命中正文**（正文可能含密钥）；
 * 3. 大小上限：单轮 ops、单文件字节、单轮总字节、unifiedDiff 行数/字节，全部来自 `LIMITS`；
 * 4. 受控 unified diff：hunk 数、上下文行数、严格上下文匹配 + 计数校验，任何不一致都给稳定码；
 * 5. URL 白名单：宿主配置缺失或非法即 **fail-closed**（拒绝一切 http(s) 绝对 URL），
 *    只放行相对路径；白名单只登记域名，不含协议/路径/查询串。
 *
 * 错误码分两层（都进结构化结果，永不抛裸错误）：
 * - `code`：契约 `enums.issueCodes` 里的稳定码（提案语义），经 `ISSUE` 查表取，不手写字面量；
 * - `reason`：更细的稳定 slug（如 `URL_NOT_ALLOWED` / `DIFF_CONTEXT_MISMATCH`），
 *   给 UI 选文案、给下一轮模型回灌用。
 */

const fs = require('node:fs');
const path = require('node:path');

const contract = require('./code-edit-contract.generated.cjs');

const LIMITS = contract.LIMITS;

/**
 * 契约 issueCodes 的键名映射（`CODE_EDIT_PATH_FORBIDDEN` → `PATH_FORBIDDEN`）。
 * 这样本文件不需要手写任何 `CODE_EDIT_*` 字符串；契约增删码时这里自动跟随。
 */
const ISSUE_PREFIX = 'CODE_EDIT_';
const ISSUE = Object.freeze(
  Object.fromEntries(contract.ISSUE_CODES.map((code) => [code.startsWith(ISSUE_PREFIX) ? code.slice(ISSUE_PREFIX.length) : code, code])),
);

/**
 * 宿主侧（本机事实）稳定码，与契约 issueCodes **不重叠**：契约只描述「提案是否合法」，
 * 而沙箱执行器还要如实表达「目录不可用 / IO 失败 / 快照失败 / 回滚失败」这类本机故障。
 * 命名带 `SANDBOX_` 段，明确非契约语义，也不与任何提案码同义。
 */
const HOST_CODES = Object.freeze({
  ROOT_INVALID: 'CODE_EDIT_SANDBOX_ROOT_INVALID',
  IO_FAILED: 'CODE_EDIT_SANDBOX_IO_FAILED',
  SNAPSHOT_FAILED: 'CODE_EDIT_SANDBOX_SNAPSHOT_FAILED',
  ROLLBACK_FAILED: 'CODE_EDIT_SANDBOX_ROLLBACK_FAILED',
});

/** 稳定 reason slug（细粒度原因；与 code 一起构成结构化拒绝）。 */
const REASONS = Object.freeze({
  SCHEMA_INVALID: 'SCHEMA_INVALID',
  UNKNOWN_OPERATION: 'UNKNOWN_OPERATION',
  OPERATION_FIELDS_INVALID: 'OPERATION_FIELDS_INVALID',
  PATH_ESCAPE: 'PATH_ESCAPE',
  PATH_OUT_OF_SCOPE: 'PATH_OUT_OF_SCOPE',
  FORBIDDEN_FILE: 'FORBIDDEN_FILE',
  EXTENSION_UNSUPPORTED: 'EXTENSION_UNSUPPORTED',
  ENCODING_INVALID: 'ENCODING_INVALID',
  CONTENT_FORBIDDEN: 'CONTENT_FORBIDDEN',
  CONTENT_EVAL: 'CONTENT_EVAL',
  CONTENT_EXTERNAL_REQUIRE: 'CONTENT_EXTERNAL_REQUIRE',
  CONTENT_EXEC: 'CONTENT_EXEC',
  CONTENT_FORBIDDEN_API: 'CONTENT_FORBIDDEN_API',
  CONTENT_SECRET: 'CONTENT_SECRET',
  CONTENT_DATAURL: 'CONTENT_DATAURL',
  URL_NOT_ALLOWED: 'URL_NOT_ALLOWED',
  URL_ALLOWLIST_MISSING: 'URL_ALLOWLIST_MISSING',
  URL_IP_LITERAL: 'URL_IP_LITERAL',
  OPS_TOO_MANY: 'OPS_TOO_MANY',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  TOTAL_TOO_LARGE: 'TOTAL_TOO_LARGE',
  DIFF_TOO_LARGE: 'DIFF_TOO_LARGE',
  DIFF_MALFORMED: 'DIFF_MALFORMED',
  DIFF_CONTEXT_MISMATCH: 'DIFF_CONTEXT_MISMATCH',
  DIFF_TARGET_MISSING: 'DIFF_TARGET_MISSING',
  DELETE_TARGET_MISSING: 'DELETE_TARGET_MISSING',
  TARGET_IS_DIRECTORY: 'TARGET_IS_DIRECTORY',
  TARGET_IS_LINK: 'TARGET_IS_LINK',
  SUMMARY_TOO_LONG: 'SUMMARY_TOO_LONG',
  DUPLICATE_COMPONENT: 'DUPLICATE_COMPONENT',
});

/**
 * `forbiddenContentPatterns` 的**顺序**与契约一一对应（生成物按契约数组顺序导出）；
 * 命中第 n 条就取第 n 个 reason。契约新增模式而这里没补 reason 时兜底 `CONTENT_FORBIDDEN`。
 */
const CONTENT_REASONS = Object.freeze([
  REASONS.CONTENT_EVAL,
  REASONS.CONTENT_EXTERNAL_REQUIRE,
  REASONS.CONTENT_EXEC,
  REASONS.CONTENT_FORBIDDEN_API,
  REASONS.CONTENT_SECRET,
  REASONS.CONTENT_DATAURL,
]);

/**
 * 契约只登记了 unifiedDiff 的行数/字节上限；「受控补丁」还要求限制 hunk 数与每个 hunk 的
 * 上下文行数（防止一次塞整文件），这两个数契约未登记，属于宿主侧额外收紧，在此登记一次。
 */
const DIFF_LIMITS = Object.freeze({
  maxHunksPerFile: 8,
  maxContextLinesPerHunk: 3,
});

/** 与契约 `patterns.diffHunkHeader` 同形状，仅额外带捕获组用于解析（测试断言二者口径一致）。 */
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;

/** 单轮最多回灌多少条拒绝（避免把整份提案回显给模型/UI）。 */
const MAX_REJECTIONS = 24;

const ALLOWLIST_SCHEMA_VERSION = 'frontend-code-edit-request-domains.v1';
/** 宿主配置的 URL 白名单固定位置：`<userDataDir>/frontend-code-edit/request-domains.json`。 */
const ALLOWLIST_RELATIVE = 'frontend-code-edit/request-domains.json';
const MAX_ALLOWED_HOSTS = 64;
/**
 * 白名单条目只接受 **DNS 域名** 或 `*.父域` 通配；协议、端口、路径、查询串、空白一律不接受。
 *
 * IP 字面量：`HOST_PATTERN` 本身**挡不住**纯数字标签（`10.0.0.1` 能匹配），所以这里**显式拒绝**
 * IPv4 与 IPv6 字面量（见 `isIpLiteralHost`），allowlist 条目里出现 IP 即视为配置非法 →
 * 整个白名单 fail-closed；绝对 URL 的 host 是 IP 字面量时也直接拒（reason=URL_IP_LITERAL）。
 * 也就是说：域名白名单只负责「域名」，IP 要不要放行不属于本策略，也不通过白名单开放。
 */
const HOST_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** 抓取 http(s) 绝对 URL 的 authority；不解码、不拼接，只取域名做白名单比对。 */
const URL_AUTHORITY_PATTERN = /https?:\/\/([A-Za-z0-9._\-[\]:]+)/gi;

/**
 * 是否是 IP 字面量（IPv4 / 纯数字+点缩写 / 十进制整数形式 / IPv6 含 `[::1]` 括号形式）。
 * 判定刻意保守：只要标签全是数字就算 IP 字面量——合法 DNS 域名不可能存在纯数字标签。
 */
function isIpLiteralHost(host) {
  const value = String(host === undefined || host === null ? '' : host).toLowerCase();
  if (value === '') return false;
  if (value.startsWith('[') || value.includes(':')) return true;
  const labels = value.split('.');
  if (labels.length === 0) return false;
  return labels.every((label) => /^\d+$/.test(label));
}

/** 从 URL authority 里取 host：`[::1]:8080`（IPv6 括号形式）与 `host:port` 都要正确切分。 */
function extractHost(authority) {
  const value = String(authority === undefined || authority === null ? '' : authority);
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return (end === -1 ? value : value.slice(0, end + 1)).toLowerCase();
  }
  return value.split(':')[0].toLowerCase();
}

function rejection(code, reason, message, extra) {
  return Object.assign({ code, reason, message }, extra);
}

function bytesOf(value) {
  return Buffer.byteLength(value, 'utf8');
}

function toPosix(value) {
  return String(value).split(path.sep).join('/');
}

/* ------------------------------------------------------------------ *
 * 1. 路径闸门
 * ------------------------------------------------------------------ */

/**
 * 校验一条操作路径。返回 `null`（通过）或结构化拒绝。
 *
 * 顺序固定（与契约 issueCodes 语义一致）：控制字符 → 绝对路径/盘符/UNC → 反斜杠 →
 * `..`/`.` 段 → 长度/字符集 → 禁改清单 → 写作用域 → 扩展名。
 * 注意：这里只做**词法**判断；真正的物理防护（resolveInside / auditPath / isLinkLike）
 * 在 `code-edit.cjs` 里对**每一级父目录**再做一次，两道闸门互不替代。
 */
function validatePath(candidate) {
  if (typeof candidate !== 'string' || candidate === '') {
    return rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, '路径必须是非空字符串');
  }
  if (contract.CONTROL_CHAR_PATTERN.test(candidate)) {
    return rejection(ISSUE.ENCODING_INVALID, REASONS.ENCODING_INVALID, '路径含控制字符');
  }
  if (contract.ABSOLUTE_PATH_PATTERN.test(candidate) || path.isAbsolute(candidate)) {
    return rejection(ISSUE.PATH_ABSOLUTE, REASONS.PATH_ESCAPE, '不得使用绝对路径（含盘符与 UNC）');
  }
  if (contract.BACKSLASH_PATTERN.test(candidate)) {
    return rejection(ISSUE.PATH_BACKSLASH, REASONS.PATH_ESCAPE, '只接受 POSIX 相对路径（不得含反斜杠）');
  }
  if (contract.DOT_SEGMENT_PATTERN.test(candidate) || candidate.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return rejection(ISSUE.PATH_TRAVERSAL, REASONS.PATH_ESCAPE, '路径不得包含空段 / . / .. 段');
  }
  if (candidate.length > LIMITS.maxPathChars) {
    return rejection(ISSUE.PATH_OUT_OF_SCOPE, REASONS.PATH_OUT_OF_SCOPE, '路径长度超过上限 ' + LIMITS.maxPathChars);
  }
  if (!contract.OPERATION_PATH_PATTERN.test(candidate)) {
    return rejection(ISSUE.PATH_OUT_OF_SCOPE, REASONS.PATH_OUT_OF_SCOPE, '路径字符集不受支持');
  }
  // 禁改清单（契约单一事实源）：先按完整路径，再按前缀，最后按任意段名。
  if (contract.FORBIDDEN_ABSOLUTE_PATHS.includes(candidate)) {
    return rejection(ISSUE.PATH_FORBIDDEN, REASONS.FORBIDDEN_FILE, '禁改文件（宿主固定资产，AI 不得修改）：' + candidate);
  }
  for (const prefix of contract.FORBIDDEN_PATH_PREFIXES) {
    const bare = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    if (candidate === bare || candidate.startsWith(prefix)) {
      return rejection(ISSUE.PATH_FORBIDDEN, REASONS.FORBIDDEN_FILE, '禁改目录（' + bare + '/**）：' + candidate);
    }
  }
  for (const segment of candidate.split('/')) {
    const bare = segment.toLowerCase();
    if (bare === 'templates' || bare === 'miniprogram' || bare === 'node_modules' || bare === '.git') {
      return rejection(ISSUE.PATH_FORBIDDEN, REASONS.FORBIDDEN_FILE, '禁改目录（' + bare + '/**）：' + candidate);
    }
  }
  if (!contract.WRITE_SCOPE_ROOTS.some((root) => candidate.startsWith(root))) {
    return rejection(
      ISSUE.PATH_OUT_OF_SCOPE,
      REASONS.PATH_OUT_OF_SCOPE,
      '只允许候选自有目录（' + contract.WRITE_SCOPE_ROOTS.join(' / ') + '）',
    );
  }
  if (!contract.ALLOWED_EXTENSIONS.some((extension) => candidate.endsWith(extension)) || !contract.FILE_EXTENSION_PATTERN.test(candidate)) {
    return rejection(ISSUE.EXTENSION_UNSUPPORTED, REASONS.EXTENSION_UNSUPPORTED, '只允许写入 ' + contract.ALLOWED_EXTENSIONS.join(' '));
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 2. URL 白名单（宿主配置，缺失即 fail-closed）
 * ------------------------------------------------------------------ */

function normalizeHosts(rawHosts) {
  const hosts = [];
  for (const raw of rawHosts) {
    if (typeof raw !== 'string') return { ok: false, message: '白名单条目必须是字符串' };
    const host = raw.trim().toLowerCase();
    if (host === '' || host.length > 253) return { ok: false, message: '白名单条目为空或过长' };
    if (isIpLiteralHost(host)) return { ok: false, message: '白名单只接受 DNS 域名，不接受 IPv4/IPv6 字面量（请改用域名）' };
    if (!HOST_PATTERN.test(host)) return { ok: false, message: '白名单条目不是纯域名（不得含协议/端口/路径）' };
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length > MAX_ALLOWED_HOSTS) return { ok: false, message: '白名单条目超过上限 ' + MAX_ALLOWED_HOSTS };
  return { ok: true, hosts };
}

/**
 * 读取宿主 URL 白名单。**永不抛错**：任何异常都收敛成 `configured:false`（fail-closed）。
 *
 * 来源优先级：`options.allowlist`（显式数组）> `options.allowlistFile`（绝对路径）>
 * `<userDataDir>/frontend-code-edit/request-domains.json`。
 * 返回值里不出现绝对路径（只报 basename），避免日志泄漏本机目录。
 */
function loadUrlAllowlist(options) {
  const opts = options || {};
  if (Array.isArray(opts.allowlist)) {
    const normalized = normalizeHosts(opts.allowlist);
    if (!normalized.ok) return { configured: false, hosts: [], source: 'inline', note: normalized.message };
    return {
      configured: normalized.hosts.length > 0,
      hosts: normalized.hosts,
      source: 'inline',
      note: normalized.hosts.length > 0 ? '' : '白名单为空',
    };
  }

  let file = null;
  if (typeof opts.allowlistFile === 'string' && opts.allowlistFile !== '' && path.isAbsolute(opts.allowlistFile)) {
    file = path.resolve(opts.allowlistFile);
  } else if (typeof opts.userDataDir === 'string' && opts.userDataDir !== '' && path.isAbsolute(opts.userDataDir)) {
    file = path.join(path.resolve(opts.userDataDir), ALLOWLIST_RELATIVE);
  }
  if (!file) {
    return { configured: false, hosts: [], source: 'none', note: '未提供 URL 白名单来源（fail-closed：拒绝一切 http(s) 绝对 URL）' };
  }

  const source = 'file:' + path.basename(file);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { configured: false, hosts: [], source, note: '白名单文件缺失或不可读（fail-closed）' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { configured: false, hosts: [], source, note: '白名单文件不是合法 JSON（fail-closed）' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.hosts)) {
    return { configured: false, hosts: [], source, note: '白名单文件缺少 hosts 数组（fail-closed）' };
  }
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== ALLOWLIST_SCHEMA_VERSION) {
    return { configured: false, hosts: [], source, note: '白名单文件版本不受支持（fail-closed）' };
  }
  const normalized = normalizeHosts(parsed.hosts);
  if (!normalized.ok) return { configured: false, hosts: [], source, note: normalized.message + '（fail-closed）' };
  return {
    configured: normalized.hosts.length > 0,
    hosts: normalized.hosts,
    source,
    note: normalized.hosts.length > 0 ? '' : '白名单为空（fail-closed）',
  };
}

/** 域名是否命中白名单：精确匹配，或 `*.example.com` 命中任意层级子域。 */
function isHostAllowed(host, hosts) {
  if (typeof host !== 'string' || host === '') return false;
  const target = host.toLowerCase();
  for (const entry of hosts || []) {
    if (entry === target) return true;
    if (entry.startsWith('*.')) {
      const parent = entry.slice(2);
      if (target.endsWith('.' + parent)) return true;
    }
  }
  return false;
}

/**
 * 扫描文本里的 http(s) 绝对 URL。相对路径（`/pages/x`、`./a.png`）不需要白名单。
 * 拒绝时只报**域名**，不报完整 URL（查询串可能带密钥）。
 */
function checkUrls(text, allowlist) {
  const configured = Boolean(allowlist && allowlist.configured);
  const hosts = (allowlist && allowlist.hosts) || [];
  // 每次新建正则，避免带 g 标志的模块级正则跨调用残留 lastIndex。
  const pattern = new RegExp(URL_AUTHORITY_PATTERN.source, 'gi');
  let match = pattern.exec(text);
  while (match) {
    const host = extractHost(match[1]);
    // IP 字面量一律拒（含未配置白名单的情形）：域名白名单不承担「放行 IP」的职责。
    if (isIpLiteralHost(host)) {
      return rejection(ISSUE.FORBIDDEN_CONTENT, REASONS.URL_IP_LITERAL, '不接受 IP 字面量 URL（域名白名单只管域名）：' + host);
    }
    if (!configured) {
      return rejection(ISSUE.FORBIDDEN_CONTENT, REASONS.URL_ALLOWLIST_MISSING, 'URL 白名单未配置，拒绝绝对 URL：' + host);
    }
    if (!isHostAllowed(host, hosts)) {
      return rejection(ISSUE.FORBIDDEN_CONTENT, REASONS.URL_NOT_ALLOWED, '域名不在宿主白名单：' + host);
    }
    match = pattern.exec(text);
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 3. 内容扫描
 * ------------------------------------------------------------------ */

/**
 * 扫描一段即将落盘的正文（write 的 content、patch 的 unifiedDiff、以及 patch 之后的**结果正文**）。
 * 顺序：编码/控制字符 → 契约 forbiddenContentPatterns（含 dataURL）→ URL 白名单。
 * 拒绝项只带 code/reason/契约中文说明，**不带命中正文**。
 */
function scanContent(text, options) {
  const opts = options || {};
  if (typeof text !== 'string') {
    return rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, '正文必须是字符串');
  }
  // 换行/制表符是源码与 diff 的合法字符，其余控制字符一律算编码非法。
  if (contract.CONTROL_CHAR_PATTERN.test(text.replace(/[\n\r\t]/g, ''))) {
    return rejection(ISSUE.ENCODING_INVALID, REASONS.ENCODING_INVALID, '正文含非法控制字符');
  }
  for (let index = 0; index < contract.FORBIDDEN_CONTENT_PATTERNS.length; index += 1) {
    const entry = contract.FORBIDDEN_CONTENT_PATTERNS[index];
    if (entry.pattern.test(text)) {
      return rejection(entry.code || ISSUE.FORBIDDEN_CONTENT, CONTENT_REASONS[index] || REASONS.CONTENT_FORBIDDEN, entry.note || '正文命中禁用规则');
    }
  }
  return checkUrls(text, opts.allowlist);
}

/* ------------------------------------------------------------------ *
 * 4. 受控 unified diff
 * ------------------------------------------------------------------ */

function countLeadingContext(body) {
  let count = 0;
  while (count < body.length && body[count][0] === ' ') count += 1;
  return count;
}

function countTrailingContext(body) {
  let count = 0;
  while (count < body.length && body[body.length - 1 - count][0] === ' ') count += 1;
  return count;
}

function parseUnifiedDiff(diff) {
  if (typeof diff !== 'string' || diff === '') {
    return rejection(ISSUE.DIFF_MALFORMED, REASONS.DIFF_MALFORMED, '补丁为空');
  }
  if (bytesOf(diff) > LIMITS.maxUnifiedDiffBytesPerFile) {
    return rejection(ISSUE.DIFF_TOO_LARGE, REASONS.DIFF_TOO_LARGE, '补丁字节数超过上限 ' + LIMITS.maxUnifiedDiffBytesPerFile);
  }
  const rawLines = diff.split('\n');
  if (rawLines.length > LIMITS.maxUnifiedDiffLinesPerFile) {
    return rejection(ISSUE.DIFF_TOO_LARGE, REASONS.DIFF_TOO_LARGE, '补丁行数超过上限 ' + LIMITS.maxUnifiedDiffLinesPerFile);
  }
  // 末尾换行不算一行正文。
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const hunks = [];
  let current = null;
  for (const raw of rawLines) {
    const line = raw.replace(/\r$/, '');
    const header = HUNK_HEADER_PATTERN.exec(line);
    if (header) {
      current = {
        oldStart: Number(header[1]),
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newCount: header[4] === undefined ? 1 : Number(header[4]),
        body: [],
      };
      hunks.push(current);
      if (hunks.length > DIFF_LIMITS.maxHunksPerFile) {
        return rejection(ISSUE.DIFF_TOO_LARGE, REASONS.DIFF_TOO_LARGE, 'hunk 数超过上限 ' + DIFF_LIMITS.maxHunksPerFile);
      }
      continue;
    }
    if (!current) {
      return rejection(ISSUE.DIFF_MALFORMED, REASONS.DIFF_MALFORMED, '补丁必须以 hunk 头 @@ -a,b +c,d @@ 开始');
    }
    if (line === '') {
      // 空行代表「空上下文行」：内容必须与文件里的空行一致，否则会在比对时判为不一致。
      current.body.push(' ');
      continue;
    }
    if (!contract.DIFF_BODY_LINE_PATTERN.test(line)) {
      return rejection(ISSUE.DIFF_MALFORMED, REASONS.DIFF_MALFORMED, '补丁正文行必须以 + / - / 空格 开头');
    }
    current.body.push(line);
  }
  if (hunks.length === 0) {
    return rejection(ISSUE.DIFF_MALFORMED, REASONS.DIFF_MALFORMED, '补丁不含任何 hunk');
  }

  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index];
    let oldConsumed = 0;
    let newProduced = 0;
    for (const line of hunk.body) {
      const tag = line[0];
      if (tag === ' ' || tag === '-') oldConsumed += 1;
      if (tag === ' ' || tag === '+') newProduced += 1;
    }
    if (oldConsumed !== hunk.oldCount || newProduced !== hunk.newCount) {
      return rejection(
        ISSUE.DIFF_MALFORMED,
        REASONS.DIFF_MALFORMED,
        'hunk ' + (index + 1) + ' 的行数与头声明不一致（声明 -' + hunk.oldCount + ' +' + hunk.newCount + '，实际 -' + oldConsumed + ' +' + newProduced + '）',
      );
    }
    if (countLeadingContext(hunk.body) > DIFF_LIMITS.maxContextLinesPerHunk || countTrailingContext(hunk.body) > DIFF_LIMITS.maxContextLinesPerHunk) {
      return rejection(ISSUE.DIFF_TOO_LARGE, REASONS.DIFF_TOO_LARGE, 'hunk 上下文行超过上限 ' + DIFF_LIMITS.maxContextLinesPerHunk);
    }
  }
  return { ok: true, hunks };
}

/** 只做形状校验（不需要文件正文）：提案阶段用，确保畸形补丁在碰盘之前就被拒。 */
function validateUnifiedDiffShape(diff) {
  const parsed = parseUnifiedDiff(diff);
  if (!parsed.ok) return parsed;
  return null;
}

/**
 * 受控 unified diff 应用：严格按 hunk 头坐标匹配上下文，不一致即 `DIFF_CONTEXT_MISMATCH`，
 * 绝不「模糊对齐」或静默跳过。返回 `{ ok:true, content }` 或结构化拒绝。
 */
function applyUnifiedDiff(baseText, diff) {
  const parsed = parseUnifiedDiff(diff);
  if (!parsed.ok) return parsed;
  if (typeof baseText !== 'string') {
    return rejection(ISSUE.DIFF_MALFORMED, REASONS.DIFF_TARGET_MISSING, '目标文件正文不可用');
  }

  let base = baseText;
  let trailingNewline = false;
  if (base.endsWith('\n')) {
    trailingNewline = true;
    base = base.slice(0, -1);
  }
  const lines = base === '' ? [] : base.split('\n');
  const out = [];
  let cursor = 0;

  for (let index = 0; index < parsed.hunks.length; index += 1) {
    const hunk = parsed.hunks[index];
    const start = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
    if (start < cursor) {
      return rejection(ISSUE.DIFF_MALFORMED, REASONS.DIFF_MALFORMED, 'hunk ' + (index + 1) + ' 与前一个 hunk 位置重叠或乱序');
    }
    if (start > lines.length) {
      return rejection(ISSUE.DIFF_MALFORMED, REASONS.DIFF_MALFORMED, 'hunk ' + (index + 1) + ' 起始行超出文件长度');
    }
    for (let position = cursor; position < start; position += 1) out.push(lines[position]);
    let lineIndex = start;
    for (const line of hunk.body) {
      const tag = line[0];
      const text = line.slice(1);
      if (tag === '+') {
        out.push(text);
        continue;
      }
      if (lineIndex >= lines.length || lines[lineIndex] !== text) {
        return rejection(
          ISSUE.DIFF_MALFORMED,
          REASONS.DIFF_CONTEXT_MISMATCH,
          'hunk ' + (index + 1) + ' 上下文与文件不一致（第 ' + (lineIndex + 1) + ' 行）',
        );
      }
      if (tag === ' ') out.push(text);
      lineIndex += 1;
    }
    cursor = lineIndex;
  }
  for (let position = cursor; position < lines.length; position += 1) out.push(lines[position]);

  const content = out.length === 0 ? '' : out.join('\n') + (trailingNewline ? '\n' : '');
  return { ok: true, content };
}

/* ------------------------------------------------------------------ *
 * 5. 提案级校验（纯内存）
 * ------------------------------------------------------------------ */

function readPayload(operation, field) {
  return operation[field];
}

/**
 * 校验整份 code-edit.v1 提案。返回 `{ ok:true, stats }` 或 `{ ok:false, rejected:[...] }`。
 * 收集**全部**可判定的 problem（每个 op 只报第一条），便于一次性回灌给模型；
 * 不是「遇到第一条就停」，但仍保证任何一条存在即整轮不落盘。
 */
function validateProposal(proposal, options) {
  const opts = options || {};
  const allowlist = opts.allowlist === undefined ? loadUrlAllowlist(opts) : opts.allowlist;
  const rejected = [];
  const add = (entry) => {
    if (rejected.length < MAX_REJECTIONS) rejected.push(entry);
  };

  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    return { ok: false, rejected: [rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, '提案必须是对象')] };
  }
  for (const key of Object.keys(proposal)) {
    if (!contract.PROPOSAL_KEYS.includes(key)) {
      add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, '提案出现未知字段：' + key));
    }
  }
  if (proposal.contractVersion !== contract.CONTRACT_VERSION) {
    add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, 'contractVersion 必须是 ' + contract.CONTRACT_VERSION));
  }
  if (typeof proposal.requestId !== 'string' || proposal.requestId.length > LIMITS.maxRequestIdChars || !contract.REQUEST_ID_PATTERN.test(proposal.requestId)) {
    add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, 'requestId 非法（只允许字母数字与 ._-，且不超过 ' + LIMITS.maxRequestIdChars + ' 字符）'));
  }
  if (proposal.baseTurn !== undefined && (!Number.isInteger(proposal.baseTurn) || proposal.baseTurn < 0 || proposal.baseTurn > 9999)) {
    add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, 'baseTurn 必须是非负整数'));
  }
  if (proposal.summary !== undefined) {
    if (typeof proposal.summary !== 'string') {
      add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, 'summary 必须是字符串'));
    } else if (proposal.summary.length > LIMITS.maxSummaryChars) {
      add(rejection(ISSUE.SUMMARY_TOO_LONG, REASONS.SUMMARY_TOO_LONG, 'summary 超过 ' + LIMITS.maxSummaryChars + ' 字符'));
    }
  }
  if (proposal.expectedChecks !== undefined) {
    if (!Array.isArray(proposal.expectedChecks)) {
      add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, 'expectedChecks 必须是数组'));
    } else {
      if (proposal.expectedChecks.length > LIMITS.maxExpectedChecks) {
        add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, 'expectedChecks 超过 ' + LIMITS.maxExpectedChecks + ' 条'));
      }
      for (const check of proposal.expectedChecks) {
        if (typeof check !== 'string' || !contract.CHECK_ID_PATTERN.test(check)) {
          add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, 'expectedChecks 条目必须是可观察项 id（如 home.heroGradient）'));
        }
      }
    }
  }

  if (!Array.isArray(proposal.operations) || proposal.operations.length === 0) {
    add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, 'operations 必须是非空数组'));
    return { ok: false, rejected };
  }
  if (proposal.operations.length > LIMITS.maxOperationsPerTurn) {
    // 单轮 ops 数超限：整份提案拒收，大改动必须拆多轮。先判这一条，避免逐条噪声。
    return {
      ok: false,
      rejected: [
        rejection(
          ISSUE.TOO_MANY_OPERATIONS,
          REASONS.OPS_TOO_MANY,
          '单轮 operations 超过上限 ' + LIMITS.maxOperationsPerTurn + '（当前 ' + proposal.operations.length + '），请拆多轮',
        ),
      ],
    };
  }

  let totalBytes = 0;
  for (let index = 0; index < proposal.operations.length; index += 1) {
    const operation = proposal.operations[index];
    const label = 'operations[' + index + ']';
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, label + ' 必须是对象', { opIndex: index }));
      continue;
    }
    const op = operation.op;
    if (typeof op !== 'string' || !contract.OPERATIONS.includes(op)) {
      add(rejection(ISSUE.OPERATION_UNKNOWN, REASONS.UNKNOWN_OPERATION, label + ' 的 op 不受支持：' + String(op), { opIndex: index, op: typeof op === 'string' ? op : null }));
      continue;
    }
    const allowedKeys = contract.OPERATION_KEYS_BY_OPERATION[op];
    let fieldsInvalid = false;
    for (const key of Object.keys(operation)) {
      if (!allowedKeys.includes(key)) {
        add(rejection(ISSUE.OPERATION_FIELDS_INVALID, REASONS.OPERATION_FIELDS_INVALID, label + ' 不允许字段：' + key, { opIndex: index, op }));
        fieldsInvalid = true;
      }
    }
    for (const key of allowedKeys) {
      if (operation[key] === undefined) {
        if (!fieldsInvalid) {
          add(rejection(ISSUE.OPERATION_FIELDS_INVALID, REASONS.OPERATION_FIELDS_INVALID, label + ' 缺少字段：' + key, { opIndex: index, op }));
        }
        fieldsInvalid = true;
      }
    }
    if (fieldsInvalid) continue;

    const pathVerdict = validatePath(operation.path);
    if (pathVerdict) {
      add(Object.assign({ opIndex: index, op, path: operation.path }, pathVerdict));
      continue;
    }
    // 2026-12-14 用户决策：允许在 components/ 下新建组件（也允许删掉不用的旧组件）。
    // 理由：候选是一次性、私有的产物，用户看过才采用；「接口一样后端就能跑」，
    // 只改视图层不会破坏业务链路。当年禁止新建是为了防「模板一套、AI 一套」并存，
    // 那条约束现在改由提示词承担（不许留两套同职责实现，不用的旧组件要删），
    // 而不是靠沙箱一律拒绝——否则模型按参考图重做页面的唯一出路也被堵死了。
    // 路径/扩展名白名单（pages/**、components/**）仍然在这里校验，越界照旧拒收。

    const payloadField = contract.PAYLOAD_FIELD_BY_OPERATION[op];
    if (!payloadField) continue; // delete 没有载荷
    const payload = readPayload(operation, payloadField);
    if (typeof payload !== 'string') {
      add(rejection(ISSUE.SCHEMA_INVALID, REASONS.SCHEMA_INVALID, label + '.' + payloadField + ' 必须是字符串', { opIndex: index, op, path: operation.path }));
      continue;
    }
    const scan = scanContent(payload, { allowlist });
    if (scan) {
      add(Object.assign({ opIndex: index, op, path: operation.path }, scan));
      continue;
    }
    if (op === 'write') {
      if (bytesOf(payload) > LIMITS.maxContentBytesPerFile) {
        add(
          rejection(ISSUE.CONTENT_TOO_LARGE, REASONS.FILE_TOO_LARGE, label + ' 单文件正文超过 ' + LIMITS.maxContentBytesPerFile + ' 字节', {
            opIndex: index,
            op,
            path: operation.path,
          }),
        );
        continue;
      }
    } else {
      const diffVerdict = validateUnifiedDiffShape(payload);
      if (diffVerdict) {
        add(Object.assign({ opIndex: index, op, path: operation.path }, diffVerdict));
        continue;
      }
    }
    totalBytes += bytesOf(payload);
  }

  if (rejected.length > 0) return { ok: false, rejected };
  if (totalBytes > LIMITS.maxTotalContentBytesPerTurn) {
    return {
      ok: false,
      rejected: [
        rejection(
          ISSUE.TURN_BUDGET_EXCEEDED,
          REASONS.TOTAL_TOO_LARGE,
          '单轮载荷合计 ' + totalBytes + ' 字节，超过上限 ' + LIMITS.maxTotalContentBytesPerTurn + '，请拆多轮',
        ),
      ],
    };
  }
  return { ok: true, stats: { operations: proposal.operations.length, totalBytes } };
}

module.exports = {
  LIMITS,
  ISSUE,
  HOST_CODES,
  REASONS,
  CONTENT_REASONS,
  DIFF_LIMITS,
  HUNK_HEADER_PATTERN,
  ALLOWLIST_SCHEMA_VERSION,
  ALLOWLIST_RELATIVE,
  HOST_PATTERN,
  MAX_ALLOWED_HOSTS,
  MAX_REJECTIONS,
  rejection,
  bytesOf,
  toPosix,
  validatePath,
  loadUrlAllowlist,
  isIpLiteralHost,
  extractHost,
  isHostAllowed,
  checkUrls,
  scanContent,
  parseUnifiedDiff,
  validateUnifiedDiffShape,
  applyUnifiedDiff,
  validateProposal,
};
