'use strict';

/**
 * frontend-code-edit.v1（code-edit.v1 补丁提案）契约生成器 / 漂移检查器。
 *
 * 单一事实源是 `contracts/frontend-code-edit.v1.json`；本脚本把它渲染成两份**生成模块**：
 * - `server/src/agent/frontend-reconstruct/code-edit-contract.generated.ts`（NestJS / vitest 侧，只做提案校验）
 * - `desktop/frontend-reconstruct/code-edit-contract.generated.cjs`（Electron 主进程 + scripts 侧，纯 CJS）
 *
 * 与 `scripts/frontend-contract.cjs` 同一套做法：两侧校验/执行器都只从生成模块取常量，
 * 不再各自维护同义常量；`--check` 逐字节比对生成结果，任何「改了 JSON 忘了重新生成」或
 * 「绕过契约手改常量」都会被判定漂移并点名文件。
 *
 * 契约边界（不可越界）：本契约只描述**模型可以提出的有界补丁提案**——形状、上限、路径与内容禁区。
 * 它不定义写盘、编译、微信截图、回滚等执行步骤；那些全部属于桌面主进程。
 *
 * 用法：
 *   node scripts/frontend-code-edit-contract.cjs            # 打印契约摘要
 *   node scripts/frontend-code-edit-contract.cjs --write    # 重新生成两份模块
 *   node scripts/frontend-code-edit-contract.cjs --check    # 漂移检查（exit 1 = 有漂移）
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const CONTRACT_RELATIVE = path.join('contracts', 'frontend-code-edit.v1.json');
const CONTRACT_PATH = path.join(REPO, CONTRACT_RELATIVE);
const DESKTOP_MODULE_RELATIVE = path.join('desktop', 'frontend-reconstruct', 'code-edit-contract.generated.cjs');
const SERVER_MODULE_RELATIVE = path.join('server', 'src', 'agent', 'frontend-reconstruct', 'code-edit-contract.generated.ts');

const REQUIRED_TOP_KEYS = [
  'contractVersion',
  'proposalSchemaVersion',
  'enums',
  'limits',
  'limitNotes',
  'patterns',
  'forbiddenContentPatterns',
  'keys',
  'policies',
];

const REQUIRED_ENUMS = ['operations', 'allowedExtensions', 'turnOutcomes', 'issueCodes'];

/** 键 → code 的枚举（与 v1 契约的 enums.draftErrorCodes 同形，便于校验器按语义键取值）。 */
const REQUIRED_CODE_ENUMS = ['turnErrorCodes'];

/** 上限必须全部是正整数；其中前四个是 plan §3.2 的硬红线（ops/单文件/单轮总量/diff 行数）。 */
const REQUIRED_LIMITS = [
  'maxOperationsPerTurn',
  'maxContentBytesPerFile',
  'maxTotalContentBytesPerTurn',
  'maxUnifiedDiffLinesPerFile',
  'maxUnifiedDiffBytesPerFile',
  'maxProposalBytes',
  'maxPathChars',
  'maxSummaryChars',
  'maxExpectedChecks',
  'maxRequestIdChars',
  'roundsDefault',
  'roundsLimit',
];

/** limits 里的对象分组：code-turn 请求上限（值同样只存在于这份契约里）。 */
const REQUIRED_LIMIT_GROUPS = {
  requestLimits: [
    'maxRequestBytes',
    'maxTargetPages',
    'maxCandidateFiles',
    'maxIssues',
    'maxExcerptChars',
    'maxFileSummaryChars',
    'maxInstructionChars',
    'maxIssueMessageChars',
    'maxDigestChars',
    'maxUserTextChars',
  ],
};

/** 校验器/执行器实际引用到的 pattern；漏一个就会让生成模块缺常量。 */
const REQUIRED_PATTERNS = [
  'requestId',
  'operationPath',
  'fileExtension',
  'absolutePath',
  'dotSegment',
  'backslash',
  'controlChar',
  'checkId',
  'diffHunkHeader',
  'diffBodyLine',
  'errorCode',
];

const REQUIRED_KEYS = ['proposal', 'writeOperation', 'patchOperation', 'deleteOperation'];

/** 每种 op 的操作对象必须自带的键（缺一个就会让 payload 语义含糊）。 */
const REQUIRED_OPERATION_KEYS = {
  writeOperation: ['op', 'path', 'content'],
  patchOperation: ['op', 'path', 'unifiedDiff'],
  deleteOperation: ['op', 'path'],
};

const POLICY_OBJECT_KEYS = ['executionBoundary', 'payloadFieldByOperation', 'turnDiscipline'];

function fail(message) {
  const error = new Error(message);
  error.code = 'FRONTEND_CODE_EDIT_CONTRACT_INVALID';
  throw error;
}

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.length === 0) fail(`${label} 必须是非空数组`);
  if (new Set(value).size !== value.length) fail(`${label} 含重复项`);
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '') fail(`${label} 含非字符串空项`);
  }
}

/**
 * 读取并校验契约 JSON 自身形状；坏契约必须在这里就炸，而不是等校验器跑起来。
 * 只做「形状与内部一致性」校验，不重复声明任何业务数字（数字只来自契约本身）。
 */
function loadContract(filePath) {
  const target = filePath || CONTRACT_PATH;
  const text = fs.readFileSync(target, 'utf8');
  let contract;
  try {
    contract = JSON.parse(text);
  } catch (error) {
    fail(`${CONTRACT_RELATIVE} 不是合法 JSON：${error.message}`);
  }
  for (const key of REQUIRED_TOP_KEYS) {
    if (contract[key] === undefined) fail(`${CONTRACT_RELATIVE} 缺少顶层字段 ${key}`);
  }
  if (typeof contract.contractVersion !== 'string' || contract.contractVersion === '') {
    fail('contractVersion 必须是非空字符串');
  }
  if (typeof contract.proposalSchemaVersion !== 'string' || contract.proposalSchemaVersion === '') {
    fail('proposalSchemaVersion 必须是非空字符串');
  }

  for (const key of REQUIRED_ENUMS) assertStringArray(contract.enums[key], `enums.${key}`);
  for (const key of REQUIRED_CODE_ENUMS) {
    const value = contract.enums[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      fail(`enums.${key} 必须是「语义键 → 稳定 code」对象`);
    }
    const codes = Object.values(value);
    if (codes.length === 0) fail(`enums.${key} 不能为空`);
    if (new Set(codes).size !== codes.length) fail(`enums.${key} 含重复 code`);
    for (const [name, code] of Object.entries(value)) {
      if (typeof code !== 'string' || code === '') fail(`enums.${key}.${name} 必须是非空字符串`);
    }
  }

  for (const key of REQUIRED_LIMITS) {
    const value = contract.limits[key];
    if (!Number.isInteger(value) || value <= 0) fail(`limits.${key} 必须是正整数`);
    const note = contract.limitNotes[key];
    if (typeof note !== 'string' || note === '') fail(`limitNotes.${key} 必须写下中文上限说明`);
  }
  for (const [group, keys] of Object.entries(REQUIRED_LIMIT_GROUPS)) {
    const values = contract.limits[group];
    if (!values || typeof values !== 'object' || Array.isArray(values)) fail(`limits.${group} 必须是对象`);
    const notes = contract.limitNotes[group];
    if (!notes || typeof notes !== 'object' || Array.isArray(notes)) fail(`limitNotes.${group} 必须是对象`);
    for (const key of keys) {
      const value = values[key];
      if (!Number.isInteger(value) || value <= 0) fail(`limits.${group}.${key} 必须是正整数`);
      const note = notes[key];
      if (typeof note !== 'string' || note === '') fail(`limitNotes.${group}.${key} 必须写下中文上限说明`);
    }
  }
  if (contract.limits.maxTotalContentBytesPerTurn < contract.limits.maxContentBytesPerFile) {
    fail('limits.maxTotalContentBytesPerTurn 不得小于 maxContentBytesPerFile（单轮预算不能小于单文件上限）');
  }
  if (contract.limits.roundsDefault > contract.limits.roundsLimit) {
    fail('limits.roundsDefault 不得大于 roundsLimit');
  }
  const extraNotes = Object.keys(contract.limitNotes).filter((key) => contract.limits[key] === undefined);
  if (extraNotes.length > 0) fail(`limitNotes 出现契约里没有的上限：${extraNotes.join(', ')}`);

  for (const key of REQUIRED_PATTERNS) {
    const source = contract.patterns[key];
    if (typeof source !== 'string' || source === '') fail(`patterns.${key} 必须是非空字符串`);
    try {
      new RegExp(source);
    } catch (error) {
      fail(`patterns.${key} 不是合法正则：${error.message}`);
    }
  }
  // 路径红线自检：绝对路径 / `..` / 反斜杠必须既能被单项探测器命中，也进不了正向白名单。
  const operationPath = new RegExp(contract.patterns.operationPath);
  const absolutePath = new RegExp(contract.patterns.absolutePath);
  const dotSegment = new RegExp(contract.patterns.dotSegment);
  const backslash = new RegExp(contract.patterns.backslash);
  const redLineSamples = [
    ['/tmp/evil.wxml', absolutePath],
    ['C:/evil.wxml', absolutePath],
    ['../evil.wxml', dotSegment],
    ['src/../evil.wxml', dotSegment],
    ['src\\pages\\home\\index.wxml', backslash],
  ];
  for (const [sample, detector] of redLineSamples) {
    if (!detector.test(sample)) fail(`patterns 探测器漏判路径红线样本：${sample}`);
    if (operationPath.test(sample)) fail(`patterns.operationPath 不该放行路径红线样本：${sample}`);
  }
  if (!operationPath.test('src/pages/home/index.wxml')) fail('patterns.operationPath 拒收了合法候选内路径');

  // 错误码形状：提案级 issueCodes 与端点级 turnErrorCodes 都必须是稳定大写下划线码。
  const errorCodePattern = new RegExp(contract.patterns.errorCode);
  for (const code of contract.enums.issueCodes) {
    if (!errorCodePattern.test(code)) fail(`enums.issueCodes 含不合规 code：${code}`);
  }
  for (const [name, code] of Object.entries(contract.enums.turnErrorCodes)) {
    if (!errorCodePattern.test(code)) fail(`enums.turnErrorCodes.${name} 含不合规 code：${code}`);
  }

  const issueCodes = contract.enums.issueCodes;
  if (!Array.isArray(contract.forbiddenContentPatterns) || contract.forbiddenContentPatterns.length === 0) {
    fail('forbiddenContentPatterns 必须是非空数组');
  }
  for (const entry of contract.forbiddenContentPatterns) {
    if (!entry || typeof entry.source !== 'string' || entry.source === '') {
      fail('forbiddenContentPatterns 每项必须有非空 source');
    }
    if (!issueCodes.includes(entry.code)) fail(`forbiddenContentPatterns 的 code 不在 enums.issueCodes 内：${entry.code}`);
    try {
      new RegExp(entry.source, entry.flags || '');
    } catch (error) {
      fail(`forbiddenContentPatterns 含非法正则：${error.message}`);
    }
  }

  for (const key of REQUIRED_KEYS) assertStringArray(contract.keys[key], `keys.${key}`);
  for (const [key, required] of Object.entries(REQUIRED_OPERATION_KEYS)) {
    for (const field of required) {
      if (!contract.keys[key].includes(field)) fail(`keys.${key} 缺少必需字段 ${field}`);
    }
  }
  if (!contract.keys.proposal.includes('operations')) fail('keys.proposal 必须包含 operations');

  for (const key of POLICY_OBJECT_KEYS) {
    const value = contract.policies[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`policies.${key} 必须是对象`);
  }
  // 架构红线：契约描述的是提案，服务端不得写盘。
  if (contract.policies.executionBoundary.proposalOnly !== true) fail('policies.executionBoundary.proposalOnly 必须为 true');
  if (contract.policies.executionBoundary.serverWritesDisk !== false) fail('policies.executionBoundary.serverWritesDisk 必须为 false');
  // 唯一成功 outcome：必须是 turnOutcomes 里的取值（服务端不得自己写字符串）。
  const successOutcome = contract.policies.successOutcome;
  if (typeof successOutcome !== 'string' || !contract.enums.turnOutcomes.includes(successOutcome)) {
    fail('policies.successOutcome 必须是 enums.turnOutcomes 里的取值');
  }
  for (const op of ['write', 'patch']) {
    const field = contract.policies.payloadFieldByOperation[op];
    const keyName = `${op}Operation`;
    if (typeof field !== 'string' || !contract.keys[keyName].includes(field)) {
      fail(`policies.payloadFieldByOperation.${op} 必须指向 keys.${keyName} 里的字段`);
    }
  }
  for (const key of ['writeScopeRoots', 'forbiddenAbsolutePaths', 'forbiddenPathPrefixes']) {
    assertStringArray(contract.policies[key], `policies.${key}`);
  }
  const opEnum = contract.enums.operations;
  for (const op of opEnum) {
    const keyName = `${op}Operation`;
    if (!contract.keys[keyName]) fail(`enums.operations 的 ${op} 缺少对应 keys.${keyName}`);
  }
  return { contract, text };
}

/**
 * 行尾归一化。
 *
 * Windows 上 `core.autocrlf=true` 会把仓库里的 LF 文件检出成 CRLF，于是同一份契约会
 * 出现「磁盘是 CRLF、生成器产出 LF」的差异：逐字节比对必然飘红，sha256 也会在
 * Windows 与 Linux 上算出两个不同摘要。因此凡是参与哈希与比对的文本，统一按 LF 归一化；
 * 实际写盘仍保持生成器的原始输出。
 */
function normalizeEol(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : value;
}

function contractHash(text) {
  return crypto.createHash('sha256').update(normalizeEol(text), 'utf8').digest('hex');
}

function banner(contract, hash, surface) {
  return [
    '/**',
    ' * 本文件由 `scripts/frontend-code-edit-contract.cjs` 从 `contracts/frontend-code-edit.v1.json` 自动生成，请勿手改。',
    ` * 使用者：${surface}`,
    ` * 契约版本：${contract.contractVersion} / proposal：${contract.proposalSchemaVersion}`,
    ` * 契约摘要：sha256:${hash}`,
    ' * 重新生成：node scripts/frontend-code-edit-contract.cjs --write',
    ' */',
  ];
}

function listLiteral(values) {
  return `[${values.map((value) => JSON.stringify(value)).join(', ')}]`;
}

function regexLiteral(entry) {
  return `new RegExp(${JSON.stringify(entry.source)}${entry.flags ? `, ${JSON.stringify(entry.flags)}` : ''})`;
}

/** 契约 patterns → 生成模块里的常量名（两侧同名，只差 TS 前缀）。 */
function namedPatterns(contract) {
  const p = contract.patterns;
  return [
    ['REQUEST_ID_PATTERN', p.requestId],
    ['OPERATION_PATH_PATTERN', p.operationPath],
    ['FILE_EXTENSION_PATTERN', p.fileExtension],
    ['ABSOLUTE_PATH_PATTERN', p.absolutePath],
    ['DOT_SEGMENT_PATTERN', p.dotSegment],
    ['BACKSLASH_PATTERN', p.backslash],
    ['CONTROL_CHAR_PATTERN', p.controlChar],
    ['CHECK_ID_PATTERN', p.checkId],
    ['DIFF_HUNK_HEADER_PATTERN', p.diffHunkHeader],
    ['DIFF_BODY_LINE_PATTERN', p.diffBodyLine],
    ['ERROR_CODE_PATTERN', p.errorCode],
  ];
}

/** keys → 生成模块里的白名单常量名。 */
const KEY_CONST_NAMES = {
  proposal: 'PROPOSAL_KEYS',
  writeOperation: 'WRITE_OPERATION_KEYS',
  patchOperation: 'PATCH_OPERATION_KEYS',
  deleteOperation: 'DELETE_OPERATION_KEYS',
};

function noteText(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

/**
 * limits 渲染：数字键一行一个（带中文上限注释）；对象分组（如 requestLimits）渲染成嵌套冻结对象，
 * 保证「端点请求上限」也在同一份生成物里，服务端不需要本地字面量。
 */
function limitLines(contract, indent) {
  const lines = [];
  for (const [key, value] of Object.entries(contract.limits)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      lines.push(`${indent}${key}: Object.freeze({`);
      for (const [innerKey, innerValue] of Object.entries(value)) {
        lines.push(`${indent}  ${innerKey}: ${innerValue}, // ${noteText(contract.limitNotes[key][innerKey])}`);
      }
      lines.push(`${indent}}),`);
      continue;
    }
    lines.push(`${indent}${key}: ${value}, // ${noteText(contract.limitNotes[key])}`);
  }
  return lines;
}

/** limitNotes 渲染：与 limits 同结构（对象分组同样嵌套）。 */
function limitNoteLines(contract, indent) {
  const lines = [];
  for (const [key, value] of Object.entries(contract.limits)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      lines.push(`${indent}${key}: Object.freeze({`);
      for (const innerKey of Object.keys(value)) {
        lines.push(`${indent}  ${innerKey}: ${JSON.stringify(contract.limitNotes[key][innerKey])},`);
      }
      lines.push(`${indent}}),`);
      continue;
    }
    lines.push(`${indent}${key}: ${JSON.stringify(contract.limitNotes[key])},`);
  }
  return lines;
}

/** server 侧生成模块：`as const` 元组 + 冻结对象 + 命名正则 + 键白名单。 */
function renderServerModule(contract, hash) {
  const lines = [
    ...banner(contract, hash, 'server/src/agent/frontend-reconstruct（只做提案校验，不写盘）'),
    '',
  ];
  lines.push(`export const FRONTEND_CODE_EDIT_CONTRACT_VERSION = ${JSON.stringify(contract.contractVersion)};`);
  lines.push(`export const FRONTEND_CODE_EDIT_PROPOSAL_SCHEMA_VERSION = ${JSON.stringify(contract.proposalSchemaVersion)};`);
  lines.push('');
  lines.push(`export const FRONTEND_CODE_EDIT_OPERATIONS = ${listLiteral(contract.enums.operations)} as const;`);
  lines.push(`export const FRONTEND_CODE_EDIT_ALLOWED_EXTENSIONS = ${listLiteral(contract.enums.allowedExtensions)} as const;`);
  lines.push(`export const FRONTEND_CODE_EDIT_TURN_OUTCOMES = ${listLiteral(contract.enums.turnOutcomes)} as const;`);
  lines.push(`export const FRONTEND_CODE_EDIT_SUCCESS_OUTCOME = ${JSON.stringify(contract.policies.successOutcome)} as const;`);
  lines.push(`export const FRONTEND_CODE_EDIT_ISSUE_CODES = ${listLiteral(contract.enums.issueCodes)} as const;`);
  lines.push('/** 端点级错误码（语义键 → 稳定 code）；服务端与桌面共用这一份，不得再写本地字面量。 */');
  lines.push('export const FRONTEND_CODE_EDIT_TURN_ERROR_CODES = Object.freeze({');
  for (const [name, code] of Object.entries(contract.enums.turnErrorCodes)) {
    lines.push(`  ${name}: ${JSON.stringify(code)},`);
  }
  lines.push('} as const);');
  lines.push(`export const FRONTEND_CODE_EDIT_TURN_ERROR_CODE_VALUES = ${listLiteral(Object.values(contract.enums.turnErrorCodes))} as const;`);
  lines.push('');
  lines.push('/** 所有硬边界集中在这里；服务端只据它拒收越界提案，不在本地另写数字。 */');
  lines.push('export const FRONTEND_CODE_EDIT_LIMITS = Object.freeze({');
  for (const line of limitLines(contract, '  ')) lines.push(line);
  lines.push('} as const);');
  lines.push('');
  lines.push('/** code-turn 请求上限（= FRONTEND_CODE_EDIT_LIMITS.requestLimits，同源投影）。 */');
  lines.push('export const FRONTEND_CODE_EDIT_REQUEST_LIMITS = FRONTEND_CODE_EDIT_LIMITS.requestLimits;');
  lines.push('');
  lines.push('/** 每个上限的人话说明（与 limitNotes 同源），用于错误文案与文档。 */');
  lines.push('export const FRONTEND_CODE_EDIT_LIMIT_NOTES = Object.freeze({');
  for (const line of limitNoteLines(contract, '  ')) lines.push(line);
  lines.push('} as const);');
  lines.push('');
  lines.push('/** 执行边界：本契约只出提案；写盘/编译/微信验证/回滚都在桌面主进程。 */');
  lines.push(`export const FRONTEND_CODE_EDIT_EXECUTION_BOUNDARY = Object.freeze(${JSON.stringify(contract.policies.executionBoundary)});`);
  lines.push(`export const FRONTEND_CODE_EDIT_TURN_DISCIPLINE = Object.freeze(${JSON.stringify(contract.policies.turnDiscipline)});`);
  lines.push(`export const FRONTEND_CODE_EDIT_PAYLOAD_FIELD_BY_OPERATION = Object.freeze(${JSON.stringify(contract.policies.payloadFieldByOperation)});`);
  lines.push(`export const FRONTEND_CODE_EDIT_WRITE_SCOPE_ROOTS: readonly string[] = Object.freeze(${listLiteral(contract.policies.writeScopeRoots)});`);
  lines.push(`export const FRONTEND_CODE_EDIT_FORBIDDEN_ABSOLUTE_PATHS: readonly string[] = Object.freeze(${listLiteral(contract.policies.forbiddenAbsolutePaths)});`);
  lines.push(`export const FRONTEND_CODE_EDIT_FORBIDDEN_PATH_PREFIXES: readonly string[] = Object.freeze(${listLiteral(contract.policies.forbiddenPathPrefixes)});`);
  lines.push('');
  lines.push('/** 提案/操作对象的严格键白名单（未知键一律拒绝）。 */');
  for (const [key, name] of Object.entries(KEY_CONST_NAMES)) {
    lines.push(`export const FRONTEND_CODE_EDIT_${name} = ${listLiteral(contract.keys[key])} as const;`);
  }
  lines.push('export const FRONTEND_CODE_EDIT_OPERATION_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({');
  for (const op of contract.enums.operations) {
    lines.push(`  ${op}: FRONTEND_CODE_EDIT_${KEY_CONST_NAMES[`${op}Operation`]},`);
  }
  lines.push('});');
  lines.push('');
  lines.push('/** 标识符/路径/差异行正则；全部来自契约 patterns。 */');
  for (const [name, source] of namedPatterns(contract)) {
    lines.push(`export const FRONTEND_CODE_EDIT_${name} = new RegExp(${JSON.stringify(source)});`);
  }
  lines.push('');
  lines.push('/** 补丁正文禁区（按稳定 code 归属 enums.issueCodes）。 */');
  lines.push('export const FRONTEND_CODE_EDIT_FORBIDDEN_CONTENT_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp }> = Object.freeze([');
  for (const entry of contract.forbiddenContentPatterns) {
    lines.push(`  { code: ${JSON.stringify(entry.code)}, pattern: ${regexLiteral(entry)} },`);
  }
  lines.push(']);');
  lines.push('');
  return lines.join('\n');
}

/** desktop/scripts 侧生成模块：同源常量，CommonJS 形态。 */
function renderDesktopModule(contract, hash) {
  const lines = [
    ...banner(contract, hash, 'desktop/frontend-reconstruct（Electron 主进程：提案校验 / 沙箱应用 / 回滚）'),
  ];
  lines.push("'use strict';", '');
  lines.push(`const CONTRACT_VERSION = ${JSON.stringify(contract.contractVersion)};`);
  lines.push(`const PROPOSAL_SCHEMA_VERSION = ${JSON.stringify(contract.proposalSchemaVersion)};`);
  lines.push('');
  lines.push(`const OPERATIONS = Object.freeze(${listLiteral(contract.enums.operations)});`);
  lines.push(`const ALLOWED_EXTENSIONS = Object.freeze(${listLiteral(contract.enums.allowedExtensions)});`);
  lines.push(`const TURN_OUTCOMES = Object.freeze(${listLiteral(contract.enums.turnOutcomes)});`);
  lines.push(`const SUCCESS_OUTCOME = ${JSON.stringify(contract.policies.successOutcome)};`);
  lines.push(`const ISSUE_CODES = Object.freeze(${listLiteral(contract.enums.issueCodes)});`);
  lines.push('/** 端点级错误码（语义键 → 稳定 code）；桌面只认这一份，不再手写字符串。 */');
  lines.push('const TURN_ERROR_CODES = Object.freeze({');
  for (const [name, code] of Object.entries(contract.enums.turnErrorCodes)) {
    lines.push(`  ${name}: ${JSON.stringify(code)},`);
  }
  lines.push('});');
  lines.push(`const TURN_ERROR_CODE_VALUES = Object.freeze(${listLiteral(Object.values(contract.enums.turnErrorCodes))});`);
  lines.push('');
  lines.push('/** 所有硬边界集中在这里；任何一侧都不得再自己写数字。 */');
  lines.push('const LIMITS = Object.freeze({');
  for (const line of limitLines(contract, '  ')) lines.push(line);
  lines.push('});');
  lines.push('');
  lines.push('/** code-turn 请求上限（= LIMITS.requestLimits，同源投影）。 */');
  lines.push('const REQUEST_LIMITS = LIMITS.requestLimits;');
  lines.push('');
  lines.push('/** 每个上限的人话说明（与 limitNotes 同源）。 */');
  lines.push('const LIMIT_NOTES = Object.freeze({');
  for (const line of limitNoteLines(contract, '  ')) lines.push(line);
  lines.push('});');
  lines.push('');
  lines.push('const EXECUTION_BOUNDARY = Object.freeze(' + JSON.stringify(contract.policies.executionBoundary) + ');');
  lines.push('const TURN_DISCIPLINE = Object.freeze(' + JSON.stringify(contract.policies.turnDiscipline) + ');');
  lines.push('const PAYLOAD_FIELD_BY_OPERATION = Object.freeze(' + JSON.stringify(contract.policies.payloadFieldByOperation) + ');');
  lines.push(`const WRITE_SCOPE_ROOTS = Object.freeze(${listLiteral(contract.policies.writeScopeRoots)});`);
  lines.push(`const FORBIDDEN_ABSOLUTE_PATHS = Object.freeze(${listLiteral(contract.policies.forbiddenAbsolutePaths)});`);
  lines.push(`const FORBIDDEN_PATH_PREFIXES = Object.freeze(${listLiteral(contract.policies.forbiddenPathPrefixes)});`);
  lines.push('');
  for (const [key, name] of Object.entries(KEY_CONST_NAMES)) {
    lines.push(`const ${name} = Object.freeze(${listLiteral(contract.keys[key])});`);
  }
  lines.push('const OPERATION_KEYS_BY_OPERATION = Object.freeze({');
  for (const op of contract.enums.operations) {
    lines.push(`  ${op}: ${KEY_CONST_NAMES[`${op}Operation`]},`);
  }
  lines.push('});');
  lines.push('');
  for (const [name, source] of namedPatterns(contract)) {
    lines.push(`const ${name} = new RegExp(${JSON.stringify(source)});`);
  }
  lines.push('');
  lines.push('const FORBIDDEN_CONTENT_PATTERNS = Object.freeze([');
  for (const entry of contract.forbiddenContentPatterns) {
    lines.push(`  Object.freeze({ code: ${JSON.stringify(entry.code)}, note: ${JSON.stringify(entry.note)}, pattern: ${regexLiteral(entry)} }),`);
  }
  lines.push(']);');
  lines.push('');
  lines.push('module.exports = {');
  lines.push('  CONTRACT_VERSION,');
  lines.push('  PROPOSAL_SCHEMA_VERSION,');
  lines.push('  OPERATIONS,');
  lines.push('  ALLOWED_EXTENSIONS,');
  lines.push('  TURN_OUTCOMES,');
  lines.push('  SUCCESS_OUTCOME,');
  lines.push('  ISSUE_CODES,');
  lines.push('  TURN_ERROR_CODES,');
  lines.push('  TURN_ERROR_CODE_VALUES,');
  lines.push('  LIMITS,');
  lines.push('  REQUEST_LIMITS,');
  lines.push('  LIMIT_NOTES,');
  lines.push('  EXECUTION_BOUNDARY,');
  lines.push('  TURN_DISCIPLINE,');
  lines.push('  PAYLOAD_FIELD_BY_OPERATION,');
  lines.push('  WRITE_SCOPE_ROOTS,');
  lines.push('  FORBIDDEN_ABSOLUTE_PATHS,');
  lines.push('  FORBIDDEN_PATH_PREFIXES,');
  lines.push('  FORBIDDEN_CONTENT_PATTERNS,');
  lines.push('  OPERATION_KEYS_BY_OPERATION,');
  for (const name of Object.values(KEY_CONST_NAMES)) lines.push(`  ${name},`);
  for (const [name] of namedPatterns(contract)) lines.push(`  ${name},`);
  lines.push(`  CONTRACT_HASH: ${JSON.stringify('sha256:' + hash)},`);
  lines.push('};');
  lines.push('');
  return lines.join('\n');
}

/** 计算两份模块应有的内容；不做任何写盘。 */
function renderAll(contract, text) {
  const hash = contractHash(text);
  return {
    hash,
    files: [
      { relative: DESKTOP_MODULE_RELATIVE, content: renderDesktopModule(contract, hash) },
      { relative: SERVER_MODULE_RELATIVE, content: renderServerModule(contract, hash) },
    ],
  };
}

function resolveRoot(options) {
  return options && options.root ? path.resolve(options.root) : REPO;
}

/**
 * 漂移检查：生成值与磁盘值逐字节比对（行尾归一化后比较，避免 Windows CRLF 假阳性）。
 * `options.root` 只给测试用（在临时目录里做 --write/--check 往返），生产路径固定是仓库根。
 */
function checkGenerated(options) {
  const root = resolveRoot(options);
  const { contract, text } = loadContract(options && options.contractPath ? options.contractPath : path.join(root, CONTRACT_RELATIVE));
  const rendered = renderAll(contract, text);
  const drifted = [];
  for (const file of rendered.files) {
    const absolute = path.join(root, file.relative);
    const current = fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : null;
    if (normalizeEol(current) !== normalizeEol(file.content)) drifted.push(file.relative.split(path.sep).join('/'));
  }
  return { ok: drifted.length === 0, hash: rendered.hash, drifted };
}

function writeGenerated(options) {
  const root = resolveRoot(options);
  const { contract, text } = loadContract(options && options.contractPath ? options.contractPath : path.join(root, CONTRACT_RELATIVE));
  const rendered = renderAll(contract, text);
  for (const file of rendered.files) {
    const absolute = path.join(root, file.relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, file.content, 'utf8');
  }
  return { hash: rendered.hash, written: rendered.files.map((file) => file.relative.split(path.sep).join('/')) };
}

/**
 * 解析 CLI 参数。`--root <dir>` 只用于测试在临时目录里做「生成 → 手改 → 漂移检查」往返，
 * 生产用法只有 --write / --check（仓库根固定）。
 */
function parseArgs(argv) {
  const command = argv[0] || '';
  const rootIndex = argv.indexOf('--root');
  const root = rootIndex >= 0 ? argv[rootIndex + 1] : undefined;
  if (rootIndex >= 0 && (!root || root.startsWith('--'))) fail('--root 需要一个目录参数');
  return { command, options: root ? { root } : undefined };
}

function main(argv) {
  const { command, options } = parseArgs(argv);
  if (command === '--write') {
    const result = writeGenerated(options);
    console.log('已生成：' + result.written.join(', '));
    console.log('契约摘要：sha256:' + result.hash);
    return 0;
  }
  if (command === '--check') {
    const result = checkGenerated(options);
    if (result.ok) {
      console.log('契约无漂移：sha256:' + result.hash);
      return 0;
    }
    console.error('契约生成模块已漂移（先跑 node scripts/frontend-code-edit-contract.cjs --write）：');
    for (const file of result.drifted) console.error('  - ' + file);
    return 1;
  }
  const { contract } = loadContract();
  console.log('契约：' + contract.contractVersion + ' / proposal：' + contract.proposalSchemaVersion);  console.log('操作：' + contract.enums.operations.join(' / '));
  console.log(
    '硬上限：ops<='
      + contract.limits.maxOperationsPerTurn
      + ' / 单文件<=' + contract.limits.maxContentBytesPerFile
      + 'B / 单轮<=' + contract.limits.maxTotalContentBytesPerTurn
      + 'B / diff<=' + contract.limits.maxUnifiedDiffLinesPerFile + '行',
  );
  console.log('用法：--write 生成 / --check 漂移检查');
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  REPO,
  CONTRACT_PATH,
  CONTRACT_RELATIVE,
  DESKTOP_MODULE_RELATIVE,
  SERVER_MODULE_RELATIVE,
  loadContract,
  renderAll,
  checkGenerated,
  writeGenerated,
  contractHash,
  normalizeEol,
  parseArgs,
  main,
};
