/**
 * 统一 trace sink：一轮 turn 的结构化过程记录（turn / tool / 字节数 / 耗时 / stopReason）。
 *
 * 三件事必须同时成立（H1 文档 §3.3）：
 * 1. **结构化**：一条事件一行 NDJSON，字段固定、只写标量，方便事后按 runId 复盘；
 * 2. **可落文件**：但默认关闭，由宿主显式给 `baseDir` 才写；
 * 3. **路径与内容安全**：落盘路径只用「日期 + 脱敏 runId」这种相对标识，
 *    内容过与 issue 同一套白名单投影（不写 prompt / 源码 / base64 / 密钥 / 绝对路径）。
 *
 * 刻意不使用 nest Logger 以外的任何依赖：文件 sink 只用 `node:fs` 同步追写，
 * 单进程单 run 顺序写，避免并发交错；写失败静默降级为「不再写」，绝不拖垮主链路。
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';

import type { AgentLogEvent, AgentLogLevel } from './runtime.types';
import { sanitizeTurnIssueText } from './turn-issue';

export type TurnTraceEventName =
  | 'turn_start'
  | 'turn_model_call'
  | 'turn_validation'
  | 'turn_end'
  | 'turn_trace_truncated'
  | 'turn_trace_degraded';

/** 结构化 step 记录：只允许标量字段。 */
export interface TurnTraceEvent {
  readonly event: TurnTraceEventName;
  readonly level?: AgentLogLevel;
  /** 链路标签（app-assistant / store-setup / workspace / frontend-reconstruct / code-turn）。 */
  readonly surface?: string;
  readonly runId?: string;
  readonly requestId?: string;
  /** 第几轮（多轮 loop）与第几步（单轮内的模型/工具步）。 */
  readonly turn?: number;
  readonly step?: number;
  readonly tool?: string;
  readonly code?: string;
  readonly path?: string;
  readonly status?: string;
  readonly stopReason?: string;
  readonly reason?: string;
  readonly modelCalls?: number;
  readonly toolCalls?: number;
  readonly attempts?: number;
  readonly issueCount?: number;
  readonly bytes?: number;
  readonly durationMs?: number;
  readonly latencyMs?: number;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly truncated?: boolean;
}

export interface TurnTraceSink {
  event(event: TurnTraceEvent): void;
  flush?(): Promise<void>;
}

/** 一次 run 的 trace 文件上限：默认 1 MiB（超出只写一条截断事件后停写）。 */
export const DEFAULT_TRACE_MAX_BYTES_PER_RUN = 1024 * 1024;

/** 单字段字符串上限：trace 是过程证据，不是内容仓库。 */
export const MAX_TRACE_TEXT_CHARS = 200;

/** 允许落盘/输出的字段白名单（新增字段必须同时更新这里，否则被静默丢弃）。 */
export const TURN_TRACE_KEYS: readonly (keyof TurnTraceEvent)[] = Object.freeze([
  'event',
  'level',
  'surface',
  'runId',
  'requestId',
  'turn',
  'step',
  'tool',
  'code',
  'path',
  'status',
  'stopReason',
  'reason',
  'modelCalls',
  'toolCalls',
  'attempts',
  'issueCount',
  'bytes',
  'durationMs',
  'latencyMs',
  'promptTokens',
  'completionTokens',
  'truncated',
]);

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** runId 脱敏：不合规就用一次性随机 id，绝不把外部字符串拼进路径。 */
export function sanitizeTraceRunId(runId: string | undefined): string {
  if (typeof runId === 'string' && RUN_ID_PATTERN.test(runId)) return runId;
  return `run_${randomUUID()}`;
}

/**
 * trace 文本脱敏：复用 issue 的剔除规则（绝对路径/密钥/base64/源码片段/内部 URL），
 * 再按 trace 上限截断。空值返回 undefined，让字段整条消失而不是写成空串。
 */
export function sanitizeTraceText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = sanitizeTurnIssueText(value);
  if (cleaned.length === 0) return undefined;
  return cleaned.length > MAX_TRACE_TEXT_CHARS ? `${cleaned.slice(0, MAX_TRACE_TEXT_CHARS - 1)}…` : cleaned;
}

/** 把任意事件投影成「只含白名单标量」的对象；未知字段与非标量一律丢弃。 */
export function projectTurnTraceEvent(event: TurnTraceEvent): Record<string, string | number | boolean> {
  const projected: Record<string, string | number | boolean> = {};
  for (const key of TURN_TRACE_KEYS) {
    const value = event[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'number') {
      if (Number.isFinite(value)) projected[key] = value;
      continue;
    }
    if (typeof value === 'boolean') {
      projected[key] = value;
      continue;
    }
    if (typeof value === 'string') {
      const cleaned = sanitizeTraceText(value);
      if (cleaned !== undefined) projected[key] = cleaned;
    }
  }
  return projected;
}

/** 内存 sink：测试与「只想拿结构化 trace 返回给调用方」的场景用。 */
export interface MemoryTraceSink extends TurnTraceSink {
  readonly events: readonly TurnTraceEvent[];
  clear(): void;
}

export function createMemoryTraceSink(): MemoryTraceSink {
  const events: TurnTraceEvent[] = [];
  return {
    get events() {
      return events;
    },
    event(entry) {
      events.push(entry);
    },
    clear() {
      events.length = 0;
    },
  };
}

/** Nest sink：复用既有 `formatAgentLogEvent` 的折叠策略（只打标量、一行一条）。 */
export function createNestTraceSink(
  logger: { log(message: string): void; warn(message: string): void; debug?(message: string): void; error?(message: string): void },
): TurnTraceSink {
  const emit = (text: string): void => {
    logger.log(text);
  };
  return {
    event(entry) {
      const projected = projectTurnTraceEvent(entry);
      const text = Object.entries(projected)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(' ');
      const level = entry.level ?? 'info';
      if (level === 'error' && typeof logger.error === 'function') logger.error(text);
      else if (level === 'warn') logger.warn(text);
      else if (level === 'debug' && typeof logger.debug === 'function') logger.debug(text);
      else emit(text);
    },
  };
}

/** 多 sink 广播：例如「Nest 一行日志 + 文件 NDJSON」同时开启。 */
export function createCompositeTraceSink(...sinks: readonly TurnTraceSink[]): TurnTraceSink {
  return {
    event(entry) {
      for (const sink of sinks) {
        try {
          sink.event(entry);
        } catch {
          // 单个 sink 失败不影响其它 sink，也不影响主链路。
        }
      }
    },
    async flush() {
      for (const sink of sinks) {
        if (typeof sink.flush === 'function') await sink.flush();
      }
    },
  };
}

export interface FileTraceSinkOptions {
  /** 宿主配置的绝对目录；本 sink 只在它下面按「日期/runId.ndjson」写。 */
  readonly baseDir: string;
  readonly runId?: string;
  readonly maxBytesPerRun?: number;
  readonly now?: () => Date;
}

export interface FileTraceSink extends TurnTraceSink {
  /** 相对标识（`YYYY-MM-DD/<runId>.ndjson`）：可以进日志/UI，不含盘符与根目录。 */
  readonly relativePath: string;
  readonly bytesWritten: number;
  /** 达到字节上限后停写。 */
  readonly truncated: boolean;
  /** 写盘失败后进入降级态（不再尝试，不影响主链路）。 */
  readonly degraded: boolean;
  close(): void;
}

function formatDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = `${date.getUTCMonth() + 1}`.padStart(2, '0');
  const day = `${date.getUTCDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 文件 sink：`<baseDir>/<YYYY-MM-DD>/<runId>.ndjson`，一行一条事件。
 *
 * 安全约束：
 * - runId 必须过 `^[A-Za-z0-9_-]{1,64}$`，否则换成随机 id（模型/用户串永不进路径）；
 * - 解析后的绝对路径必须仍在 baseDir 内（双保险，防 `..`）；
 * - 只写白名单标量字段，文本过 issue 同源脱敏；
 * - 超过 `maxBytesPerRun` 只写一条 `turn_trace_truncated`；
 * - 任何写盘异常 → `degraded = true` 并停止写，绝不抛给调用方。
 */
export function createFileTraceSink(options: FileTraceSinkOptions): FileTraceSink {
  if (typeof options.baseDir !== 'string' || options.baseDir.trim().length === 0) {
    throw new Error('createFileTraceSink 需要非空的 baseDir。');
  }
  const baseDir = resolve(options.baseDir);
  const runId = sanitizeTraceRunId(options.runId);
  const maxBytes = options.maxBytesPerRun ?? DEFAULT_TRACE_MAX_BYTES_PER_RUN;
  const now = options.now ?? (() => new Date());
  const dateDir = formatDate(now());
  const relativePath = `${dateDir}/${runId}.ndjson`;
  const resolvedAbsolute = resolve(join(baseDir, dateDir, `${runId}.ndjson`));
  const insideBaseDir =
    resolvedAbsolute === baseDir || resolvedAbsolute.startsWith(`${baseDir}${sep}`);
  if (!insideBaseDir) {
    throw new Error('trace 落盘路径越出 baseDir。');
  }

  let bytesWritten = 0;
  let truncated = false;
  let degraded = false;
  let closed = false;

  const write = (line: string): void => {
    if (degraded || closed) return;
    try {
      mkdirSync(join(baseDir, dateDir), { recursive: true });
      appendFileSync(resolvedAbsolute, line, { encoding: 'utf8' });
      bytesWritten += Buffer.byteLength(line, 'utf8');
    } catch {
      degraded = true;
    }
  };

  return {
    get relativePath() {
      return relativePath;
    },
    get bytesWritten() {
      return bytesWritten;
    },
    get truncated() {
      return truncated;
    },
    get degraded() {
      return degraded;
    },
    event(entry) {
      if (closed || degraded) return;
      if (truncated) return;
      const projected = projectTurnTraceEvent(entry);
      const line = `${JSON.stringify({ ts: now().toISOString(), ...projected })}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (bytesWritten + lineBytes > maxBytes) {
        truncated = true;
        write(
          `${JSON.stringify({
            ts: now().toISOString(),
            event: 'turn_trace_truncated',
            surface: projected.surface,
            runId: projected.runId,
            reason: 'max_bytes_per_run',
            bytes: bytesWritten,
          })}\n`,
        );
        return;
      }
      write(line);
    },
    close() {
      closed = true;
    },
  };
}

/** 便于宿主把 sink 直接当 `AgentLogSink` 用（runtime 事件与 turn 事件同源）。 */
export function traceSinkToAgentLogSink(sink: TurnTraceSink): { log(event: AgentLogEvent): void } {
  return {
    log(event: AgentLogEvent) {
      const mapped: TurnTraceEvent = {
        event: 'turn_model_call',
        ...(typeof event.level === 'string' ? { level: event.level } : {}),
        ...(typeof event.runId === 'string' ? { runId: event.runId } : {}),
        ...(typeof event.requestId === 'string' ? { requestId: event.requestId } : {}),
        ...(typeof event.code === 'string' ? { code: event.code } : {}),
        ...(typeof event.durationMs === 'number' ? { durationMs: event.durationMs } : {}),
        ...(typeof event.step === 'number' ? { step: event.step } : {}),
        reason: event.event,
      };
      sink.event(mapped);
    },
  };
}
