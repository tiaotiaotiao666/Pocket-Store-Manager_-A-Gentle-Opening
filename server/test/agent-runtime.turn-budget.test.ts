import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  AGENT_RUN_LIMIT_KEYS,
  AGENT_RUNTIME_ERROR_CODES,
  AgentConfigurationError,
  DEFAULT_AGENT_RUN_LIMITS,
  TURN_STOP_REASONS,
  TURN_STOP_REASONS_COVER_RUNTIME,
  agentRunLimitBounds,
  assertTurnStopReason,
  assertWithinAgentRunLimitBounds,
  isBudgetStopReason,
  isDegradedStopReason,
  isTurnStopReason,
  isWithinAgentRunLimitBounds,
  resolveAgentRunLimits,
  resolveTurnBudget,
} from '../src/agent/runtime';
import { FRONTEND_LIMITS } from '../src/agent/frontend-reconstruct/contract.generated';

/*
 * 从 agent-runtime.turn-runner.test.ts 迁出（H7）。
 *
 * 原文件同时承载「预算单源 / 词汇表 / 失败反馈 / trace / runTurn 执行骨架」五件事，
 * runTurn 按 captain 裁决删除后，剩下的四块按模块拆开：预算与词汇表在这里，
 * 失败反馈在 agent-runtime.turn-issue.test.ts，trace 在 agent-runtime.trace-sink.test.ts。
 * 断言逐字保留，不重写、不弱化。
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

describe('turn-budget：预算只有一处事实源', () => {
  it('默认预算与改动前逐项相同', () => {
    expect(DEFAULT_AGENT_RUN_LIMITS).toEqual({
      maxModelCalls: 6,
      maxToolCalls: 12,
      maxWallClockMs: 60_000,
      maxParallelToolCalls: 4,
      maxReplyCharacters: 4_000,
      maxToolResultBytes: 16 * 1024,
      modelMaxAttempts: 2,
      modelRetryBackoffMs: 300,
      toolTimeoutMs: 15_000,
    });
  });

  it('clamp 区间由单源探测得出，与现状一致', () => {
    const bounds = agentRunLimitBounds();
    expect(Object.keys(bounds).sort()).toEqual([...AGENT_RUN_LIMIT_KEYS].sort());
    expect(bounds.maxModelCalls).toEqual({ min: 1, max: 12 });
    expect(bounds.maxToolCalls).toEqual({ min: 1, max: 50 });
    expect(bounds.maxWallClockMs).toEqual({ min: 1_000, max: 300_000 });
    expect(bounds.maxParallelToolCalls).toEqual({ min: 1, max: 8 });
    expect(bounds.maxReplyCharacters).toEqual({ min: 100, max: 20_000 });
    expect(bounds.maxToolResultBytes).toEqual({ min: 512, max: 256 * 1024 });
    expect(bounds.modelMaxAttempts).toEqual({ min: 1, max: 3 });
    expect(bounds.modelRetryBackoffMs).toEqual({ min: 0, max: 5_000 });
    expect(bounds.toolTimeoutMs).toEqual({ min: 100, max: 120_000 });
  });

  it('clamp 边界：越界值被夹到区间端点，非法值回落默认', () => {
    expect(resolveTurnBudget({ maxModelCalls: 0 }).maxModelCalls).toBe(1);
    expect(resolveTurnBudget({ maxModelCalls: 999 }).maxModelCalls).toBe(12);
    expect(resolveTurnBudget({ maxToolCalls: -5 }).maxToolCalls).toBe(1);
    expect(resolveTurnBudget({ maxToolCalls: 51 }).maxToolCalls).toBe(50);
    expect(resolveTurnBudget({ maxWallClockMs: 1 }).maxWallClockMs).toBe(1_000);
    expect(resolveTurnBudget({ maxWallClockMs: 10_000_000 }).maxWallClockMs).toBe(300_000);
    expect(resolveTurnBudget({ maxModelCalls: 3.9 }).maxModelCalls).toBe(3);
    expect(resolveTurnBudget({ maxModelCalls: Number.NaN }).maxModelCalls).toBe(6);
    expect(resolveTurnBudget().maxModelCalls).toBe(DEFAULT_AGENT_RUN_LIMITS.maxModelCalls);
  });

  it('四条既有链路的预算经单源解析后与各自现状逐项相同', () => {
    // app-assistant：APP_ASSISTANT_LIMITS（6 / 12 / 60_000 / reply 500）
    const appAssistant = resolveTurnBudget({
      maxModelCalls: 6,
      maxToolCalls: 12,
      maxWallClockMs: 60_000,
      maxReplyCharacters: 500,
    });
    expect(appAssistant.maxReplyCharacters).toBe(500);
    expect(appAssistant.maxModelCalls).toBe(6);

    // store-setup：service 里就地写的 6 / 12 / 60_000，等于默认值
    expect(resolveTurnBudget()).toEqual(resolveAgentRunLimits({}));

    // workspace：contracts/workspace-agent.v1.json 的 limits
    const workspace = resolveTurnBudget({
      maxModelCalls: 8,
      maxToolCalls: 16,
      maxWallClockMs: 120_000,
      maxParallelToolCalls: 4,
      maxReplyCharacters: 4_000,
      maxToolResultBytes: 16_384,
      modelMaxAttempts: 2,
      modelRetryBackoffMs: 300,
      toolTimeoutMs: 15_000,
    });
    expect(workspace).toEqual({
      maxModelCalls: 8,
      maxToolCalls: 16,
      maxWallClockMs: 120_000,
      maxParallelToolCalls: 4,
      maxReplyCharacters: 4_000,
      maxToolResultBytes: 16_384,
      modelMaxAttempts: 2,
      modelRetryBackoffMs: 300,
      toolTimeoutMs: 15_000,
    });

    // frontend-reconstruct（DSL）：契约 FRONTEND_LIMITS + service 侧 6 个硬编码值
    const dsl = resolveTurnBudget({
      maxModelCalls: FRONTEND_LIMITS.maxModelCalls,
      maxToolCalls: FRONTEND_LIMITS.maxToolCalls,
      maxWallClockMs: FRONTEND_LIMITS.maxWallClockMs,
      maxParallelToolCalls: 2,
      maxReplyCharacters: 2_000,
      maxToolResultBytes: 24 * 1024,
      modelMaxAttempts: 2,
      modelRetryBackoffMs: 300,
      toolTimeoutMs: 10_000,
    });
    expect(dsl).toEqual({
      maxModelCalls: 8,
      maxToolCalls: 16,
      maxWallClockMs: 120_000,
      maxParallelToolCalls: 2,
      maxReplyCharacters: 2_000,
      maxToolResultBytes: 24_576,
      modelMaxAttempts: 2,
      modelRetryBackoffMs: 300,
      toolTimeoutMs: 10_000,
    });
  });

  it('全仓守卫：runtime 目录内预算字面量只有 agent-loop.ts 一处', () => {
    const files = listTsFiles(RUNTIME_DIR);
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      const relative = file.slice(RUNTIME_DIR.length + 1);
      if (relative === 'agent-loop.ts') continue;
      // 默认值/夹取区间的第二份定义：出现在其它文件即视为重复事实源
      // （`clampInteger(` 不在此列：tool-executor 有自己无关预算的夹取逻辑）
      for (const pattern of [/maxModelCalls:\s*\d/g, /maxToolCalls:\s*\d/g, /300_000/g]) {
        if (pattern.test(source)) offenders.push(`${relative} → ${pattern}`);
      }
    }
    expect(offenders).toEqual([]);

    // turn-budget.ts 只做引用/探测，不允许自己写预算数字
    const budgetSource = readFileSync(join(RUNTIME_DIR, 'turn-budget.ts'), 'utf8');
    expect(budgetSource).not.toMatch(/maxModelCalls:\s*\d/);
    expect(budgetSource).not.toMatch(/maxWallClockMs:\s*\d/);
    expect(budgetSource).toContain("from './agent-loop'");
  });

  it('越界断言按区间报错，不静默夹取', () => {
    expect(() => assertWithinAgentRunLimitBounds({ maxModelCalls: 12 })).not.toThrow();
    expect(() => assertWithinAgentRunLimitBounds({ maxModelCalls: 13 })).toThrow(AgentConfigurationError);
    expect(() => assertWithinAgentRunLimitBounds({ maxWallClockMs: 0 })).toThrow(AgentConfigurationError);
  });

  it('区间判定与报错文案：点名是哪个键、合法区间是多少', () => {
    // 判定函数与报错函数同源同区间（不许一个用 bounds、另一个用手写 if）。
    expect(isWithinAgentRunLimitBounds('maxModelCalls', 12)).toBe(true);
    expect(isWithinAgentRunLimitBounds('maxModelCalls', 13)).toBe(false);
    expect(isWithinAgentRunLimitBounds('maxWallClockMs', 999)).toBe(false);

    let message = '';
    try {
      assertWithinAgentRunLimitBounds({ maxModelCalls: 13 });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('maxModelCalls');
    expect(message).toContain('13');
    expect(message).toContain('12');
  });
});

describe('turn-stop-reasons：词汇表与既有链路一致', () => {
  it('runtime 的 8 个 stopReason 全部在词汇表里且顺序不变', () => {
    expect([...TURN_STOP_REASONS]).toEqual([
      'final_answer',
      'empty_reply',
      'model_error',
      'max_model_calls',
      'max_tool_calls',
      'loop_detected',
      'time_limit',
      'aborted',
    ]);
    for (const reason of TURN_STOP_REASONS) expect(isTurnStopReason(reason)).toBe(true);
  });

  it('自造值一律被拒；预算类可区分', () => {
    expect(isTurnStopReason('budget_exceeded')).toBe(false);
    expect(() => assertTurnStopReason('budget_exceeded')).toThrow(AgentConfigurationError);
    expect(isBudgetStopReason('max_model_calls')).toBe(true);
    expect(isBudgetStopReason('time_limit')).toBe(true);
    expect(isBudgetStopReason('final_answer')).toBe(false);
  });

  it('覆盖标记与「降级类」判定：预算类之外还要能区分半成功', () => {
    // 覆盖标记是编译期与运行期之间唯一的自证：词汇表真的等于 runtime 那 8 个值。
    expect(TURN_STOP_REASONS_COVER_RUNTIME).toBe(true);
    // 只有 final_answer 是「干净成功」，其余（空回复/模型错误/各类预算）都算降级。
    expect(isDegradedStopReason('model_error')).toBe(true);
    expect(isDegradedStopReason('empty_reply')).toBe(true);
    expect(isDegradedStopReason('final_answer')).toBe(false);
  });
});

describe('预算与失败码的运行时守卫（迁自已删除的 runTurn 用例，H7）', () => {
  // 2026-12-07（H7 后续清理）：原用例还断言了 `wallClockDeadline` / `remainingWallClockMs`，
  // 这两个助手只服务已删除的 turn-runner，与 runTurn 同类零调用者孤儿，已一并删除；墙钟语义改由
  // agent-loop 自己的 `maxWallClockMs` 负责。下面的夹取与可区分性断言与被删符号无关，保留。
  it('墙钟与模型调用预算：越界值被夹到端点，预算类错误码可区分', () => {
    // 越界预算被夹到端点后才会生效（不是静默接受调用方传来的 99 / 1）。
    expect(resolveTurnBudget({ maxModelCalls: 99, maxWallClockMs: 1 })).toMatchObject({
      maxModelCalls: 12,
      maxWallClockMs: 1_000,
    });

    // ④ 预算耗尽在错误码层可区分：模型调用用尽 / 墙钟超时 / 取消 / 上游结构错误各自独立，
    //    且都不是「限流」语义（历史上 429 被误读成限流，实际是模型打转）。
    const codes = AGENT_RUNTIME_ERROR_CODES;
    expect(codes.modelCallLimit).toBeTruthy();
    expect(codes.timeLimit).toBeTruthy();
    expect(codes.aborted).toBeTruthy();
    expect(codes.modelResponseInvalid).toBeTruthy();
    expect(new Set(Object.values(codes)).size).toBe(Object.values(codes).length);
    expect(codes.modelCallLimit).not.toBe(codes.timeLimit);
    expect(isBudgetStopReason('max_model_calls')).toBe(true);
    expect(isBudgetStopReason('time_limit')).toBe(true);
  });
});

describe('runtime 公共面：零调用者抽象不得复活（H7）', () => {
  it('turn-runner 死抽象已删除：文件不存在、src 内零引用、barrel 不再导出', () => {
    // ① 文件本身删掉：不留一份没人调用、却会随 agent-loop 静默漂移的第二语义。
    expect(existsSync(join(RUNTIME_DIR, 'turn-runner.ts'))).toBe(false);

    // ② src 里不允许再出现这三个符号，也不允许再有指向 './turn-runner' 的 import。
    const srcRoot = join(process.cwd(), 'src');
    const offenders: string[] = [];
    for (const file of listTsFiles(srcRoot)) {
      const source = readFileSync(file, 'utf8');
      const relative = file.slice(srcRoot.length + 1).split('\\').join('/');
      for (const symbol of ['runTurn', 'turnFailureCode', 'isBudgetTurnResult']) {
        if (new RegExp('\\b' + symbol + '\\b').test(source)) offenders.push(relative + ' → ' + symbol);
      }
      if (source.includes("'./turn-runner'")) offenders.push(relative + " → import './turn-runner'");
    }
    expect(offenders).toEqual([]);

    // ③ barrel 只留仍在用的四个模块（预算 / 词汇表 / 失败反馈 / trace）。
    //    注释里提一句「这个文件已删」是允许的（免得下一个人加回来），但不许再 re-export 它。
    const barrel = readFileSync(join(RUNTIME_DIR, 'index.ts'), 'utf8');
    expect(barrel).not.toMatch(/from '\.\/turn-runner'/);
    expect(barrel).not.toMatch(/\brunTurn\b|turnFailureCode|isBudgetTurnResult/);
    for (const module of ['./turn-budget', './turn-stop-reasons', './turn-issue', './trace-sink']) {
      expect(barrel).toContain("from '" + module + "'");
    }
  });

  it('删除 runTurn 的前提仍然成立：它专属用例的等价覆盖还在 agent-runtime.loop.test.ts 里', () => {
    // 删掉一份执行骨架的唯一正当理由，是它的行为已由 runAgent 覆盖。
    // 这条守卫就是那份「账」：loop 测试若丢掉这些用例，删除的前提就崩了，立刻变红。
    const loopTests = readFileSync(join(process.cwd(), 'test/agent-runtime.loop.test.ts'), 'utf8');
    for (const title of [
      '可重试的模型错误按策略重试',
      '启动前已取消时直接抛出 AgentAbortedError',
      '最终回复按字符上限截断',
      '模型调用次数用尽时标记 max_model_calls',
      '相同工具 + 相同参数第 3 次出现时终止',
    ]) {
      expect(loopTests).toContain(title);
    }
  });
});
