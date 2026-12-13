'use strict';

/**
 * T0：frontend-code-edit.v1（code-edit.v1 补丁提案）契约、生成器与漂移检查。
 *
 * 覆盖四件事：
 * 1. 契约源结构自洽：顶层 contractVersion/enums/limits/patterns/keys/policies 齐全，正则都能编译；
 * 2. 硬红线与 plan §3.2 一致：单轮 operations ≤ 8、单文件 content ≤ 16384 字节、单轮总量 ≤ 49152 字节、
 *    unifiedDiff 行数上限存在且带中文说明；契约里不出现任何写盘执行语义（服务端只出提案）；
 * 3. 生成物与契约同源：两份 generated 逐字节等于重新渲染的结果，`--check` 在任一被手改时退出码非 0 并点名文件；
 * 4. 用生成常量本身裁决提案：合法提案通过，越界（ops 数/单文件/单轮总量/diff 行数）与非法 op/路径被拒。
 *
 * 注意：本文件里的 `validateProposal` 只是**契约自测的参考实现**（纯内存、不碰磁盘），
 * 用来证明「契约里的常量足以裁决合法与非法提案」。正式的沙箱执行器在 T2
 * （desktop/frontend-reconstruct/code-edit.cjs）里，且必须复用同一份 generated 常量。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const codeEditTool = require('../scripts/frontend-code-edit-contract.cjs');
const codeEdit = require('../desktop/frontend-reconstruct/code-edit-contract.generated.cjs');

const REPO = path.resolve(__dirname, '..');

function read(relative) {
  return fs.readFileSync(path.join(REPO, relative), 'utf8');
}

/** 与 plan §3.2 对齐的硬红线；只在这里登记一次期望值，用于守住契约不被悄悄放宽。 */
const PLAN_HARD_LIMITS = {
  maxOperationsPerTurn: 8,
  maxContentBytesPerFile: 16384,
  maxTotalContentBytesPerTurn: 49152,
};

/**
 * 端点级事实的「冻结期望值」：这是**故意**在测试里写死的第二份，用来锁住 wire 行为。
 * 契约里的取值必须与 T1 已上线的实现逐字一致（不得改名、不得新增、不得改数字）。
 */
const EXPECTED_TURN_ERROR_CODES = {
  requestInvalid: 'CODE_TURN_REQUEST_INVALID',
  contractMismatch: 'CODE_TURN_CONTRACT_MISMATCH',
  targetPagesUnsupported: 'CODE_TURN_TARGET_PAGES_UNSUPPORTED',
  imageRequired: 'CODE_TURN_IMAGE_REQUIRED',
  imageInvalid: 'CODE_TURN_IMAGE_INVALID',
  imageTooLarge: 'CODE_TURN_IMAGE_TOO_LARGE',
  imageTypeUnsupported: 'CODE_TURN_IMAGE_TYPE_UNSUPPORTED',
  modelUnavailable: 'CODE_TURN_MODEL_UNAVAILABLE',
  modelTruncated: 'CODE_TURN_MODEL_TRUNCATED',
  timeLimit: 'CODE_TURN_TIME_LIMIT',
  aborted: 'CODE_TURN_ABORTED',
  responseInvalid: 'CODE_TURN_RESPONSE_INVALID',
};

const EXPECTED_REQUEST_LIMITS = {
  maxRequestBytes: 2097152,
  maxTargetPages: 8,
  maxCandidateFiles: 32,
  maxIssues: 16,
  maxExcerptChars: 600,
  // 2026-12-14：目标页正文下发（模型要看得见要改的页面，否则只能盲写）。
  maxFileContentChars: 12000,
  maxTotalFileContentChars: 16000,
  maxFileSummaryChars: 160,
  maxInstructionChars: 600,
  maxIssueMessageChars: 240,
  maxDigestChars: 71,
  maxUserTextChars: 30000,
};

function bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

function fail(code) {
  return { ok: false, code };
}

/**
 * 参考实现：纯内存校验 code-edit.v1 提案，全部数字/正则/白名单都取自 generated 常量。
 * 返回 { ok: true } 或 { ok: false, code }，code ∈ ISSUE_CODES。
 */
function validateProposal(proposal) {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return fail('CODE_EDIT_SCHEMA_INVALID');
  for (const key of Object.keys(proposal)) {
    if (!codeEdit.PROPOSAL_KEYS.includes(key)) return fail('CODE_EDIT_SCHEMA_INVALID');
  }
  if (proposal.contractVersion !== codeEdit.CONTRACT_VERSION) return fail('CODE_EDIT_SCHEMA_INVALID');
  if (typeof proposal.requestId !== 'string' || proposal.requestId.length > codeEdit.LIMITS.maxRequestIdChars) {
    return fail('CODE_EDIT_SCHEMA_INVALID');
  }
  if (!codeEdit.REQUEST_ID_PATTERN.test(proposal.requestId)) return fail('CODE_EDIT_SCHEMA_INVALID');
  if (proposal.summary !== undefined) {
    if (typeof proposal.summary !== 'string') return fail('CODE_EDIT_SCHEMA_INVALID');
    if (proposal.summary.length > codeEdit.LIMITS.maxSummaryChars) return fail('CODE_EDIT_SUMMARY_TOO_LONG');
  }
  if (proposal.expectedChecks !== undefined) {
    if (!Array.isArray(proposal.expectedChecks)) return fail('CODE_EDIT_SCHEMA_INVALID');
    if (proposal.expectedChecks.length > codeEdit.LIMITS.maxExpectedChecks) return fail('CODE_EDIT_SCHEMA_INVALID');
    for (const check of proposal.expectedChecks) {
      if (typeof check !== 'string' || !codeEdit.CHECK_ID_PATTERN.test(check)) return fail('CODE_EDIT_SCHEMA_INVALID');
    }
  }
  if (!Array.isArray(proposal.operations) || proposal.operations.length === 0) return fail('CODE_EDIT_SCHEMA_INVALID');
  if (proposal.operations.length > codeEdit.LIMITS.maxOperationsPerTurn) return fail('CODE_EDIT_TOO_MANY_OPERATIONS');

  let totalBytes = 0;
  for (const operation of proposal.operations) {
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) return fail('CODE_EDIT_SCHEMA_INVALID');
    const op = operation.op;
    if (typeof op !== 'string' || !codeEdit.OPERATIONS.includes(op)) return fail('CODE_EDIT_OPERATION_UNKNOWN');
    const allowed = codeEdit.OPERATION_KEYS_BY_OPERATION[op];
    for (const key of Object.keys(operation)) {
      if (!allowed.includes(key)) return fail('CODE_EDIT_OPERATION_FIELDS_INVALID');
    }
    for (const key of allowed) {
      if (operation[key] === undefined) return fail('CODE_EDIT_OPERATION_FIELDS_INVALID');
    }
    const verdict = validatePath(operation.path);
    if (verdict) return verdict;
    const payloadField = codeEdit.PAYLOAD_FIELD_BY_OPERATION[op];
    if (!payloadField) continue;
    const payload = operation[payloadField];
    if (typeof payload !== 'string') return fail('CODE_EDIT_SCHEMA_INVALID');
    // 换行/制表符是补丁正文的合法字符（diff 与源码都靠它），其余控制字符一律算编码非法。
    if (codeEdit.CONTROL_CHAR_PATTERN.test(payload.replace(/[\n\r\t]/g, ''))) {
      return fail('CODE_EDIT_ENCODING_INVALID');
    }
    for (const entry of codeEdit.FORBIDDEN_CONTENT_PATTERNS) {
      if (entry.pattern.test(payload)) return fail(entry.code);
    }
    if (op === 'write') {
      if (bytes(payload) > codeEdit.LIMITS.maxContentBytesPerFile) return fail('CODE_EDIT_CONTENT_TOO_LARGE');
    } else {
      const diffVerdict = validateDiff(payload);
      if (diffVerdict) return diffVerdict;
    }
    totalBytes += bytes(payload);
  }
  if (totalBytes > codeEdit.LIMITS.maxTotalContentBytesPerTurn) return fail('CODE_EDIT_TURN_BUDGET_EXCEEDED');
  return { ok: true };
}

/** 路径必须是「候选目录内的相对 POSIX 路径」；绝对路径 / .. / 反斜杠 / 越界前缀全部拒收。 */
function validatePath(candidate) {
  if (typeof candidate !== 'string' || candidate === '') return fail('CODE_EDIT_SCHEMA_INVALID');
  if (codeEdit.CONTROL_CHAR_PATTERN.test(candidate)) return fail('CODE_EDIT_ENCODING_INVALID');
  if (codeEdit.ABSOLUTE_PATH_PATTERN.test(candidate)) return fail('CODE_EDIT_PATH_ABSOLUTE');
  if (codeEdit.BACKSLASH_PATTERN.test(candidate)) return fail('CODE_EDIT_PATH_BACKSLASH');
  if (codeEdit.DOT_SEGMENT_PATTERN.test(candidate)) return fail('CODE_EDIT_PATH_TRAVERSAL');
  if (candidate.length > codeEdit.LIMITS.maxPathChars) return fail('CODE_EDIT_PATH_OUT_OF_SCOPE');
  if (!codeEdit.OPERATION_PATH_PATTERN.test(candidate)) return fail('CODE_EDIT_PATH_OUT_OF_SCOPE');
  if (codeEdit.FORBIDDEN_ABSOLUTE_PATHS.includes(candidate)) return fail('CODE_EDIT_PATH_FORBIDDEN');
  for (const prefix of codeEdit.FORBIDDEN_PATH_PREFIXES) {
    if (candidate.startsWith(prefix)) return fail('CODE_EDIT_PATH_FORBIDDEN');
  }
  if (!codeEdit.WRITE_SCOPE_ROOTS.some((root) => candidate.startsWith(root))) return fail('CODE_EDIT_PATH_OUT_OF_SCOPE');
  if (!codeEdit.ALLOWED_EXTENSIONS.some((extension) => codeEdit.FILE_EXTENSION_PATTERN.test(candidate) && candidate.endsWith(extension))) {
    return fail('CODE_EDIT_EXTENSION_UNSUPPORTED');
  }
  return null;
}

/** unifiedDiff：必须首行是 hunk 头，其余行只能是 +/-/空格开头，且行数与字节数在上限内。 */
function validateDiff(diff) {
  const lines = diff.split('\n');
  if (lines.length > codeEdit.LIMITS.maxUnifiedDiffLinesPerFile) return fail('CODE_EDIT_DIFF_TOO_LARGE');
  if (bytes(diff) > codeEdit.LIMITS.maxUnifiedDiffBytesPerFile) return fail('CODE_EDIT_DIFF_TOO_LARGE');
  if (!codeEdit.DIFF_HUNK_HEADER_PATTERN.test(lines[0])) return fail('CODE_EDIT_DIFF_MALFORMED');
  for (const line of lines.slice(1)) {
    if (line === '') continue;
    if (codeEdit.DIFF_HUNK_HEADER_PATTERN.test(line)) continue;
    if (!codeEdit.DIFF_BODY_LINE_PATTERN.test(line)) return fail('CODE_EDIT_DIFF_MALFORMED');
  }
  return null;
}

function legalProposal() {
  return {
    contractVersion: codeEdit.CONTRACT_VERSION,
    requestId: 'fr-code-edit-0001',
    baseTurn: 1,
    operations: [
      { op: 'write', path: 'pages/home/index.wxml', content: '<view class="hero">兰湘子</view>' },
      { op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: '@@ -1,3 +1,4 @@\n .hero {\n-  background: #fff;\n+  background: linear-gradient(180deg, #d21 0%, #810 100%);\n }' },
      { op: 'delete', path: 'pages/home/unused.json' },
    ],
    summary: 'hero 改竖向渐变 + 左下两行文案',
    expectedChecks: ['home.heroGradient', 'home.goMenu'],
  };
}

test('契约源：顶层字段/版本/枚举/上限/正则/键/策略齐全', () => {
  const { contract } = codeEditTool.loadContract();
  for (const key of ['contractVersion', 'enums', 'limits', 'patterns', 'keys', 'policies']) {
    assert.ok(contract[key] !== undefined, '缺少顶层字段：' + key);
  }
  assert.strictEqual(contract.contractVersion, 'frontend-code-edit.v1');
  assert.strictEqual(contract.proposalSchemaVersion, 'code-edit.v1');
  assert.deepStrictEqual(contract.enums.operations, ['write', 'patch', 'delete']);
  for (const key of ['operations', 'allowedExtensions', 'turnOutcomes', 'issueCodes']) {
    assert.ok(Array.isArray(contract.enums[key]) && contract.enums[key].length > 0, 'enums 缺少：' + key);
  }
  for (const key of ['proposal', 'writeOperation', 'patchOperation', 'deleteOperation']) {
    assert.ok(Array.isArray(contract.keys[key]) && contract.keys[key].length > 0, 'keys 缺少：' + key);
  }
  for (const [name, source] of Object.entries(contract.patterns)) {
    assert.doesNotThrow(() => new RegExp(source), 'patterns.' + name + ' 不是合法正则');
  }
  assert.strictEqual(contract.policies.executionBoundary.proposalOnly, true);
  assert.strictEqual(contract.policies.executionBoundary.serverWritesDisk, false);
  assert.deepStrictEqual(contract.policies.payloadFieldByOperation, { write: 'content', patch: 'unifiedDiff' });
});

test('契约不含写盘执行语义：只有提案形状/上限/禁区，执行留给桌面主进程', () => {
  const { contract } = codeEditTool.loadContract();
  // 只扫结构与枚举（$comment 里出现 applied 是在声明「永不返回 applied」，属红线说明）。
  const raw = JSON.stringify({ enums: contract.enums, limits: contract.limits, keys: contract.keys, policies: contract.policies });
  // 契约里不允许出现「服务端自己落盘/自建目录」这类执行语义字段。
  for (const forbidden of ['"applied"', 'writeFile', 'mkdir', 'dstPath', 'outputDir', 'commit', 'rollback']) {
    assert.ok(!raw.includes(forbidden), '契约出现了执行语义字段：' + forbidden);
  }
  assert.strictEqual(contract.policies.executionBoundary.desktopMainProcessApplies, true);
  // 2026-12-13：微信实时验收下线，脚本结论不再卡采用/导出。
  assert.strictEqual(contract.policies.executionBoundary.adoptRequiresRuntimePass, false);
  assert.strictEqual(contract.policies.executionBoundary.runtimeUnavailableMeansBlocked, false);
  assert.strictEqual(contract.policies.executionBoundary.userAcceptsCandidate, true);
  assert.strictEqual(contract.policies.executionBoundary.acceptanceScriptGated, false);
  assert.ok(
    contract.enums.turnOutcomes.includes('truncated') && contract.enums.turnOutcomes.includes('rejected'),
    'turnOutcomes 必须能如实表达 truncated/rejected',
  );
  assert.ok(!contract.enums.turnOutcomes.includes('applied'), 'turnOutcomes 不得包含 applied');
});

test('硬上限与 plan §3.2 一致，且每个上限都有中文说明', () => {
  for (const [key, expected] of Object.entries(PLAN_HARD_LIMITS)) {
    assert.strictEqual(codeEdit.LIMITS[key], expected, key + ' 与 plan §3.2 不一致');
    assert.strictEqual(codeEdit.LIMITS[key], require('../contracts/frontend-code-edit.v1.json').limits[key]);
    assert.match(codeEdit.LIMIT_NOTES[key], /[\u4e00-\u9fa5]/, key + ' 缺少中文说明');
  }
  assert.ok(Number.isInteger(codeEdit.LIMITS.maxUnifiedDiffLinesPerFile), 'unifiedDiff 行数上限缺失');
  assert.ok(codeEdit.LIMITS.maxUnifiedDiffLinesPerFile > 0);
  assert.match(codeEdit.LIMIT_NOTES.maxUnifiedDiffLinesPerFile, /行/);
  assert.ok(codeEdit.LIMITS.maxTotalContentBytesPerTurn >= codeEdit.LIMITS.maxContentBytesPerFile);
  assert.ok(codeEdit.LIMITS.roundsDefault <= codeEdit.LIMITS.roundsLimit);
});

test('端点级错误码与请求上限进契约：取值与既有实现一致，服务端不再抄写', () => {
  const { contract } = codeEditTool.loadContract();
  // 值必须与 T1 已上线实现完全一致（不新增、不改名、不改数字）。
  assert.deepStrictEqual(contract.enums.turnErrorCodes, EXPECTED_TURN_ERROR_CODES);
  assert.deepStrictEqual(contract.limits.requestLimits, EXPECTED_REQUEST_LIMITS);
  for (const key of Object.keys(EXPECTED_REQUEST_LIMITS)) {
    assert.match(
      contract.limitNotes.requestLimits[key],
      /[\u4e00-\u9fa5]/,
      'limitNotes.requestLimits.' + key + ' 缺少中文说明',
    );
  }
  for (const code of Object.values(contract.enums.turnErrorCodes)) {
    assert.match(code, new RegExp(contract.patterns.errorCode), '端点错误码形状不合契约：' + code);
  }
  assert.strictEqual(contract.policies.successOutcome, 'proposal');
  assert.ok(contract.enums.turnOutcomes.includes(contract.policies.successOutcome), 'successOutcome 必须在 turnOutcomes 内');
  // 成功 outcome 不得是 applied（服务端只出提案）。
  assert.ok(!contract.enums.turnOutcomes.includes('applied'));

  // 桌面/服务端两份生成物都必须能看到同一份端点事实。
  assert.deepStrictEqual({ ...codeEdit.TURN_ERROR_CODES }, EXPECTED_TURN_ERROR_CODES);
  assert.deepStrictEqual({ ...codeEdit.REQUEST_LIMITS }, EXPECTED_REQUEST_LIMITS);
  assert.strictEqual(codeEdit.SUCCESS_OUTCOME, 'proposal');
  const serverModule = read(codeEditTool.SERVER_MODULE_RELATIVE);
  for (const code of Object.values(EXPECTED_TURN_ERROR_CODES)) {
    assert.ok(serverModule.includes('"' + code + '"'), 'server 生成模块缺少端点错误码：' + code);
  }
  for (const [key, value] of Object.entries(EXPECTED_REQUEST_LIMITS)) {
    assert.ok(serverModule.includes(key + ': ' + value + ','), 'server 生成模块缺少请求上限：' + key);
  }

  // 服务端源文件不得再写同义字面量，必须从生成物取值。
  const schemaSource = read(path.join('server', 'src', 'agent', 'frontend-reconstruct', 'code-edit-schema.ts'));
  const promptSource = read(path.join('server', 'src', 'agent', 'frontend-reconstruct', 'code-turn-prompt.ts'));
  assert.match(schemaSource, /from '\.\/code-edit-contract\.generated'/);
  for (const name of [
    'FRONTEND_CODE_EDIT_REQUEST_LIMITS',
    'FRONTEND_CODE_EDIT_TURN_ERROR_CODES',
    'FRONTEND_CODE_EDIT_SUCCESS_OUTCOME',
  ]) {
    assert.ok(schemaSource.includes(name), 'code-edit-schema.ts 必须引用 ' + name);
  }
  assert.ok(schemaSource.includes('FRONTEND_CODE_EDIT_REQUEST_LIMITS'), 'code-edit-schema.ts 必须引用请求上限常量');
  // 提示词侧允许经由 code-edit-schema 的转发别名（`CODE_TURN_REQUEST_LIMITS = { ...FRONTEND_CODE_EDIT_REQUEST_LIMITS }`）
  // 取值，不必直接 import 生成物；真正要守的是"不许手抄字面量"，由下面的字面量断言逐项把关。
  assert.ok(
    promptSource.includes('FRONTEND_CODE_EDIT_REQUEST_LIMITS') || promptSource.includes('CODE_TURN_REQUEST_LIMITS'),
    'code-turn-prompt.ts 必须引用请求上限常量（生成物或其服务端转发别名）',
  );
  for (const [name, source] of [
    ['code-edit-schema.ts', schemaSource],
    ['code-turn-prompt.ts', promptSource],
  ]) {
    for (const literal of [/[^\d_]600(?![\d_])/, /[^\d_]160(?![\d_])/, /[^\d_]20_?000(?![\d_])/, /2 \* 1024 \* 1024/]) {
      assert.ok(!literal.test(source), `${name} 仍出现应来自契约的字面量：${literal}`);
    }
    assert.ok(!/['"]proposal['"]/.test(source), `${name} 仍手写 'proposal' 字面量`);
  }
  // CODE_TURN_ERROR_CODES 必须是生成物的别名，而不是本地重新拼的对象。
  assert.ok(!/CODE_TURN_ERROR_CODES = Object\.freeze\(/.test(schemaSource), 'CODE_TURN_ERROR_CODES 仍是本地对象');
});

test('生成物与契约同源：零漂移 + 两份 generated 常量一致', () => {
  const result = codeEditTool.checkGenerated();
  assert.deepStrictEqual(result.drifted, []);
  assert.strictEqual(result.ok, true);

  const { contract } = codeEditTool.loadContract();
  assert.strictEqual(codeEdit.CONTRACT_HASH, 'sha256:' + result.hash);
  assert.strictEqual(result.hash, codeEditTool.contractHash(read(codeEditTool.CONTRACT_RELATIVE)));
  assert.strictEqual(codeEdit.CONTRACT_VERSION, contract.contractVersion);
  assert.strictEqual(codeEdit.PROPOSAL_SCHEMA_VERSION, contract.proposalSchemaVersion);
  assert.deepStrictEqual([...codeEdit.OPERATIONS], contract.enums.operations);
  assert.deepStrictEqual([...codeEdit.ISSUE_CODES], contract.enums.issueCodes);
  assert.deepStrictEqual({ ...codeEdit.LIMITS }, contract.limits);
  assert.deepStrictEqual({ ...codeEdit.LIMIT_NOTES }, contract.limitNotes);
  assert.deepStrictEqual({ ...codeEdit.EXECUTION_BOUNDARY }, contract.policies.executionBoundary);
  assert.deepStrictEqual({ ...codeEdit.PAYLOAD_FIELD_BY_OPERATION }, contract.policies.payloadFieldByOperation);
  assert.deepStrictEqual([...codeEdit.WRITE_SCOPE_ROOTS], contract.policies.writeScopeRoots);
  assert.deepStrictEqual([...codeEdit.PROPOSAL_KEYS], contract.keys.proposal);
  // 端点级事实也必须同源：错误码对象、请求上限分组、唯一成功 outcome。
  assert.deepStrictEqual({ ...codeEdit.TURN_ERROR_CODES }, contract.enums.turnErrorCodes);
  assert.deepStrictEqual([...codeEdit.TURN_ERROR_CODE_VALUES], Object.values(contract.enums.turnErrorCodes));
  assert.deepStrictEqual({ ...codeEdit.REQUEST_LIMITS }, contract.limits.requestLimits);
  assert.strictEqual(codeEdit.REQUEST_LIMITS, codeEdit.LIMITS.requestLimits);
  assert.strictEqual(codeEdit.SUCCESS_OUTCOME, contract.policies.successOutcome);

  // server 侧：同一次生成、同一摘要、同一组数字（两份 generated 不得分叉）。
  const serverModule = read(codeEditTool.SERVER_MODULE_RELATIVE);
  assert.match(serverModule, /自动生成，请勿手改/);
  assert.match(read(codeEditTool.DESKTOP_MODULE_RELATIVE), /自动生成，请勿手改/);
  assert.ok(serverModule.includes('sha256:' + result.hash), 'server 生成模块摘要不一致');
  assert.ok(
    serverModule.includes('export const FRONTEND_CODE_EDIT_CONTRACT_VERSION = ' + JSON.stringify(contract.contractVersion) + ';'),
  );
  for (const [key, value] of Object.entries(contract.limits)) {
    if (value && typeof value === 'object') {
      // 对象分组（requestLimits）：server 侧渲染成嵌套冻结对象，逐键比对。
      assert.match(serverModule, new RegExp('^  ' + key + ': Object\\.freeze\\(\\{', 'm'), 'server 生成模块缺少上限分组：' + key);
      for (const [innerKey, innerValue] of Object.entries(value)) {
        assert.match(
          serverModule,
          new RegExp('^    ' + innerKey + ': ' + innerValue + ',', 'm'),
          `server 生成模块缺少或写错上限：${key}.${innerKey}`,
        );
      }
      continue;
    }
    assert.match(
      serverModule,
      new RegExp('^  ' + key + ': ' + value + ',', 'm'),
      'server 生成模块缺少或写错上限：' + key,
    );
  }
  for (const op of contract.enums.operations) {
    assert.ok(
      serverModule.includes(`${op}: FRONTEND_CODE_EDIT_${op.toUpperCase()}_OPERATION_KEYS`),
      'server 生成模块缺少 op 键白名单：' + op,
    );
  }
  assert.ok(serverModule.includes('"serverWritesDisk":false'), 'server 模块必须写明服务端不写盘');
  assert.match(serverModule, /export const FRONTEND_CODE_EDIT_SUCCESS_OUTCOME = "proposal" as const;/);
  assert.ok(serverModule.includes('requestInvalid: "CODE_TURN_REQUEST_INVALID"'), 'server 模块缺端点错误码');
  assert.ok(
    serverModule.includes('export const FRONTEND_CODE_EDIT_REQUEST_LIMITS = FRONTEND_CODE_EDIT_LIMITS.requestLimits;'),
    'server 模块缺 requestLimits 投影',
  );
});

test('--check 能拦截手改：任一 generated 被改都退出码非 0 并点名文件', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'code-edit-contract-'));
  const originalError = console.error;
  const originalLog = console.log;
  console.log = () => {};
  try {
    fs.mkdirSync(path.join(tmpRoot, path.dirname(codeEditTool.CONTRACT_RELATIVE)), { recursive: true });
    fs.copyFileSync(codeEditTool.CONTRACT_PATH, path.join(tmpRoot, codeEditTool.CONTRACT_RELATIVE));

    // --write 在临时根上生成两份模块，随后 --check 必须通过。
    const written = codeEditTool.writeGenerated({ root: tmpRoot });
    assert.deepStrictEqual(written.written, [
      'desktop/frontend-reconstruct/code-edit-contract.generated.cjs',
      'server/src/agent/frontend-reconstruct/code-edit-contract.generated.ts',
    ]);
    assert.strictEqual(codeEditTool.main(['--check', '--root', tmpRoot]), 0);

    // 手改桌面侧生成物 → 退出码 1 且点名该文件。
    const desktopPath = path.join(tmpRoot, codeEditTool.DESKTOP_MODULE_RELATIVE);
    const desktopOriginal = fs.readFileSync(desktopPath, 'utf8');
    fs.writeFileSync(desktopPath, desktopOriginal.replace('maxOperationsPerTurn: 8', 'maxOperationsPerTurn: 9'), 'utf8');
    const errors = [];
    console.error = (message) => errors.push(String(message));
    assert.strictEqual(codeEditTool.main(['--check', '--root', tmpRoot]), 1);
    const desktopReport = errors.join('\n');
    assert.ok(desktopReport.includes('desktop/frontend-reconstruct/code-edit-contract.generated.cjs'), desktopReport);
    assert.ok(!desktopReport.includes('server/src/agent/frontend-reconstruct/code-edit-contract.generated.ts'));

    // 手改服务端侧生成物 → 同样被拦并点名服务端文件。
    fs.writeFileSync(desktopPath, desktopOriginal, 'utf8');
    const serverPath = path.join(tmpRoot, codeEditTool.SERVER_MODULE_RELATIVE);
    const serverOriginal = fs.readFileSync(serverPath, 'utf8');
    fs.writeFileSync(serverPath, serverOriginal + '\n// hand edit\n', 'utf8');
    errors.length = 0;
    assert.strictEqual(codeEditTool.main(['--check', '--root', tmpRoot]), 1);
    assert.ok(errors.join('\n').includes('server/src/agent/frontend-reconstruct/code-edit-contract.generated.ts'));

    // 恢复后再次通过（证明漂移判定只认逐字节差异，不会假阳性）。
    fs.writeFileSync(serverPath, serverOriginal, 'utf8');
    errors.length = 0;
    assert.strictEqual(codeEditTool.main(['--check', '--root', tmpRoot]), 0);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('合法提案通过（write + patch + delete，路径均在候选内）', () => {
  assert.deepStrictEqual(validateProposal(legalProposal()), { ok: true });
  const deleteOnly = { contractVersion: codeEdit.CONTRACT_VERSION, requestId: 'fr-code-edit-0002', operations: [{ op: 'delete', path: 'components/card/index.json' }] };
  assert.deepStrictEqual(validateProposal(deleteOnly), { ok: true });
});

test('越界被拒：ops 数 / 单文件 content / 单轮总字节 / diff 行数', () => {
  const tooMany = { contractVersion: codeEdit.CONTRACT_VERSION, requestId: 'fr-over-ops', operations: [] };
  for (let index = 0; index <= codeEdit.LIMITS.maxOperationsPerTurn; index += 1) {
    tooMany.operations.push({ op: 'write', path: `pages/home/part-${index}.wxss`, content: '.a{color:#333}' });
  }
  assert.strictEqual(tooMany.operations.length, codeEdit.LIMITS.maxOperationsPerTurn + 1);
  assert.deepStrictEqual(validateProposal(tooMany), { ok: false, code: 'CODE_EDIT_TOO_MANY_OPERATIONS' });

  const oversizedFile = {
    contractVersion: codeEdit.CONTRACT_VERSION,
    requestId: 'fr-over-file',
    operations: [{ op: 'write', path: 'pages/home/index.wxml', content: 'x'.repeat(codeEdit.LIMITS.maxContentBytesPerFile + 1) }],
  };
  assert.deepStrictEqual(validateProposal(oversizedFile), { ok: false, code: 'CODE_EDIT_CONTENT_TOO_LARGE' });

  // 每个文件都在单文件上限内，但合计超过单轮总字节上限。
  const chunkBytes = Math.min(codeEdit.LIMITS.maxContentBytesPerFile, Math.ceil(codeEdit.LIMITS.maxTotalContentBytesPerTurn / 4) + 1);
  const totalOverflow = { contractVersion: codeEdit.CONTRACT_VERSION, requestId: 'fr-over-total', operations: [] };
  for (let index = 0; index < 4; index += 1) {
    totalOverflow.operations.push({ op: 'write', path: `pages/home/chunk-${index}.wxss`, content: 'y'.repeat(chunkBytes) });
  }
  assert.ok(chunkBytes <= codeEdit.LIMITS.maxContentBytesPerFile);
  assert.ok(totalOverflow.operations.length <= codeEdit.LIMITS.maxOperationsPerTurn);
  assert.deepStrictEqual(validateProposal(totalOverflow), { ok: false, code: 'CODE_EDIT_TURN_BUDGET_EXCEEDED' });

  const diffLines = [];
  diffLines.push('@@ -1,1 +1,1 @@');
  for (let index = 0; index <= codeEdit.LIMITS.maxUnifiedDiffLinesPerFile; index += 1) diffLines.push(' .a{}');
  const oversizedDiff = {
    contractVersion: codeEdit.CONTRACT_VERSION,
    requestId: 'fr-over-diff',
    operations: [{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: diffLines.join('\n') }],
  };
  assert.ok(diffLines.length > codeEdit.LIMITS.maxUnifiedDiffLinesPerFile);
  assert.deepStrictEqual(validateProposal(oversizedDiff), { ok: false, code: 'CODE_EDIT_DIFF_TOO_LARGE' });
});

test('非法 op / 非法路径被拒（绝对路径、..、反斜杠、越界目录、受保护文件）', () => {
  const base = { contractVersion: codeEdit.CONTRACT_VERSION, requestId: 'fr-bad' };
  const proposalWith = (operation) => ({ ...base, operations: [operation] });

  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'rename', path: 'pages/home/index.wxml', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_OPERATION_UNKNOWN' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: 'pages/home/index.wxml', content: 'x', mode: 'append' })),
    { ok: false, code: 'CODE_EDIT_OPERATION_FIELDS_INVALID' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'delete', path: 'pages/home/index.wxml', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_OPERATION_FIELDS_INVALID' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: '/tmp/evil.wxml', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_PATH_ABSOLUTE' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: 'C:/evil.wxml', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_PATH_ABSOLUTE' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: '../../templates/base/index.wxml', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_PATH_TRAVERSAL' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: 'pages/../app.json', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_PATH_TRAVERSAL' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: 'src\\pages\\home\\index.wxml', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_PATH_BACKSLASH' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: 'app.json', content: '{}' })),
    { ok: false, code: 'CODE_EDIT_PATH_FORBIDDEN' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: 'templates/base/1.0.0/src/app.json', content: '{}' })),
    { ok: false, code: 'CODE_EDIT_PATH_FORBIDDEN' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: 'docs/notes.md', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_PATH_OUT_OF_SCOPE' },
  );
  assert.deepStrictEqual(
    validateProposal(proposalWith({ op: 'write', path: 'pages/home/index.exe', content: 'x' })),
    { ok: false, code: 'CODE_EDIT_EXTENSION_UNSUPPORTED' },
  );
  // 法路径样例仍要通过，证明上面拒收是路径规则而不是误伤。
  assert.deepStrictEqual(validateProposal(proposalWith({ op: 'write', path: 'components/card/index.wxml', content: 'x' })), { ok: true });
});

test('非法补丁正文被拒（eval / 外部 require / 明文密钥 / 畸形 diff）', () => {
  const base = { contractVersion: codeEdit.CONTRACT_VERSION, requestId: 'fr-bad-content' };
  const writeWith = (content) => ({ ...base, operations: [{ op: 'write', path: 'pages/home/index.js', content }] });
  assert.deepStrictEqual(validateProposal(writeWith('const a = eval("1+1");')), { ok: false, code: 'CODE_EDIT_FORBIDDEN_CONTENT' });
  assert.deepStrictEqual(validateProposal(writeWith("const _ = require('lodash');")), { ok: false, code: 'CODE_EDIT_FORBIDDEN_CONTENT' });
  assert.deepStrictEqual(validateProposal(writeWith("const _ = require('./local.js');")), { ok: true });
  assert.deepStrictEqual(validateProposal(writeWith('const apiKey = "sk-test";')), { ok: false, code: 'CODE_EDIT_FORBIDDEN_CONTENT' });
  assert.deepStrictEqual(
    validateProposal({ ...base, operations: [{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: 'hero { color: red; }' }] }),
    { ok: false, code: 'CODE_EDIT_DIFF_MALFORMED' },
  );
});
