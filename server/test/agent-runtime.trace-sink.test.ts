import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_TRACE_MAX_BYTES_PER_RUN,
  MAX_TRACE_TEXT_CHARS,
  TURN_STOP_REASONS,
  TURN_TRACE_KEYS,
  createCompositeTraceSink,
  createFileTraceSink,
  createMemoryTraceSink,
  createNestTraceSink,
  projectTurnTraceEvent,
  sanitizeTraceRunId,
  sanitizeTraceText,
  traceSinkToAgentLogSink,
} from '../src/agent/runtime';

/*
 * 从 agent-runtime.turn-runner.test.ts 迁出（H7），断言逐字保留；
 * 末尾补了三条原本由 runTurn 承载、但与被删符号无关的守卫（事件序列 / 泄漏面 / 结构不回灌）。
 */

const RUNTIME_DIR = join(process.cwd(), 'src/agent/runtime');

function listTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...listTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('trace-sink：结构化、可落盘、不含禁止内容', () => {
  it('memory sink 收事件；投影只保留白名单标量', () => {
    const sink = createMemoryTraceSink();
    sink.event({ event: 'turn_start', surface: 'code-turn', turn: 1 });
    sink.event({ event: 'turn_model_call', tool: 'propose', bytes: 12, durationMs: 5, stopReason: 'final_answer' });
    expect(sink.events).toHaveLength(2);

    const projected = projectTurnTraceEvent({
      event: 'turn_end',
      stopReason: 'final_answer',
      turn: 2,
      // 下面这些非白名单/非标量字段必须被丢弃
      prompt: 'SYSTEM PROMPT 不该出现',
      source: '<view class="x">源码</view>',
      nested: { a: 1 } as unknown as string,
      requestId: 'req_1',
    } as never);
    expect(projected.event).toBe('turn_end');
    expect(projected.requestId).toBe('req_1');
    expect(JSON.stringify(projected)).not.toContain('SYSTEM PROMPT');
    expect(JSON.stringify(projected)).not.toContain('<view');
  });

  it('文本脱敏：绝对路径/密钥/base64 被剔除，空值返回 undefined', () => {
    expect(sanitizeTraceText('E:\\repo\\a.wxml')).toBe('<路径>');
    expect(sanitizeTraceText('Bearer abcdefghijkl')).toBe('<已脱敏>');
    expect(sanitizeTraceText('   ')).toBeUndefined();
    expect(sanitizeTraceText(42)).toBeUndefined();
  });

  it('文件 sink 落盘为 NDJSON，字段结构化且路径为相对标识', () => {
    const baseDir = makeTempDir('turn-trace-');
    const sink = createFileTraceSink({ baseDir, runId: 'run_abc123', now: () => new Date('2026-12-07T01:02:03Z') });
    expect(sink.relativePath).toBe('2026-12-07/run_abc123.ndjson');
    expect(sink.relativePath).not.toMatch(/[A-Za-z]:/);
    expect(sink.relativePath).not.toContain(baseDir);

    sink.event({
      event: 'turn_model_call',
      surface: 'code-turn',
      runId: 'run_abc123',
      turn: 1,
      step: 1,
      tool: 'propose_frontend_draft',
      bytes: 3182,
      durationMs: 4653,
      stopReason: 'final_answer',
      code: 'DRAFT_UNKNOWN_COMPONENT',
      path: '$.draft.pages[0]',
    });
    sink.event({ event: 'turn_end', surface: 'code-turn', stopReason: 'max_model_calls', issueCount: 1 });
    sink.close();

    const written = readFileSync(join(baseDir, sink.relativePath), 'utf8').trim().split('\n');
    expect(written).toHaveLength(2);
    const first = JSON.parse(written[0] as string) as Record<string, unknown>;
    expect(first.event).toBe('turn_model_call');
    expect(first.tool).toBe('propose_frontend_draft');
    expect(first.bytes).toBe(3182);
    expect(first.durationMs).toBe(4653);
    expect(first.ts).toBe('2026-12-07T01:02:03.000Z');
    const second = JSON.parse(written[1] as string) as Record<string, unknown>;
    expect(second.stopReason).toBe('max_model_calls');
  });

  it('落盘内容不含 base64 / 源码 / prompt / 密钥 / 盘符', () => {
    const baseDir = makeTempDir('turn-trace-clean-');
    const sink = createFileTraceSink({ baseDir, runId: 'run_clean' });
    sink.event({
      event: 'turn_model_call',
      surface: 'code-turn',
      code: 'CODE_EDIT_FORBIDDEN_CONTENT',
      path: 'src/pages/home/index.wxss',
      reason: 'E:\\repo\\src\\a.wxss 里命中 sk-live-abcdef123456 与 data:image/png;base64,' + 'Z'.repeat(80),
      tool: 'propose',
    });
    sink.event({ event: 'turn_end', status: 'invalid', stopReason: 'model_error' });
    sink.close();

    const text = readFileSync(join(baseDir, sink.relativePath), 'utf8');
    expect(text).not.toContain('E:\\repo');
    expect(text).not.toContain('sk-live-abcdef123456');
    expect(text).not.toContain('Z'.repeat(80));
    expect(text).not.toContain('SYSTEM');
    expect(text).toContain('CODE_EDIT_FORBIDDEN_CONTENT');
  });

  it('非法 runId 被换成一次性 id，绝不拼进路径', () => {
    const baseDir = makeTempDir('turn-trace-runid-');
    expect(sanitizeTraceRunId('../evil')).toMatch(/^run_[0-9a-f-]{36}$/);
    expect(sanitizeTraceRunId('run_ok-1')).toBe('run_ok-1');
    expect(sanitizeTraceRunId(undefined)).toMatch(/^run_/);
    const sink = createFileTraceSink({ baseDir, runId: '../evil' });
    expect(sink.relativePath).not.toContain('..');
    expect(sink.relativePath.split('/')).toHaveLength(2);
    sink.close();
  });

  it('超过单文件上限只写一条截断事件', () => {
    const baseDir = makeTempDir('turn-trace-cap-');
    const sink = createFileTraceSink({ baseDir, runId: 'run_cap', maxBytesPerRun: 200 });
    expect(DEFAULT_TRACE_MAX_BYTES_PER_RUN).toBe(1024 * 1024);
    for (let index = 0; index < 20; index += 1) {
      sink.event({ event: 'turn_model_call', step: index, tool: 'propose_frontend_draft', bytes: index });
    }
    sink.close();
    expect(sink.truncated).toBe(true);
    const lines = readFileSync(join(baseDir, sink.relativePath), 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>;
    expect(last.event).toBe('turn_trace_truncated');
    expect(last.reason).toBe('max_bytes_per_run');
  });

  it('写盘失败静默降级，不抛给调用方', () => {
    const baseDir = makeTempDir('turn-trace-degraded-');
    const asFile = join(baseDir, 'not-a-dir');
    writeFileSync(asFile, 'x');
    mkdirSync(baseDir, { recursive: true });
    const sink = createFileTraceSink({ baseDir: join(asFile, 'nested'), runId: 'run_x' });
    expect(() => sink.event({ event: 'turn_end' })).not.toThrow();
    expect(sink.degraded).toBe(true);
    sink.close();
  });
});

describe('trace 不回灌与不泄漏（迁自已删除的 runTurn 用例，H7）', () => {
  it('一轮的事件序列落进 sink 后仍只有白名单标量，stopReason 一律来自统一词汇表', () => {
    const sink = createMemoryTraceSink();
    for (const event of [
      { event: 'turn_start', surface: 'code-turn', turn: 1 },
      { event: 'turn_model_call', durationMs: 12 },
      { event: 'turn_end', durationMs: 20, stopReason: 'final_answer' },
    ]) {
      sink.event(event as never);
    }
    expect(sink.events.map((entry) => entry.event)).toEqual(['turn_start', 'turn_model_call', 'turn_end']);

    const reasons = sink.events
      .map((entry) => (entry as { stopReason?: string }).stopReason)
      .filter((reason): reason is string => reason !== undefined);
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) expect(TURN_STOP_REASONS).toContain(reason);
  });

  it('即使调用方把 prompt / 模型原文 / 源码 / 密钥塞进事件，投影后也一条都不留', () => {
    const secretText = 'E:\\repo\\src\\a.wxml 里有 sk-live-abcdef123456 与 <view class="menu">{{item.name}}</view>';
    const projected = projectTurnTraceEvent({
      event: 'turn_end',
      systemPrompt: 'SYSTEM PROMPT 不得外泄',
      userMessage: 'USER UTTERANCE 不得外泄',
      reply: secretText,
      snippet: '<view class="menu">{{item.name}}</view>',
      apiKey: 'sk-live-abcdef123456',
      stopReason: 'final_answer',
    } as never);

    // ① 只留白名单里的键；prompt / 原文 / 源码 / 密钥这些未知字段一律丢弃。
    for (const key of Object.keys(projected)) expect(TURN_TRACE_KEYS).toContain(key);
    expect(Object.keys(projected).sort()).toEqual(['event', 'stopReason']);
    expect(projected.stopReason).toBe('final_answer');

    // ② 序列化后一个敏感标记都不许留。
    const serialized = JSON.stringify(projected);
    for (const marker of [
      'SYSTEM PROMPT',
      'USER UTTERANCE',
      'sk-live-abcdef123456',
      'E:\\repo',
      '<view class',
      secretText,
    ]) {
      expect(serialized).not.toContain(marker);
    }
  });

  it('结构守卫：构造模型请求的模块一律不 import trace-sink，trace 结构上无法回灌 messages', () => {
    const srcRoot = join(process.cwd(), 'src');
    const messagesBuilders: string[] = [];
    const traceConsumers: string[] = [];
    for (const file of listTsFiles(join(RUNTIME_DIR))) {
      const source = readFileSync(file, 'utf8');
      const relative = file.slice(srcRoot.length + 1).split('\\').join('/');
      if (source.includes('ChatCompletionRequest')) messagesBuilders.push(relative);
      if (source.includes('trace-sink')) traceConsumers.push(relative);
    }

    // ① 守卫不能空跑：runtime 里确实还有人在构造模型请求。
    expect(messagesBuilders).toContain('agent/runtime/agent-loop.ts');
    // ② trace 的唯一消费者是 barrel；任何请求构造模块都不许碰它。
    expect(traceConsumers.sort()).toEqual(['agent/runtime/index.ts']);
    for (const builder of messagesBuilders) expect(traceConsumers).not.toContain(builder);
  });

  it('composite sink 广播：单个 sink 抛错不影响其它 sink，也不影响主链路', () => {
    const memory = createMemoryTraceSink();
    const broken = { event: () => { throw new Error('磁盘满了'); } };
    const composite = createCompositeTraceSink(broken, memory);
    // 观测链路绝不能把主链路带崩。
    expect(() => composite.event({ event: 'turn_end', stopReason: 'final_answer' })).not.toThrow();
    expect(memory.events).toHaveLength(1);
    expect(memory.events[0]).toEqual({ event: 'turn_end', stopReason: 'final_answer' });
  });

  it('nest sink 只吐一行文本、内容走投影，超长文本按 MAX_TRACE_TEXT_CHARS 截断', () => {
    const lines: string[] = [];
    const sink = createNestTraceSink({
      log: (line: string) => lines.push(line),
      warn: (line: string) => lines.push('WARN ' + line),
    });
    sink.event({ event: 'turn_end', stopReason: 'final_answer', path: 'x'.repeat(MAX_TRACE_TEXT_CHARS * 2) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('event=turn_end');
    expect(lines[0]).toContain('stopReason=final_answer');
    // 投影 + 截断：一行日志不会变成几 KB 的原文倾倒。
    expect(lines[0]!.length).toBeLessThan(MAX_TRACE_TEXT_CHARS + 80);
    expect(lines[0]).not.toContain('x'.repeat(MAX_TRACE_TEXT_CHARS + 1));
  });

  it('traceSinkToAgentLogSink：既有 agent 日志走同源 sink，事件名进 reason、message 不外带', () => {
    const memory = createMemoryTraceSink();
    const bridge = traceSinkToAgentLogSink(memory);
    bridge.log({
      event: 'tool_call_done',
      level: 'warn',
      runId: 'run_bridge',
      requestId: 'req_bridge',
      code: 'AGENT_TIME_LIMIT',
      durationMs: 42,
      step: 3,
      message: 'E:\\repo\\a.wxml 与 sk-live-abcdef123456',
    } as never);

    expect(memory.events).toHaveLength(1);
    const mapped = memory.events[0] as Record<string, unknown>;
    // 只搬白名单标量：原始 message（可能含盘符/密钥）一概不带。
    expect(mapped.event).toBe('turn_model_call');
    expect(mapped.reason).toBe('tool_call_done');
    expect(mapped.level).toBe('warn');
    expect(mapped.runId).toBe('run_bridge');
    expect(mapped.code).toBe('AGENT_TIME_LIMIT');
    expect(mapped.durationMs).toBe(42);
    const serialized = JSON.stringify(memory.events);
    expect(serialized).not.toContain('E:\\repo');
    expect(serialized).not.toContain('sk-live-abcdef123456');
  });
});
