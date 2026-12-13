/**
 * 本文件由 `scripts/frontend-code-edit-contract.cjs` 从 `contracts/frontend-code-edit.v1.json` 自动生成，请勿手改。
 * 使用者：server/src/agent/frontend-reconstruct（只做提案校验，不写盘）
 * 契约版本：frontend-code-edit.v1 / proposal：code-edit.v1
 * 契约摘要：sha256:81465c524026b5113667aa9acf21c206dff1238b879751ab83b9539a81e03269
 * 重新生成：node scripts/frontend-code-edit-contract.cjs --write
 */

export const FRONTEND_CODE_EDIT_CONTRACT_VERSION = "frontend-code-edit.v1";
export const FRONTEND_CODE_EDIT_PROPOSAL_SCHEMA_VERSION = "code-edit.v1";

export const FRONTEND_CODE_EDIT_OPERATIONS = ["write", "patch", "delete"] as const;
export const FRONTEND_CODE_EDIT_ALLOWED_EXTENSIONS = [".wxml", ".wxss", ".js", ".json", ".wxs"] as const;
export const FRONTEND_CODE_EDIT_TURN_OUTCOMES = ["proposal", "needs-input", "rejected", "model_error", "truncated", "time_limit", "aborted"] as const;
export const FRONTEND_CODE_EDIT_SUCCESS_OUTCOME = "proposal" as const;
export const FRONTEND_CODE_EDIT_ISSUE_CODES = ["CODE_EDIT_SCHEMA_INVALID", "CODE_EDIT_OPERATION_UNKNOWN", "CODE_EDIT_OPERATION_FIELDS_INVALID", "CODE_EDIT_PATH_ABSOLUTE", "CODE_EDIT_PATH_TRAVERSAL", "CODE_EDIT_PATH_BACKSLASH", "CODE_EDIT_PATH_OUT_OF_SCOPE", "CODE_EDIT_PATH_FORBIDDEN", "CODE_EDIT_EXTENSION_UNSUPPORTED", "CODE_EDIT_TOO_MANY_OPERATIONS", "CODE_EDIT_CONTENT_TOO_LARGE", "CODE_EDIT_TURN_BUDGET_EXCEEDED", "CODE_EDIT_DIFF_TOO_LARGE", "CODE_EDIT_DIFF_MALFORMED", "CODE_EDIT_FORBIDDEN_CONTENT", "CODE_EDIT_SUMMARY_TOO_LONG", "CODE_EDIT_ENCODING_INVALID"] as const;
/** 端点级错误码（语义键 → 稳定 code）；服务端与桌面共用这一份，不得再写本地字面量。 */
export const FRONTEND_CODE_EDIT_TURN_ERROR_CODES = Object.freeze({
  requestInvalid: "CODE_TURN_REQUEST_INVALID",
  contractMismatch: "CODE_TURN_CONTRACT_MISMATCH",
  targetPagesUnsupported: "CODE_TURN_TARGET_PAGES_UNSUPPORTED",
  imageRequired: "CODE_TURN_IMAGE_REQUIRED",
  imageInvalid: "CODE_TURN_IMAGE_INVALID",
  imageTooLarge: "CODE_TURN_IMAGE_TOO_LARGE",
  imageTypeUnsupported: "CODE_TURN_IMAGE_TYPE_UNSUPPORTED",
  modelUnavailable: "CODE_TURN_MODEL_UNAVAILABLE",
  modelTruncated: "CODE_TURN_MODEL_TRUNCATED",
  timeLimit: "CODE_TURN_TIME_LIMIT",
  aborted: "CODE_TURN_ABORTED",
  responseInvalid: "CODE_TURN_RESPONSE_INVALID",
} as const);
export const FRONTEND_CODE_EDIT_TURN_ERROR_CODE_VALUES = ["CODE_TURN_REQUEST_INVALID", "CODE_TURN_CONTRACT_MISMATCH", "CODE_TURN_TARGET_PAGES_UNSUPPORTED", "CODE_TURN_IMAGE_REQUIRED", "CODE_TURN_IMAGE_INVALID", "CODE_TURN_IMAGE_TOO_LARGE", "CODE_TURN_IMAGE_TYPE_UNSUPPORTED", "CODE_TURN_MODEL_UNAVAILABLE", "CODE_TURN_MODEL_TRUNCATED", "CODE_TURN_TIME_LIMIT", "CODE_TURN_ABORTED", "CODE_TURN_RESPONSE_INVALID"] as const;

/** 所有硬边界集中在这里；服务端只据它拒收越界提案，不在本地另写数字。 */
export const FRONTEND_CODE_EDIT_LIMITS = Object.freeze({
  maxOperationsPerTurn: 8, // 单轮补丁操作数上限：8。超出即整份提案拒收（CODE_EDIT_TOO_MANY_OPERATIONS），大改动必须拆多轮。
  maxContentBytesPerFile: 16384, // 单文件 content 字节上限：16384。超出即拒收（CODE_EDIT_CONTENT_TOO_LARGE），不允许截断后落盘。
  maxTotalContentBytesPerTurn: 49152, // 单轮全部操作载荷总字节上限：49152。超出一律拒收（CODE_EDIT_TURN_BUDGET_EXCEEDED）。
  maxUnifiedDiffLinesPerFile: 400, // 单个 unifiedDiff 行数上限：400。超出即拒收（CODE_EDIT_DIFF_TOO_LARGE）。
  maxUnifiedDiffBytesPerFile: 16384, // 单个 unifiedDiff 字节上限：16384，与单文件 content 上限同量级。
  maxProposalBytes: 65536, // 整份 proposal JSON 字节上限：65536（含结构开销），超出按截断/超限处理。
  maxPathChars: 160, // 单个文件路径字符上限：160。
  maxSummaryChars: 240, // 提案 summary 字符上限：240，只写人话摘要，不写源码。
  maxExpectedChecks: 16, // expectedChecks 条数上限：16，只登记可观察项 id。
  maxRequestIdChars: 64, // requestId 字符上限：64。
  roundsDefault: 3, // 编辑-验证循环默认轮次：3。
  roundsLimit: 5, // 编辑-验证循环轮次上限：5（不得突破）。
  requestLimits: Object.freeze({
    maxRequestBytes: 2097152, // code-turn 请求体字节上限：2097152（2MiB），超出按请求非法拒收。
    maxTargetPages: 8, // 单次请求声明的目标页上限：8 个页面 id。
    maxCandidateFiles: 32, // 候选文件清单条数上限：32。默认只送路径与有界摘要；目标页文件额外可送正文（见 maxFileContentChars）。
    maxIssues: 16, // 上一轮 issues 条数上限：16。
    maxExcerptChars: 600, // 单个候选文件 excerpt 字符上限：600（有界摘录，不是全文）。
    maxFileContentChars: 12000, // 单个候选文件随请求下发的正文（content）字符上限：12000。只对目标页文件下发正文；超出按字符裁剪或拒收，不做静默截断落盘。
    maxTotalFileContentChars: 16000, // 整轮下发的正文总量上限：16000（按目标页顺序裁剪，保证模型看到的是完整文件而不是半截；必须明显小于 maxUserTextChars，否则规则与用户要求会被挤出提示词）。
    maxFileSummaryChars: 160, // 单个候选文件 summary 字符上限：160。
    maxInstructionChars: 600, // 用户补充要求字符上限：600。
    maxIssueMessageChars: 240, // 单条 issue message 字符上限：240。
    maxDigestChars: 71, // 候选文件 sha256 摘要字符串上限：71（'sha256:' + 64 位十六进制）。
    maxUserTextChars: 30000, // 发给模型的 user 文本总字符上限：30000（防提示词无限膨胀；2026-12-14 从 20000 上调，给目标页正文留出空间，超长仍按边界裁剪）。
  }),
} as const);

/** code-turn 请求上限（= FRONTEND_CODE_EDIT_LIMITS.requestLimits，同源投影）。 */
export const FRONTEND_CODE_EDIT_REQUEST_LIMITS = FRONTEND_CODE_EDIT_LIMITS.requestLimits;

/** 每个上限的人话说明（与 limitNotes 同源），用于错误文案与文档。 */
export const FRONTEND_CODE_EDIT_LIMIT_NOTES = Object.freeze({
  maxOperationsPerTurn: "单轮补丁操作数上限：8。超出即整份提案拒收（CODE_EDIT_TOO_MANY_OPERATIONS），大改动必须拆多轮。",
  maxContentBytesPerFile: "单文件 content 字节上限：16384。超出即拒收（CODE_EDIT_CONTENT_TOO_LARGE），不允许截断后落盘。",
  maxTotalContentBytesPerTurn: "单轮全部操作载荷总字节上限：49152。超出一律拒收（CODE_EDIT_TURN_BUDGET_EXCEEDED）。",
  maxUnifiedDiffLinesPerFile: "单个 unifiedDiff 行数上限：400。超出即拒收（CODE_EDIT_DIFF_TOO_LARGE）。",
  maxUnifiedDiffBytesPerFile: "单个 unifiedDiff 字节上限：16384，与单文件 content 上限同量级。",
  maxProposalBytes: "整份 proposal JSON 字节上限：65536（含结构开销），超出按截断/超限处理。",
  maxPathChars: "单个文件路径字符上限：160。",
  maxSummaryChars: "提案 summary 字符上限：240，只写人话摘要，不写源码。",
  maxExpectedChecks: "expectedChecks 条数上限：16，只登记可观察项 id。",
  maxRequestIdChars: "requestId 字符上限：64。",
  roundsDefault: "编辑-验证循环默认轮次：3。",
  roundsLimit: "编辑-验证循环轮次上限：5（不得突破）。",
  requestLimits: Object.freeze({
    maxRequestBytes: "code-turn 请求体字节上限：2097152（2MiB），超出按请求非法拒收。",
    maxTargetPages: "单次请求声明的目标页上限：8 个页面 id。",
    maxCandidateFiles: "候选文件清单条数上限：32。默认只送路径与有界摘要；目标页文件额外可送正文（见 maxFileContentChars）。",
    maxIssues: "上一轮 issues 条数上限：16。",
    maxExcerptChars: "单个候选文件 excerpt 字符上限：600（有界摘录，不是全文）。",
    maxFileContentChars: "单个候选文件随请求下发的正文（content）字符上限：12000。只对目标页文件下发正文；超出按字符裁剪或拒收，不做静默截断落盘。",
    maxTotalFileContentChars: "整轮下发的正文总量上限：16000（按目标页顺序裁剪，保证模型看到的是完整文件而不是半截；必须明显小于 maxUserTextChars，否则规则与用户要求会被挤出提示词）。",
    maxFileSummaryChars: "单个候选文件 summary 字符上限：160。",
    maxInstructionChars: "用户补充要求字符上限：600。",
    maxIssueMessageChars: "单条 issue message 字符上限：240。",
    maxDigestChars: "候选文件 sha256 摘要字符串上限：71（'sha256:' + 64 位十六进制）。",
    maxUserTextChars: "发给模型的 user 文本总字符上限：30000（防提示词无限膨胀；2026-12-14 从 20000 上调，给目标页正文留出空间，超长仍按边界裁剪）。",
  }),
} as const);

/** 执行边界：本契约只出提案；写盘/编译/微信验证/回滚都在桌面主进程。 */
export const FRONTEND_CODE_EDIT_EXECUTION_BOUNDARY = Object.freeze({"proposalOnly":true,"serverWritesDisk":false,"desktopMainProcessApplies":true,"adoptRequiresRuntimePass":false,"runtimeUnavailableMeansBlocked":false,"userAcceptsCandidate":true,"acceptanceScriptGated":false});
export const FRONTEND_CODE_EDIT_TURN_DISCIPLINE = Object.freeze({"splitLargeEditsAcrossTurns":true,"truncatedTurnDiscardedWhole":true,"neverAutoExpandLimits":true,"networkAllowlistOwnedByHost":true});
export const FRONTEND_CODE_EDIT_PAYLOAD_FIELD_BY_OPERATION = Object.freeze({"write":"content","patch":"unifiedDiff"});
export const FRONTEND_CODE_EDIT_WRITE_SCOPE_ROOTS: readonly string[] = Object.freeze(["pages/", "components/"]);
export const FRONTEND_CODE_EDIT_FORBIDDEN_ABSOLUTE_PATHS: readonly string[] = Object.freeze(["app.json", "app.js", "app.wxss", "project.config.json", "project.private.config.json", "env.js", "sitemap.json"]);
export const FRONTEND_CODE_EDIT_FORBIDDEN_PATH_PREFIXES: readonly string[] = Object.freeze(["templates/", "miniprogram/", "node_modules/", ".git/"]);

/** 提案/操作对象的严格键白名单（未知键一律拒绝）。 */
export const FRONTEND_CODE_EDIT_PROPOSAL_KEYS = ["contractVersion", "requestId", "baseTurn", "operations", "summary", "expectedChecks"] as const;
export const FRONTEND_CODE_EDIT_WRITE_OPERATION_KEYS = ["op", "path", "content"] as const;
export const FRONTEND_CODE_EDIT_PATCH_OPERATION_KEYS = ["op", "path", "unifiedDiff"] as const;
export const FRONTEND_CODE_EDIT_DELETE_OPERATION_KEYS = ["op", "path"] as const;
export const FRONTEND_CODE_EDIT_OPERATION_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  write: FRONTEND_CODE_EDIT_WRITE_OPERATION_KEYS,
  patch: FRONTEND_CODE_EDIT_PATCH_OPERATION_KEYS,
  delete: FRONTEND_CODE_EDIT_DELETE_OPERATION_KEYS,
});

/** 标识符/路径/差异行正则；全部来自契约 patterns。 */
export const FRONTEND_CODE_EDIT_REQUEST_ID_PATTERN = new RegExp("^fr-[A-Za-z0-9][A-Za-z0-9._-]{0,60}$");
export const FRONTEND_CODE_EDIT_OPERATION_PATH_PATTERN = new RegExp("^(?![A-Za-z]:)(?![~/\\\\])(?!.*\\\\)(?!.*(?:^|/)\\.{1,2}(?:/|$))[A-Za-z0-9._@+-]+(?:/[A-Za-z0-9._@+-]+)*$");
export const FRONTEND_CODE_EDIT_FILE_EXTENSION_PATTERN = new RegExp("\\.(?:wxml|wxss|js|json|wxs)$");
export const FRONTEND_CODE_EDIT_ABSOLUTE_PATH_PATTERN = new RegExp("^(?:[A-Za-z]:|[/~\\\\])");
export const FRONTEND_CODE_EDIT_DOT_SEGMENT_PATTERN = new RegExp("(?:^|/)\\.{1,2}(?:/|$)");
export const FRONTEND_CODE_EDIT_BACKSLASH_PATTERN = new RegExp("\\\\");
export const FRONTEND_CODE_EDIT_CONTROL_CHAR_PATTERN = new RegExp("[\\u0000-\\u001f\\u007f]");
export const FRONTEND_CODE_EDIT_CHECK_ID_PATTERN = new RegExp("^[A-Za-z][A-Za-z0-9]*(?:\\.[A-Za-z][A-Za-z0-9]*){0,3}$");
export const FRONTEND_CODE_EDIT_DIFF_HUNK_HEADER_PATTERN = new RegExp("^@@ -\\d+(?:,\\d+)? \\+\\d+(?:,\\d+)? @@(?: .*)?$");
export const FRONTEND_CODE_EDIT_DIFF_BODY_LINE_PATTERN = new RegExp("^[-+ ]");
export const FRONTEND_CODE_EDIT_ERROR_CODE_PATTERN = new RegExp("^[A-Z][A-Z0-9_]{2,63}$");

/** 补丁正文禁区（按稳定 code 归属 enums.issueCodes）。 */
export const FRONTEND_CODE_EDIT_FORBIDDEN_CONTENT_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp }> = Object.freeze([
  { code: "CODE_EDIT_FORBIDDEN_CONTENT", pattern: new RegExp("\\b(?:eval|new\\s+Function|Function\\s*\\()") },
  { code: "CODE_EDIT_FORBIDDEN_CONTENT", pattern: new RegExp("\\brequire\\s*\\(\\s*['\"](?!\\.)") },
  { code: "CODE_EDIT_FORBIDDEN_CONTENT", pattern: new RegExp("child_process|\\bexec(?:Sync)?\\s*\\(") },
  { code: "CODE_EDIT_FORBIDDEN_CONTENT", pattern: new RegExp("wx\\.(?:requestPayment|login|getUserProfile)\\b") },
  { code: "CODE_EDIT_FORBIDDEN_CONTENT", pattern: new RegExp("(?:secret|password|passwd|api[_-]?key|access[_-]?token)\\s*[:=]", "i") },
  { code: "CODE_EDIT_FORBIDDEN_CONTENT", pattern: new RegExp("data:[^,\\s]{0,64};base64,", "i") },
]);
