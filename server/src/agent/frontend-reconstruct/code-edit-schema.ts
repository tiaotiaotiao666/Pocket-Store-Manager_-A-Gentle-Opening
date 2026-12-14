/**
 * `POST /api/v1/agent/frontend-reconstruct/code-turn` 的纯内存校验层。
 *
 * 与 `app-assistant.v1` / `frontend-reconstruct.v1` 同一分工：
 * - 本文件只做「请求解析」与「模型提案裁决」，全部数字/正则/白名单都来自
 *   `code-edit-contract.generated.ts`（契约唯一事实源），这里不另写同义常量；
 * - 没有任何磁盘访问（不读文件、不写文件、不建目录），也不产生任何可执行计划；
 * - 服务端只允许产出 proposal / needs-input / rejected，永远不会产出 `applied`。
 *
 * 错误约定：
 * - 请求自身不合法 → 400/422，code ∈ CODE_TURN_ERROR_CODES；
 * - 模型提案不合法 → 422，code 直接取契约 `enums.issueCodes`（CODE_EDIT_*），不自造；
 * - 模型不可用/超时/截断 → 502，code ∈ CODE_TURN_ERROR_CODES（映射见 code-turn.service.ts）。
 */

import { HttpException } from '@nestjs/common';
import {
  AGENT_IMAGE_LIMITS,
  AGENT_IMAGE_MEDIA_TYPES,
  validateAgentImages,
} from '../agent-image.validator';
import type { ValidatedAgentImage } from '../agent-image.validator';
import { agentRunLimitBounds, resolveTurnBudget } from '../runtime';
import type { AgentRunLimits } from '../runtime';
import {
  FRONTEND_CODE_EDIT_ABSOLUTE_PATH_PATTERN,
  FRONTEND_CODE_EDIT_ALLOWED_EXTENSIONS,
  FRONTEND_CODE_EDIT_BACKSLASH_PATTERN,
  FRONTEND_CODE_EDIT_CHECK_ID_PATTERN,
  FRONTEND_CODE_EDIT_CONTRACT_VERSION,
  FRONTEND_CODE_EDIT_CONTROL_CHAR_PATTERN,
  FRONTEND_CODE_EDIT_DIFF_BODY_LINE_PATTERN,
  FRONTEND_CODE_EDIT_DIFF_HUNK_HEADER_PATTERN,
  FRONTEND_CODE_EDIT_DOT_SEGMENT_PATTERN,
  FRONTEND_CODE_EDIT_ERROR_CODE_PATTERN,
  FRONTEND_CODE_EDIT_FILE_EXTENSION_PATTERN,
  FRONTEND_CODE_EDIT_FORBIDDEN_ABSOLUTE_PATHS,
  FRONTEND_CODE_EDIT_FORBIDDEN_CONTENT_PATTERNS,
  FRONTEND_CODE_EDIT_FORBIDDEN_PATH_PREFIXES,
  FRONTEND_CODE_EDIT_ISSUE_CODES,
  FRONTEND_CODE_EDIT_LIMITS,
  FRONTEND_CODE_EDIT_OPERATION_KEYS,
  FRONTEND_CODE_EDIT_OPERATION_PATH_PATTERN,
  FRONTEND_CODE_EDIT_OPERATIONS,
  FRONTEND_CODE_EDIT_PAYLOAD_FIELD_BY_OPERATION,
  FRONTEND_CODE_EDIT_PROPOSAL_KEYS,
  FRONTEND_CODE_EDIT_REQUEST_ID_PATTERN,
  FRONTEND_CODE_EDIT_REQUEST_LIMITS,
  FRONTEND_CODE_EDIT_SUCCESS_OUTCOME,
  FRONTEND_CODE_EDIT_TURN_ERROR_CODES,
  FRONTEND_CODE_EDIT_WRITE_SCOPE_ROOTS,
} from './code-edit-contract.generated';

/** 契约里的 422 稳定码（提案级拒收一律用它，不自造）。 */
export type CodeEditIssueCode = (typeof FRONTEND_CODE_EDIT_ISSUE_CODES)[number];

/**
 * `code-turn` 端点自身的稳定错误码。
 *
 * 取值来自契约 `enums.turnErrorCodes`（生成物 `FRONTEND_CODE_EDIT_TURN_ERROR_CODES`），
 * 服务端不再写本地字面量：桌面端要认同一套端点码时直接读同一份生成物即可。
 *
 * 刻意只有「请求级」与「模型级」两类：提案级拒收必须复用契约 issueCodes，
 * 这样桌面端只需要认一套提案错误码。
 */
export const CODE_TURN_ERROR_CODES = FRONTEND_CODE_EDIT_TURN_ERROR_CODES;

export type CodeTurnErrorCode = (typeof CODE_TURN_ERROR_CODES)[keyof typeof CODE_TURN_ERROR_CODES];

export interface CodeTurnErrorDefinition {
  httpStatus: number;
  retryable: boolean;
  message: string;
}

/** 提案被拒时的固定文案：不解释模型原文，也不暗示任何部分采用。 */
const PROPOSAL_REJECTED_MESSAGE = '模型产出的代码补丁提案不符合 code-edit.v1 契约，本轮补丁已整体丢弃，未做任何写入。';

export const CODE_TURN_ERROR_DEFINITIONS: Readonly<Record<CodeTurnErrorCode, CodeTurnErrorDefinition>> = Object.freeze({
  CODE_TURN_REQUEST_INVALID: {
    httpStatus: 400,
    retryable: false,
    message: '请求不符合 frontend-code-edit.v1 的 code-turn 入参契约。',
  },
  CODE_TURN_CONTRACT_MISMATCH: {
    httpStatus: 400,
    retryable: false,
    message: 'contractVersion 必须是 frontend-code-edit.v1。',
  },
  CODE_TURN_TARGET_PAGES_UNSUPPORTED: {
    httpStatus: 422,
    retryable: false,
    message: 'targetPages 里的页面 id 不合法。',
  },
  CODE_TURN_IMAGE_REQUIRED: {
    httpStatus: 400,
    retryable: false,
    message: '参考图字段必须是恰好一张 kind="reference" 的图片。',
  },
  CODE_TURN_IMAGE_INVALID: {
    httpStatus: 422,
    retryable: false,
    message: '参考图不是合法 base64，或与声明的 mediaType 不符。',
  },
  CODE_TURN_IMAGE_TOO_LARGE: {
    httpStatus: 422,
    retryable: false,
    message: '参考图超过体积上限，请压缩后重试。',
  },
  CODE_TURN_IMAGE_TYPE_UNSUPPORTED: {
    httpStatus: 422,
    retryable: false,
    message: '参考图仅支持 JPEG、PNG、WebP。',
  },
  CODE_TURN_MODEL_UNAVAILABLE: {
    httpStatus: 502,
    retryable: true,
    message: '模型暂时不可用，本轮没有产出任何补丁。',
  },
  CODE_TURN_MODEL_TRUNCATED: {
    httpStatus: 502,
    retryable: true,
    message: '模型输出被截断，本轮补丁整步作废（不做部分应用）。',
  },
  CODE_TURN_TIME_LIMIT: {
    httpStatus: 502,
    retryable: true,
    message: '本轮代码补丁生成超过时间上限，整步作废。',
  },
  CODE_TURN_ABORTED: {
    httpStatus: 499,
    retryable: false,
    message: '本轮代码补丁生成已取消。',
  },
  CODE_TURN_RESPONSE_INVALID: {
    httpStatus: 502,
    retryable: false,
    message: '服务端组装的 code-edit.v1 响应未通过自查，未返回任何提案。',
  },
});

/**
 * 稳定错误对象。schema/服务层只抛这一种，便于 Controller 统一映射。
 * `details` 只放结构化定位信息（path/reason/outcome），绝不放模型原文或源码。
 */
export class CodeTurnError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(code: string, definition: CodeTurnErrorDefinition, details?: Record<string, unknown>) {
    super(definition.message);
    this.name = 'CodeTurnError';
    this.code = code;
    this.httpStatus = definition.httpStatus;
    this.retryable = definition.retryable;
    if (details !== undefined) this.details = details;
  }

  toHttpException(): HttpException {
    return new HttpException({ code: this.code, message: this.message }, this.httpStatus);
  }
}

/** 端点级错误（请求/模型/自查）。 */
export function codeTurnError(
  key: keyof typeof CODE_TURN_ERROR_CODES,
  details?: Record<string, unknown>,
): CodeTurnError {
  const code = CODE_TURN_ERROR_CODES[key];
  return new CodeTurnError(code, CODE_TURN_ERROR_DEFINITIONS[code], details);
}

/** 提案级错误：422 + 契约 issueCodes 里的原始 code。 */
export function codeEditIssueError(
  code: CodeEditIssueCode,
  details?: Record<string, unknown>,
): CodeTurnError {
  return new CodeTurnError(
    code,
    { httpStatus: 422, retryable: false, message: PROPOSAL_REJECTED_MESSAGE },
    details,
  );
}

// ---------------------------------------------------------------------------
// 通用断言（纯内存，无 IO）
// ---------------------------------------------------------------------------

type RequestErrorKey = 'requestInvalid' | 'targetPagesUnsupported' | 'contractMismatch';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function rejectRequest(key: RequestErrorKey, path: string): never {
  throw codeTurnError(key, { path });
}

function assertObject(value: unknown, path: string, key: RequestErrorKey = 'requestInvalid'): Record<string, unknown> {
  if (!isPlainObject(value)) rejectRequest(key, path);
  return value;
}

function assertExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  key: RequestErrorKey = 'requestInvalid',
): void {
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) rejectRequest(key, `${path}.${name}`);
  }
}

function hasControlChars(value: string): boolean {
  return FRONTEND_CODE_EDIT_CONTROL_CHAR_PATTERN.test(value);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function charLength(value: string): number {
  return Array.from(value).length;
}

// ---------------------------------------------------------------------------
// 请求形状
// ---------------------------------------------------------------------------

const REQUEST_KEYS = [
  'contractVersion',
  'requestId',
  'turn',
  'targetPages',
  'images',
  'candidateFiles',
  'issues',
  'instructions',
] as const;
const IMAGE_KEYS = ['kind', 'mediaType', 'dataBase64'] as const;
const CANDIDATE_FILE_KEYS = ['path', 'bytes', 'digest', 'summary', 'excerpt', 'content'] as const;
const ISSUE_KEYS = ['code', 'path', 'message'] as const;

/**
 * 入参上限：桌面端只送「简历级」摘要，绝不送整份候选源码。
 *
 * 取值全部来自契约 `limits.requestLimits`（生成物 `FRONTEND_CODE_EDIT_REQUEST_LIMITS`）；
 * `maxTurn` 不单独写数字，直接复用契约的 `limits.roundsLimit`（轮次上限同源）。
 */
export const CODE_TURN_REQUEST_LIMITS = Object.freeze({
  ...FRONTEND_CODE_EDIT_REQUEST_LIMITS,
  maxTurn: FRONTEND_CODE_EDIT_LIMITS.roundsLimit,
});

/**
 * code-turn 单轮**工具循环**的 surface 预算覆盖值（H3）。
 *
 * 纪律：
 * - 这里只写「本链路比其余链路更小」的覆盖值，**不复制 runtime 默认表**；
 *   真正的默认值与 clamp 区间只有一处事实源（`runtime/agent-loop.ts`），
 *   解析入口只有 `runtime/turn-budget.ts#resolveTurnBudget`；
 * - 因此本对象必须在调模型前经 `resolveCodeTurnRunBudget()` 过一遍单一预算源，
 *   由它负责夹取与补全（`code-turn.service.ts` 里不得再出现任何预算字面量）；
 * - `maxModelCalls` / `maxToolCalls` 都不得大于 6：code-turn 是「查几次 → 出一份
 *   最小补丁」的一次推进，不是开放式研究；预算耗尽必须作为**可区分的失败原因**
 *   上报（`CODE_TURN_MODEL_UNAVAILABLE` + `reason`），绝不退化成 429。
 */
export const CODE_TURN_RUN_BUDGET = Object.freeze({
  maxModelCalls: 6,
  maxToolCalls: 6,
  maxParallelToolCalls: 2,
  modelMaxAttempts: 2,
  modelRetryBackoffMs: 300,
  toolTimeoutMs: 10_000,
  /**
   * 最终回复字符上限：设为 runtime 允许的最大值。
   *
   * 这是「一次性回复」的展示上限，而 code-turn 的权威输出是提案 JSON（契约
   * `maxProposalBytes = 65536` 字节）。因此服务端**不从 `reply` 取正文**，
   * 而是从 `AgentRunResult.messages` 里最后一条 assistant 消息取完整文本
   * （`reply` 只是被截断的副本）；这里放大到上限是为了万一回退到 `reply` 时
   * 不至于把一份合法提案无声截断成非法 JSON。
   *
   * 取值不写字面量：直接从 runtime 的 clamp 区间探针取上界（`agentRunLimitBounds()`），
   * 这样「runtime 允许的最大值」只有一处事实源，runtime 调上限时这里自动跟随。
   */
  maxReplyCharacters: agentRunLimitBounds().maxReplyCharacters.max,
});

/** 单次工具结果上限（字节）：工具自己先裁一次，runtime 执行器再兜一次。 */
export const CODE_TURN_TOOL_MAX_RESULT_BYTES = 8 * 1024;

/**
 * 解析本轮工具循环预算：唯一入口是 `resolveTurnBudget()`（runtime 单一预算源），
 * 本函数只负责把「请求级墙钟」并进去，不做任何自己的夹取。
 */
export function resolveCodeTurnRunBudget(wallClockMs: number): AgentRunLimits {
  return resolveTurnBudget({
    ...CODE_TURN_RUN_BUDGET,
    maxWallClockMs: wallClockMs,
    maxToolResultBytes: CODE_TURN_TOOL_MAX_RESULT_BYTES,
  });
}

// 目录结构只看本端入参（页 id / 摘要格式），契约无对应项，刻意保留本地定义；
// 错误码形状则与契约同义，必须引用生成物，避免「契约改了服务端不跟」的死契约。
const PAGE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{8,64}$/;

export interface CodeTurnRequestImage {
  mediaType: string;
  dataBase64: string;
  bytes: number;
}

/** 候选文件摘要：只有描述与有界摘录，没有整份源码字段（出现即整包拒绝）。 */
export interface CodeTurnCandidateFile {
  path: string;
  bytes: number | null;
  digest: string | null;
  summary: string | null;
  excerpt: string | null;
  /**
   * 目标页文件的当前正文（可选，2026-12-14 起）。
   *
   * 之前这里刻意不接收整份源码，结果是模型只能盲写：它看不到自己要改的页面，
   * 于是只敢追加 CSS。现在只对**目标页文件**下发正文，让「按参考图重做页面」
   * 变成基于原文的真实修改；长度仍受契约 `requestLimits.maxFileContentChars` 约束。
   */
  content: string | null;
}

export interface CodeTurnIssue {
  code: string;
  path: string | null;
  message: string | null;
}

export interface ParsedCodeTurnRequest {
  contractVersion: string;
  requestId: string;
  /** 本轮是编辑-验证循环的第几轮（1 起）。 */
  turn: number;
  targetPages: readonly string[];
  /** 0 或 1 张参考图；缺省表示本轮只按 issues/文字修。 */
  images: readonly CodeTurnRequestImage[];
  candidateFiles: readonly CodeTurnCandidateFile[];
  issues: readonly CodeTurnIssue[];
  instructions: string;
}

function mapAgentImageError(error: unknown): never {
  if (error instanceof HttpException) {
    const body = error.getResponse();
    const agentCode = isPlainObject(body) && typeof body.code === 'string' ? body.code : '';
    if (agentCode === 'AGENT_IMAGE_TOO_LARGE') throw codeTurnError('imageTooLarge', { path: '$.images' });
    if (agentCode === 'AGENT_IMAGE_TYPE_UNSUPPORTED') {
      throw codeTurnError('imageTypeUnsupported', { path: '$.images' });
    }
    throw codeTurnError('imageInvalid', { path: '$.images' });
  }
  throw error;
}

/** 只按真实文件头判断，避免「声明 image/png、实际是任意字节」。 */
function sniffImageMediaType(buffer: Buffer): string | null {
  if (
    buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** 参考图沿用既有 `validateAgentImages` 的字节级规则（张数/MIME/base64/体积）。 */
function parseReferenceImages(raw: unknown): CodeTurnRequestImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) rejectRequest('requestInvalid', '$.images');
  if (raw.length === 0) return [];
  for (let index = 0; index < raw.length; index += 1) {
    const itemPath = `$.images[${index}]`;
    const item = assertObject(raw[index], itemPath);
    assertExactKeys(item, IMAGE_KEYS, itemPath);
    if (item.kind !== 'reference') rejectRequest('requestInvalid', `${itemPath}.kind`);
  }
  if (raw.length !== 1) throw codeTurnError('imageRequired', { path: '$.images' });

  let validated: ValidatedAgentImage;
  try {
    const result = validateAgentImages(raw);
    if (result.images.length !== 1 || result.referenceImages !== 1) {
      throw codeTurnError('imageRequired', { path: '$.images' });
    }
    validated = result.images[0];
  } catch (error) {
    mapAgentImageError(error);
  }

  if (!AGENT_IMAGE_MEDIA_TYPES.includes(validated.mediaType)) {
    throw codeTurnError('imageTypeUnsupported', { path: '$.images[0].mediaType' });
  }
  const buffer = Buffer.from(validated.data, 'base64');
  if (buffer.byteLength !== validated.bytes || buffer.byteLength > AGENT_IMAGE_LIMITS.maxImageBytes) {
    throw codeTurnError('imageTooLarge', { path: '$.images[0].dataBase64' });
  }
  const sniffed = sniffImageMediaType(buffer);
  if (sniffed === null || sniffed !== validated.mediaType) {
    throw codeTurnError('imageInvalid', { path: '$.images[0].mediaType' });
  }
  return [{ mediaType: validated.mediaType, dataBase64: validated.data, bytes: validated.bytes }];
}

function parseTargetPages(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > CODE_TURN_REQUEST_LIMITS.maxTargetPages) {
    rejectRequest('requestInvalid', '$.targetPages');
  }
  const pages: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const itemPath = `$.targetPages[${index}]`;
    if (typeof raw[index] !== 'string' || !PAGE_ID_PATTERN.test(raw[index] as string)) {
      rejectRequest('targetPagesUnsupported', itemPath);
    }
    const pageId = raw[index] as string;
    if (pages.includes(pageId)) rejectRequest('requestInvalid', itemPath);
    pages.push(pageId);
  }
  return pages;
}

function parseCandidateFiles(raw: unknown): CodeTurnCandidateFile[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) rejectRequest('requestInvalid', '$.candidateFiles');
  if (raw.length > CODE_TURN_REQUEST_LIMITS.maxCandidateFiles) {
    rejectRequest('requestInvalid', '$.candidateFiles');
  }
  const files: CodeTurnCandidateFile[] = [];
  let totalContentChars = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const itemPath = `$.candidateFiles[${index}]`;
    const item = assertObject(raw[index], itemPath);
    // 未知键一律拒收：只有契约声明的这 6 个键进得来，`data` / `text` / `source` 这类
    // 「换名字再送一遍源码」的写法仍然会被挡在门外。
    assertExactKeys(item, CANDIDATE_FILE_KEYS, itemPath);
    if (typeof item.path !== 'string') rejectRequest('requestInvalid', `${itemPath}.path`);
    const path = item.path as string;
    if (charLength(path) > FRONTEND_CODE_EDIT_LIMITS.maxPathChars
      || !FRONTEND_CODE_EDIT_OPERATION_PATH_PATTERN.test(path)
      || FRONTEND_CODE_EDIT_ABSOLUTE_PATH_PATTERN.test(path)
      || FRONTEND_CODE_EDIT_BACKSLASH_PATTERN.test(path)
      || FRONTEND_CODE_EDIT_DOT_SEGMENT_PATTERN.test(path)) {
      rejectRequest('requestInvalid', `${itemPath}.path`);
    }

    let bytes: number | null = null;
    if (item.bytes !== undefined && item.bytes !== null) {
      const value = Number(item.bytes);
      if (!Number.isInteger(value) || value < 0 || value > CODE_TURN_REQUEST_LIMITS.maxRequestBytes) {
        rejectRequest('requestInvalid', `${itemPath}.bytes`);
      }
      bytes = value;
    }

    let digest: string | null = null;
    if (item.digest !== undefined && item.digest !== null) {
      if (typeof item.digest !== 'string'
        || item.digest.length > CODE_TURN_REQUEST_LIMITS.maxDigestChars
        || !DIGEST_PATTERN.test(item.digest)) {
        rejectRequest('requestInvalid', `${itemPath}.digest`);
      }
      digest = item.digest;
    }

    const summary = optionalText(item.summary, `${itemPath}.summary`, CODE_TURN_REQUEST_LIMITS.maxFileSummaryChars);
    const excerpt = optionalText(item.excerpt, `${itemPath}.excerpt`, CODE_TURN_REQUEST_LIMITS.maxExcerptChars);
    const content = parseFileContent(item.content, `${itemPath}.content`);
    if (content !== null) {
      totalContentChars += charLength(content);
      // 总量上限按「整轮」算：宁可让宿主少送几个文件，也不让提示词无限膨胀。
      if (totalContentChars > CODE_TURN_REQUEST_LIMITS.maxTotalFileContentChars) {
        rejectRequest('requestInvalid', `${itemPath}.content`);
      }
    }
    files.push({ path, bytes, digest, summary, excerpt, content });
  }
  return files;
}

/**
 * 目标页正文（可选）：保留原始换行与缩进（不做 trim —— 模型要照着原文改），
 * 只拒绝 NUL 之类的控制字符；长度上限来自契约 `requestLimits.maxFileContentChars`。
 */
function parseFileContent(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') rejectRequest('requestInvalid', path);
  const text = value as string;
  if (text.length === 0) rejectRequest('requestInvalid', path);
  if (charLength(text) > CODE_TURN_REQUEST_LIMITS.maxFileContentChars) {
    rejectRequest('requestInvalid', path);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) rejectRequest('requestInvalid', path);
  return text;
}

function optionalText(value: unknown, path: string, maxChars: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') rejectRequest('requestInvalid', path);
  const text = (value as string).trim();
  if (charLength(text) > maxChars || hasControlChars(text.replace(/[\n\r\t]/g, ' ')) === true) {
    rejectRequest('requestInvalid', path);
  }
  return text;
}

function parseIssues(raw: unknown): CodeTurnIssue[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) rejectRequest('requestInvalid', '$.issues');
  if (raw.length > CODE_TURN_REQUEST_LIMITS.maxIssues) rejectRequest('requestInvalid', '$.issues');
  const issues: CodeTurnIssue[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const itemPath = `$.issues[${index}]`;
    const item = assertObject(raw[index], itemPath);
    assertExactKeys(item, ISSUE_KEYS, itemPath);
    if (typeof item.code !== 'string' || !FRONTEND_CODE_EDIT_ERROR_CODE_PATTERN.test(item.code as string)) {
      rejectRequest('requestInvalid', `${itemPath}.code`);
    }
    let path: string | null = null;
    if (item.path !== undefined && item.path !== null) {
      if (typeof item.path !== 'string'
        || charLength(item.path as string) > FRONTEND_CODE_EDIT_LIMITS.maxPathChars
        || FRONTEND_CODE_EDIT_ABSOLUTE_PATH_PATTERN.test(item.path as string)
        || FRONTEND_CODE_EDIT_BACKSLASH_PATTERN.test(item.path as string)
        || FRONTEND_CODE_EDIT_DOT_SEGMENT_PATTERN.test(item.path as string)) {
        rejectRequest('requestInvalid', `${itemPath}.path`);
      }
      path = item.path as string;
    }
    const message = optionalText(item.message, `${itemPath}.message`, CODE_TURN_REQUEST_LIMITS.maxIssueMessageChars);
    issues.push({ code: item.code as string, path, message });
  }
  return issues;
}

/**
 * 解析 `POST /api/v1/agent/frontend-reconstruct/code-turn` 入参。
 *
 * 校验顺序：体积 → 未知键 → 版本 → requestId → turn → targetPages → images
 * → candidateFiles → issues → instructions。
 */
export function parseCodeTurnRequest(raw: unknown): ParsedCodeTurnRequest {
  const body = assertObject(raw, '$');
  let bodyBytes = 0;
  try {
    bodyBytes = byteLength(JSON.stringify(body));
  } catch {
    rejectRequest('requestInvalid', '$');
  }
  if (bodyBytes > CODE_TURN_REQUEST_LIMITS.maxRequestBytes) rejectRequest('requestInvalid', '$');

  assertExactKeys(body, REQUEST_KEYS, '$');

  if (body.contractVersion !== FRONTEND_CODE_EDIT_CONTRACT_VERSION) {
    throw codeTurnError('contractMismatch', { path: '$.contractVersion' });
  }
  if (typeof body.requestId !== 'string'
    || (body.requestId as string).length > FRONTEND_CODE_EDIT_LIMITS.maxRequestIdChars
    || !FRONTEND_CODE_EDIT_REQUEST_ID_PATTERN.test(body.requestId as string)) {
    rejectRequest('requestInvalid', '$.requestId');
  }

  const turn = Number(body.turn);
  if (!Number.isInteger(turn) || turn < 1 || turn > CODE_TURN_REQUEST_LIMITS.maxTurn) {
    rejectRequest('requestInvalid', '$.turn');
  }

  const targetPages = parseTargetPages(body.targetPages);
  const images = parseReferenceImages(body.images);
  const candidateFiles = parseCandidateFiles(body.candidateFiles);
  const issues = parseIssues(body.issues);

  let instructions = '';
  if (body.instructions !== undefined && body.instructions !== null) {
    if (typeof body.instructions !== 'string') rejectRequest('requestInvalid', '$.instructions');
    instructions = (body.instructions as string).trim();
    if (charLength(instructions) > CODE_TURN_REQUEST_LIMITS.maxInstructionChars
      || hasControlChars(instructions)) {
      rejectRequest('requestInvalid', '$.instructions');
    }
  }

  return {
    contractVersion: FRONTEND_CODE_EDIT_CONTRACT_VERSION,
    requestId: body.requestId as string,
    turn,
    targetPages,
    images,
    candidateFiles,
    issues,
    instructions,
  };
}

// ---------------------------------------------------------------------------
// code-edit.v1 提案
// ---------------------------------------------------------------------------

export type CodeEditOperationName = 'write' | 'patch' | 'delete';

export interface CodeEditWriteOperation {
  op: 'write';
  path: string;
  content: string;
}

export interface CodeEditPatchOperation {
  op: 'patch';
  path: string;
  unifiedDiff: string;
}

export interface CodeEditDeleteOperation {
  op: 'delete';
  path: string;
}

export type CodeEditOperation = CodeEditWriteOperation | CodeEditPatchOperation | CodeEditDeleteOperation;

export interface CodeEditProposal {
  contractVersion: string;
  requestId: string;
  baseTurn: number;
  operations: readonly CodeEditOperation[];
  summary?: string;
  expectedChecks?: readonly string[];
}

export interface CodeEditProposalContext {
  /** 服务端权威 requestId（模型不需要、也不允许自造）。 */
  requestId: string;
  /** 服务端权威轮次（提案作用于第几轮）。 */
  baseTurn: number;
}

function validateProposalPath(candidate: unknown): { code: CodeEditIssueCode } | { path: string } {
  if (typeof candidate !== 'string' || candidate === '') {
    return { code: 'CODE_EDIT_SCHEMA_INVALID' };
  }
  if (hasControlChars(candidate)) return { code: 'CODE_EDIT_ENCODING_INVALID' };
  if (FRONTEND_CODE_EDIT_ABSOLUTE_PATH_PATTERN.test(candidate)) return { code: 'CODE_EDIT_PATH_ABSOLUTE' };
  if (FRONTEND_CODE_EDIT_BACKSLASH_PATTERN.test(candidate)) return { code: 'CODE_EDIT_PATH_BACKSLASH' };
  if (FRONTEND_CODE_EDIT_DOT_SEGMENT_PATTERN.test(candidate)) return { code: 'CODE_EDIT_PATH_TRAVERSAL' };
  if (charLength(candidate) > FRONTEND_CODE_EDIT_LIMITS.maxPathChars) {
    return { code: 'CODE_EDIT_PATH_OUT_OF_SCOPE' };
  }
  if (!FRONTEND_CODE_EDIT_OPERATION_PATH_PATTERN.test(candidate)) {
    return { code: 'CODE_EDIT_PATH_OUT_OF_SCOPE' };
  }
  if (FRONTEND_CODE_EDIT_FORBIDDEN_ABSOLUTE_PATHS.includes(candidate)) {
    return { code: 'CODE_EDIT_PATH_FORBIDDEN' };
  }
  for (const prefix of FRONTEND_CODE_EDIT_FORBIDDEN_PATH_PREFIXES) {
    if (candidate.startsWith(prefix)) return { code: 'CODE_EDIT_PATH_FORBIDDEN' };
  }
  if (!FRONTEND_CODE_EDIT_WRITE_SCOPE_ROOTS.some((root) => candidate.startsWith(root))) {
    return { code: 'CODE_EDIT_PATH_OUT_OF_SCOPE' };
  }
  if (
    !FRONTEND_CODE_EDIT_FILE_EXTENSION_PATTERN.test(candidate)
    || !FRONTEND_CODE_EDIT_ALLOWED_EXTENSIONS.some((extension) => candidate.endsWith(extension))
  ) {
    return { code: 'CODE_EDIT_EXTENSION_UNSUPPORTED' };
  }
  return { path: candidate };
}

/** unifiedDiff：首行必须是 hunk 头，正文行只能是 +/-/空格开头，行数与字节数都在上限内。 */
function validateUnifiedDiff(diff: string): { code: CodeEditIssueCode } | null {
  const lines = diff.split('\n');
  if (lines.length > FRONTEND_CODE_EDIT_LIMITS.maxUnifiedDiffLinesPerFile) {
    return { code: 'CODE_EDIT_DIFF_TOO_LARGE' };
  }
  if (byteLength(diff) > FRONTEND_CODE_EDIT_LIMITS.maxUnifiedDiffBytesPerFile) {
    return { code: 'CODE_EDIT_DIFF_TOO_LARGE' };
  }
  const header = lines[0] ?? '';
  if (!FRONTEND_CODE_EDIT_DIFF_HUNK_HEADER_PATTERN.test(header)) return { code: 'CODE_EDIT_DIFF_MALFORMED' };
  for (const line of lines.slice(1)) {
    if (line === '') continue;
    if (FRONTEND_CODE_EDIT_DIFF_HUNK_HEADER_PATTERN.test(line)) continue;
    if (!FRONTEND_CODE_EDIT_DIFF_BODY_LINE_PATTERN.test(line)) return { code: 'CODE_EDIT_DIFF_MALFORMED' };
  }
  return null;
}

function assertPayloadSafe(payload: string): void {
  // 换行/制表符是补丁正文的合法字符，其余控制字符一律算编码非法。
  if (hasControlChars(payload.replace(/[\n\r\t]/g, ''))) {
    throw codeEditIssueError('CODE_EDIT_ENCODING_INVALID');
  }
  for (const entry of FRONTEND_CODE_EDIT_FORBIDDEN_CONTENT_PATTERNS) {
    if (entry.pattern.test(payload)) throw codeEditIssueError('CODE_EDIT_FORBIDDEN_CONTENT');
  }
}

/**
 * 把模型输出规范化为 `code-edit.v1` 提案。
 *
 * fail closed：任何越界/未知字段/未知 op/危险正文都会整份拒收（422 + 契约 issueCode），
 * 绝不裁剪、绝不部分采用、绝不「修一修再用」。
 */
export function normalizeCodeEditProposal(
  raw: unknown,
  context: CodeEditProposalContext,
): CodeEditProposal {
  if (!isPlainObject(raw)) throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');

  let serialized = '';
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
  }
  if (byteLength(serialized) > FRONTEND_CODE_EDIT_LIMITS.maxProposalBytes) {
    throw codeEditIssueError('CODE_EDIT_TURN_BUDGET_EXCEEDED');
  }

  for (const key of Object.keys(raw)) {
    if (!(FRONTEND_CODE_EDIT_PROPOSAL_KEYS as readonly string[]).includes(key)) {
      throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
    }
  }
  if (raw.contractVersion !== undefined && raw.contractVersion !== FRONTEND_CODE_EDIT_CONTRACT_VERSION) {
    throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
  }
  if (raw.requestId !== undefined) {
    if (typeof raw.requestId !== 'string'
      || raw.requestId.length > FRONTEND_CODE_EDIT_LIMITS.maxRequestIdChars
      || !FRONTEND_CODE_EDIT_REQUEST_ID_PATTERN.test(raw.requestId)
      || raw.requestId !== context.requestId) {
      throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
    }
  }
  if (raw.baseTurn !== undefined && raw.baseTurn !== context.baseTurn) {
    throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
  }

  let summary: string | undefined;
  if (raw.summary !== undefined) {
    if (typeof raw.summary !== 'string') throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
    const text = raw.summary.trim();
    if (hasControlChars(text)) throw codeEditIssueError('CODE_EDIT_ENCODING_INVALID');
    if (charLength(text) > FRONTEND_CODE_EDIT_LIMITS.maxSummaryChars) {
      throw codeEditIssueError('CODE_EDIT_SUMMARY_TOO_LONG');
    }
    summary = text;
  }

  let expectedChecks: string[] | undefined;
  if (raw.expectedChecks !== undefined) {
    if (!Array.isArray(raw.expectedChecks)) throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
    if (raw.expectedChecks.length > FRONTEND_CODE_EDIT_LIMITS.maxExpectedChecks) {
      throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
    }
    expectedChecks = [];
    for (const check of raw.expectedChecks as unknown[]) {
      if (typeof check !== 'string' || !FRONTEND_CODE_EDIT_CHECK_ID_PATTERN.test(check)) {
        throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
      }
      expectedChecks.push(check);
    }
  }

  if (!Array.isArray(raw.operations) || raw.operations.length === 0) {
    throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
  }
  if (raw.operations.length > FRONTEND_CODE_EDIT_LIMITS.maxOperationsPerTurn) {
    throw codeEditIssueError('CODE_EDIT_TOO_MANY_OPERATIONS');
  }

  const operations: CodeEditOperation[] = [];
  let totalBytes = 0;
  for (const rawOperation of raw.operations as unknown[]) {
    if (!isPlainObject(rawOperation)) throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
    const op = rawOperation.op;
    if (typeof op !== 'string' || !(FRONTEND_CODE_EDIT_OPERATIONS as readonly string[]).includes(op)) {
      throw codeEditIssueError('CODE_EDIT_OPERATION_UNKNOWN');
    }
    const allowed = FRONTEND_CODE_EDIT_OPERATION_KEYS[op] ?? [];
    for (const key of Object.keys(rawOperation)) {
      if (!allowed.includes(key)) throw codeEditIssueError('CODE_EDIT_OPERATION_FIELDS_INVALID');
    }
    for (const key of allowed) {
      if (rawOperation[key] === undefined) throw codeEditIssueError('CODE_EDIT_OPERATION_FIELDS_INVALID');
    }

    const pathVerdict = validateProposalPath(rawOperation.path);
    if ('code' in pathVerdict) throw codeEditIssueError(pathVerdict.code);

    const payloadField = (FRONTEND_CODE_EDIT_PAYLOAD_FIELD_BY_OPERATION as Readonly<Record<string, string>>)[op];
    if (payloadField === undefined) {
      operations.push({ op: 'delete', path: pathVerdict.path });
      continue;
    }
    const payload = rawOperation[payloadField];
    if (typeof payload !== 'string') throw codeEditIssueError('CODE_EDIT_SCHEMA_INVALID');
    assertPayloadSafe(payload);

    if (op === 'write') {
      if (byteLength(payload) > FRONTEND_CODE_EDIT_LIMITS.maxContentBytesPerFile) {
        throw codeEditIssueError('CODE_EDIT_CONTENT_TOO_LARGE');
      }
      operations.push({ op: 'write', path: pathVerdict.path, content: payload });
    } else {
      const diffVerdict = validateUnifiedDiff(payload);
      if (diffVerdict !== null) throw codeEditIssueError(diffVerdict.code);
      operations.push({ op: 'patch', path: pathVerdict.path, unifiedDiff: payload });
    }
    totalBytes += byteLength(payload);
  }
  if (totalBytes > FRONTEND_CODE_EDIT_LIMITS.maxTotalContentBytesPerTurn) {
    throw codeEditIssueError('CODE_EDIT_TURN_BUDGET_EXCEEDED');
  }

  return {
    contractVersion: FRONTEND_CODE_EDIT_CONTRACT_VERSION,
    requestId: context.requestId,
    baseTurn: context.baseTurn,
    operations,
    ...(summary === undefined ? {} : { summary }),
    ...(expectedChecks === undefined ? {} : { expectedChecks }),
  };
}

// ---------------------------------------------------------------------------
// 响应
// ---------------------------------------------------------------------------

/** 本轮结果语义，取值来自契约 `policies.successOutcome`（= enums.turnOutcomes[0]）。 */
export const CODE_TURN_OUTCOME_PROPOSAL = FRONTEND_CODE_EDIT_SUCCESS_OUTCOME;

export interface CodeTurnTrace {
  modelCalls: number;
  attempts: number;
  finishReason: string;
  truncated: boolean;
  degraded: boolean;
}

export interface CodeTurnMeta {
  transport: 'http';
  provider: 'deepseek';
  mock: false;
  model: string;
  latencyMs: number;
}

export interface CodeTurnResponse {
  contractVersion: string;
  outcome: typeof CODE_TURN_OUTCOME_PROPOSAL;
  requestId: string;
  turn: number;
  proposal: CodeEditProposal;
  trace: CodeTurnTrace;
  meta: CodeTurnMeta;
}

/**
 * 出站自查：即使内部组装有误，也不把不合契约的响应发出去。
 *
 * 只做三件事：提案重新按同一实现校验、outcome 必须是 proposal、序列化后不得出现
 * `applied` 或绝对路径（盘符 / 盘根 / 用户目录）。
 */
export function assertCodeTurnResponseForWire(response: CodeTurnResponse): void {
  if (response.outcome !== CODE_TURN_OUTCOME_PROPOSAL) throw codeTurnError('responseInvalid');
  if (response.contractVersion !== FRONTEND_CODE_EDIT_CONTRACT_VERSION) {
    throw codeTurnError('responseInvalid');
  }
  normalizeCodeEditProposal(response.proposal, {
    requestId: response.requestId,
    baseTurn: response.turn,
  });

  let serialized = '';
  try {
    serialized = JSON.stringify(response);
  } catch {
    throw codeTurnError('responseInvalid');
  }
  // 服务端绝不返回「已写入」语义。
  if (serialized.includes('"applied"')) throw codeTurnError('responseInvalid');
  for (const operation of response.proposal.operations) {
    if (FRONTEND_CODE_EDIT_ABSOLUTE_PATH_PATTERN.test(operation.path)) {
      throw codeTurnError('responseInvalid');
    }
  }
}
