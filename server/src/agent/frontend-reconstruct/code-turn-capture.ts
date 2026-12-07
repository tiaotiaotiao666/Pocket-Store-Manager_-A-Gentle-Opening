/**
 * code-turn 的**诊断捕获**（H11）：把「模型这一步看到了什么、回了什么」落到本机 NDJSON。
 *
 * 为什么需要它：桌面永远拿不到模型的原始文字。`runAgent` 返回的 `AgentRunResult.messages`
 * 在服务端解析完提案就随作用域丢弃（`code-turn.service.ts` 只用 `lastAssistantText()` 取一段正文），
 * wire 上的 `trace` 只有 5 个标量。于是用户跑失败时，我们无法区分三种完全不同的病因：
 *   ① 模型没看懂参考图 / 没照事实改（模型那一步）；
 *   ② 我们这层把合法提案搞坏了（解析/校验/映射）；
 *   ③ 桌面落盘或微信验证的问题（与模型无关）。
 * 桌面的 replay/ 只能重放 ②③（纯重放我们这层）；本模块补的是**半重放时的模型输入/输出证据**。
 *
 * 四条硬约束（改这个文件前先读）：
 * 1. **默认零写入**：只有设置了 `FRONTEND_CODE_TURN_CAPTURE_DIR` 才启用。未设置时本模块
 *    **一次 fs 调用都不发生**（不 stat、不 mkdir、不建流）—— AGENTS.md 里「服务端零磁盘写入」
 *    这条安全性质不能因为一个诊断工具而破掉。所以所有 fs 操作都在「已启用」分支之后，
 *    并且全部经注入的 `CodeTurnCaptureFs` 缝（测试用陷阱 fs 断言零调用）。
 * 2. **绝不写图片 base64**：参考图在请求里是 data URL；捕获时一律替换成 sha256/尺寸占位。
 *    落盘前所有字符串都要过 `replaceImageDataUrls()`，这是硬保证，不是「模型输出里应该没有图」。
 * 3. **不改 wire**：本模块只写文件，绝不往响应里加字段（调用方 `code-turn.service.ts` 也保持
 *    200 响应的 7 键不变式）。
 * 4. **拒绝危险目录**：目录必须已存在且可写（不自动创建），落在仓库内或含 `templates/`、
 *    `miniprogram/` 段一律抛错拒绝 —— 诊断证据只能落在 userData 这类仓库外目录。
 *
 * 这不是产品功能：captain 需要排查真实失败时，带着环境变量启动服务端并指定一个仓库外目录。
 */

import { createHash } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

import { AgentConfigurationError } from '../runtime';
import type { AgentRunResult } from '../runtime';
import type { CodeTurnRequestImage } from './code-edit-schema';
import type { CodeTurnFacts } from './code-turn-prompt';
import type { ChatContentPart } from '../runtime';

/** 启用开关：值 = 目标目录（绝对路径，必须已存在且可写）。 */
export const CODE_TURN_CAPTURE_ENV = 'FRONTEND_CODE_TURN_CAPTURE_DIR';

/** 单字段捕获上限：防止某次异常输出把证据文件写成几十 MB。 */
export const CODE_TURN_CAPTURE_MAX_TEXT_CHARS = 200_000;

/** 工具参数原文上限（参数是短的 id/过滤串，这里只为兜底异常输入）。 */
export const CODE_TURN_CAPTURE_MAX_ARGS_CHARS = 300;

/** fs 缝：生产用 node:fs，测试可注入陷阱实现以断言「未启用时零 IO」。 */
export interface CodeTurnCaptureFs {
  readonly constants: { readonly W_OK: number };
  existsSync(path: string): boolean;
  statSync(path: string): { isDirectory(): boolean };
  accessSync(path: string, mode?: number): void;
  realpathSync(path: string): string;
  writeFileSync(path: string, data: string, options: { encoding: 'utf8'; mode: number }): void;
}

const nodeFs: CodeTurnCaptureFs = {
  constants: { W_OK: fsConstants.W_OK },
  existsSync: (path) => existsSync(path),
  statSync: (path) => statSync(path),
  accessSync: (path, mode) => accessSync(path, mode),
  realpathSync: (path) => realpathSync(path),
  writeFileSync: (path, data, options) => writeFileSync(path, data, options),
};

/**
 * 仓库根探测（**只在已启用时调用**，所以不会破坏「未启用零 IO」）。
 *
 * 两条来源：
 * 1. 编译/源码布局：本文件位于 `<repo>/server/{src,dist}/agent/frontend-reconstruct/`，
 *    向上四级即仓库根 —— 这是生产运行时的主路径；
 * 2. 兜底：从 cwd 向上找 `.git` / `AGENTS.md`（测试在 ESM 下 `__dirname` 不可用时走这条）。
 */
function detectRepoRoot(fs: CodeTurnCaptureFs): string {
  if (typeof __dirname === 'string' && __dirname.length > 0) {
    const fromModule = resolve(__dirname, '..', '..', '..', '..');
    if (fs.existsSync(join(fromModule, 'AGENTS.md'))) return fromModule;
  }
  let dir = resolve(process.cwd());
  for (let depth = 0; depth < 6; depth += 1) {
    if (fs.existsSync(join(dir, '.git')) || fs.existsSync(join(dir, 'AGENTS.md'))) return dir;
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(process.cwd());
}

export interface CodeTurnCaptureOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fs?: CodeTurnCaptureFs;
  readonly repoRoot?: string;
  readonly now?: () => Date;
}

/** 已校验通过的捕获目标（构造期算一次；没设环境变量时为 null）。 */
export interface CodeTurnCaptureTarget {
  readonly dir: string;
  readonly fs: CodeTurnCaptureFs;
  readonly now: () => Date;
}

/**
 * 解析并**校验**捕获目标。返回值语义：
 * - `null`：未启用（环境变量没设 / 空串）—— 此时**一次 fs 调用都没有**，这是默认路径；
 * - 非 null：目录已存在、是目录、可写、且不在仓库内。
 *
 * 配置非法一律抛 `AgentConfigurationError`（服务端启动即炸，不静默降级：
 * 「我要了证据却没有证据」比「服务起不来」更危险）。
 */
export function resolveCodeTurnCaptureTarget(
  options: CodeTurnCaptureOptions = {},
): CodeTurnCaptureTarget | null {
  const env = options.env ?? process.env;
  const raw = env[CODE_TURN_CAPTURE_ENV];
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;

  const fs = options.fs ?? nodeFs;
  const repoRoot = options.repoRoot ?? detectRepoRoot(fs);
  const requested = raw.trim();
  if (!isAbsolute(requested)) {
    throw new AgentConfigurationError(
      `${CODE_TURN_CAPTURE_ENV} 必须是绝对路径（当前值不是：${requested}）。`,
    );
  }
  if (!fs.existsSync(requested)) {
    throw new AgentConfigurationError(
      `${CODE_TURN_CAPTURE_ENV} 指向的目录不存在：${requested}。`
      + '本模块不会自动创建目录（避免在仓库里悄悄建出证据目录），请先手动建好（例如 userData 下）。',
    );
  }
  if (!fs.statSync(requested).isDirectory()) {
    throw new AgentConfigurationError(`${CODE_TURN_CAPTURE_ENV} 指向的不是目录：${requested}。`);
  }
  try {
    fs.accessSync(requested, fs.constants.W_OK);
  } catch {
    throw new AgentConfigurationError(`${CODE_TURN_CAPTURE_ENV} 指向的目录不可写：${requested}。`);
  }
  const real = safeRealpath(fs, requested);
  assertOutsideForbiddenRoots(real, repoRoot, fs);
  return { dir: real, fs, now: options.now ?? (() => new Date()) };
}

/** 大小写不敏感（Windows）+ 分隔符归一：防止 `E:\Repo` / `e:/repo` 绕过判定。 */
function normalizePath(value: string): string {
  const normalized = resolve(value).split(/[\\/]+/).join('/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isInside(child: string, parent: string): boolean {
  const c = normalizePath(child);
  const p = normalizePath(parent);
  return c === p || c.startsWith(p.endsWith('/') ? p : p + '/');
}

function safeRealpath(fs: CodeTurnCaptureFs, value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    // realpath 失败（权限/损坏链接）不阻断：后续的仓库判定仍用解析后的绝对路径。
    return resolve(value);
  }
}

/**
 * 危险目录判定：落在仓库内 / 任一祖先含 `templates` 或 `miniprogram` 段 → 拒绝。
 *
 * 用 realpath 后的路径判定，防止「在 userData 建一个指向仓库的符号链接」绕过。
 * `templates/`、`miniprogram/` 单独再查一遍：它们也可能出现在仓库外的同名目录里
 * （那种目录同样是正式资产或镜像，不该混进诊断证据）。
 */
function assertOutsideForbiddenRoots(realDir: string, repoRoot: string, fs: CodeTurnCaptureFs): void {
  if (isInside(realDir, repoRoot) || isInside(realDir, safeRealpath(fs, repoRoot))) {
    throw new AgentConfigurationError(
      `${CODE_TURN_CAPTURE_ENV} 不允许落在仓库内：${realDir}（仓库根 ${repoRoot}）。`
      + '诊断证据只能写到仓库外目录（例如 userData/frontend-code-edit/capture）。',
    );
  }
  const segments = normalizePath(realDir).split('/');
  for (const banned of ['templates', 'miniprogram']) {
    if (segments.includes(banned)) {
      throw new AgentConfigurationError(
        `${CODE_TURN_CAPTURE_ENV} 不允许落在 ${banned}/ 目录下：${realDir}。`,
      );
    }
  }
}

/** 一次 code-turn 的捕获句柄：只在目标非 null 时构造。 */
export interface CodeTurnCapture {
  /** 本次捕获的证据文件绝对路径（只在服务端日志里出现，不进 wire）。 */
  readonly filePath: string;
  /** 模型**输入**证据：系统提示指纹 + 用户正文（图片已替换成指纹）+ 传给模型的 issues 文案。 */
  start(input: CodeTurnCaptureStartInput): void;
  /** 每一轮模型的**输出**证据（含工具调用序列）。 */
  run(result: AgentRunResult, attemptsByStep?: ReadonlyMap<number, number>): void;
  /** 失败证据：模型错误 / 契约拒绝 / 内部错误都要留一行，否则「失败时没证据」。 */
  failure(code: string, message: string): void;
  /** wire 结果证据（只记摘要，不记响应正文）。 */
  wire(input: CodeTurnWireCaptureInput): void;
  /** 落盘（一次写，0o600）。只写一次；空内容不落文件。 */
  flush(): void;
}

export interface CodeTurnCaptureStartInput {
  readonly request: {
    /** 业务 requestId（请求体里的那个），用于与桌面 `replay/round-<n>.json` 对齐。 */
    readonly requestId: string;
    readonly targetPages: readonly string[];
    readonly images: readonly CodeTurnRequestImage[];
    readonly instructions: string;
    readonly candidateFiles: readonly unknown[];
  };
  readonly systemPrompt: string;
  readonly userMessage: string | readonly ChatContentPart[];
  readonly facts: CodeTurnFacts;
}

export interface CodeTurnWireCaptureInput {
  readonly outcome: string;
  readonly operations: number;
  readonly payloadBytes: number;
  readonly stopReason: string;
  readonly modelCalls: number;
  readonly latencyMs: number;
}

/**
 * 打开一次捕获（未启用时返回 null —— 调用方据此完全不碰 fs）。
 *
 * 文件名 `<requestId>-turn-<n>.ndjson`：一次 code-turn 一个文件，
 * 与桌面的 runId/attempt 目录一一对应，方便两边按 requestId 对齐。
 */
export function openCodeTurnCapture(
  target: CodeTurnCaptureTarget | null,
  input: { readonly requestId: string; readonly turn: number },
): CodeTurnCapture | null {
  if (target === null) return null;
  const file = join(target.dir, captureFileName(input.requestId, input.turn));
  return new NdjsonCodeTurnCapture(target, file, input.requestId, input.turn);
}

/** requestId/turn → 安全文件名（requestId 已受契约约束，这里再兜一层防路径注入）。 */
export function captureFileName(requestId: string, turn: number): string {
  const safeId = requestId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  const safeTurn = Number.isFinite(turn) ? Math.max(0, Math.floor(turn)) : 0;
  return `${safeId}-turn-${safeTurn}.ndjson`;
}

class NdjsonCodeTurnCapture implements CodeTurnCapture {
  private readonly lines: string[] = [];
  private flushed = false;

  constructor(
    private readonly target: CodeTurnCaptureTarget,
    readonly filePath: string,
    private readonly requestId: string,
    private readonly turn: number,
  ) {}

  start(input: CodeTurnCaptureStartInput): void {
    const userText = userMessageText(input.userMessage);
    const digest = imageDigestOf(input.request.images[0]);
    const issues = issueLinesOf(userText);
    this.push({
      event: 'capture_start',
      // 业务 requestId（请求体）：捕获文件名用的是请求级 id，两者都留才便于和桌面 replay/ 对齐。
      codeRequestId: input.request.requestId,
      systemPromptSha256: sha256Text(input.systemPrompt),
      systemPromptChars: input.systemPrompt.length,
      targetPages: [...input.request.targetPages],
      instructionsChars: input.request.instructions.length,
      candidateFiles: input.request.candidateFiles.length,
      facts: {
        pages: input.facts.pages.length,
        components: input.facts.components.length,
        dataPaths: input.facts.dataPaths.length,
        actions: input.facts.actions.length,
      },
      // 「传回前的 issues 文案」：模型实际看到的那几行（不是宿主的原始 code/path）。
      issues,
      userTextChars: userText.length,
      userText: this.text(userText),
      imageDigest: digest,
    });
  }

  run(result: AgentRunResult, attemptsByStep?: ReadonlyMap<number, number>): void {
    const assistants = result.messages.filter((message) => message.role === 'assistant');
    result.steps.forEach((step, index) => {
      const message = assistants[index];
      const calls = message?.toolCalls ?? [];
      const content = typeof message?.content === 'string' ? message.content : '';
      const attempt = (attemptsByStep?.get(step.step) ?? 0) + 1;
      const promptTokens = step.promptTokens;
      const completionTokens = step.completionTokens;
      this.push({
        event: 'model_call',
        step: step.step,
        attempt,
        finishReason: step.finishReason,
        truncated: step.truncated === true,
        // 本轮「没产出可用东西」= 被截断，或既没工具调用也没正文（空回复提示那轮）。
        // 运行级 degraded 另记在 run_end，避免两个语义混成一个字段。
        degraded: step.truncated === true || (calls.length === 0 && content.trim().length === 0),
        emptyReplyNudge: step.note === 'empty_reply_nudge',
        usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
        latencyMs: step.latencyMs,
        contentChars: content.length,
        content: this.text(content),
        toolCalls: calls.map((call) => ({
          name: call.name,
          argsSha256: sha256Text(call.argumentsText),
          argsChars: call.argumentsText.length,
          args: this.shortText(call.argumentsText, CODE_TURN_CAPTURE_MAX_ARGS_CHARS),
        })),
      });
    });
    this.push({
      event: 'run_end',
      status: result.status,
      stopReason: result.stopReason,
      modelCalls: result.modelCalls,
      toolCallCount: result.toolCalls.length,
      toolOkCount: result.toolCalls.filter((call) => call.ok).length,
      toolNames: result.toolCalls.map((call) => call.name),
      usage: {
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
      },
      latencyMs: result.latencyMs,
      model: result.model,
      truncated: result.truncated === true,
      degraded: result.degraded === true,
      messageCount: result.messages.length,
      replyChars: result.reply.length,
    });
  }

  failure(code: string, message: string): void {
    this.push({ event: 'failure', code, message: this.text(message) });
  }

  wire(input: CodeTurnWireCaptureInput): void {
    this.push({
      event: 'wire',
      outcome: input.outcome,
      operations: input.operations,
      payloadBytes: input.payloadBytes,
      stopReason: input.stopReason,
      modelCalls: input.modelCalls,
      latencyMs: input.latencyMs,
    });
  }

  flush(): void {
    if (this.flushed || this.lines.length === 0) return;
    this.flushed = true;
    this.target.fs.writeFileSync(this.filePath, this.lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  private push(event: Record<string, unknown>): void {
    this.lines.push(JSON.stringify({
      ...event,
      requestId: this.requestId,
      turn: this.turn,
      at: this.target.now().toISOString(),
    }));
  }

  private text(value: string): string {
    return replaceImageDataUrls(value, CODE_TURN_CAPTURE_MAX_TEXT_CHARS);
  }

  private shortText(value: string, limit: number): string {
    return replaceImageDataUrls(value, limit);
  }
}

/** 用户消息 → 纯文本（类型化片段只取 text 部分；图片只走 digest，不进文本）。 */
export function userMessageText(message: string | readonly ChatContentPart[]): string {
  if (typeof message === 'string') return message;
  return message
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

/** 「传回前的 issues 文案」：模型实际读到的那几行（`- [CODE_EDIT_*] path：message`）。 */
export function issueLinesOf(userText: string): string[] {
  return userText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^- \[CODE_EDIT_[A-Z_]+\]/.test(line));
}

/**
 * 图片指纹：**只留 sha256/长度/类型**，永不落 base64。
 *
 * 用解码后的字节算摘要，这样桌面那边拿到同一张图的字节也能算出同一个值来对齐。
 */
export function imageDigestOf(image: CodeTurnRequestImage | undefined): {
  readonly sha256: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly dataUrlChars: number;
} | null {
  if (image === undefined) return null;
  const sha256 = createHash('sha256').update(Buffer.from(image.dataBase64, 'base64')).digest('hex');
  return {
    sha256,
    mediaType: image.mediaType,
    bytes: image.bytes,
    dataUrlChars: image.dataBase64.length,
  };
}

const DATA_URL_PATTERN = /data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/g;

/**
 * 把任何内联图片 data URL 换成指纹占位并截断。
 *
 * 这是「绝不写 base64」的**唯一执行点**：模型正文、用户正文、工具参数都要过它，
 * 不依赖「这些字段应该没有图片」这种假设。
 */
export function replaceImageDataUrls(value: string, limit: number = CODE_TURN_CAPTURE_MAX_TEXT_CHARS): string {
  const replaced = value.replace(DATA_URL_PATTERN, (match) => {
    const base64 = match.slice(match.indexOf(',') + 1).replace(/\s+/g, '');
    const digest = createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');
    return `<imageDigest:sha256:${digest};base64Chars:${base64.length}>`;
  });
  if (replaced.length <= limit) return replaced;
  return replaced.slice(0, limit) + '…[capture 已按上限截断]';
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
