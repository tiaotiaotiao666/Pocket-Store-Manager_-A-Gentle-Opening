import { ConfigService } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { AgentAuthGuard } from '../src/agent/agent-auth.guard';
import { AgentExceptionFilter } from '../src/agent/agent-exception.filter';
import { AGENT_CHAT_MODEL } from '../src/agent/agent.types';
import {
  FRONTEND_CODE_EDIT_CONTRACT_VERSION,
  FRONTEND_CODE_EDIT_ISSUE_CODES,
  FRONTEND_CODE_EDIT_LIMITS,
  FRONTEND_CODE_EDIT_REQUEST_LIMITS,
} from '../src/agent/frontend-reconstruct/code-edit-contract.generated';
import {
  CODE_TURN_ERROR_CODES,
  CODE_TURN_RUN_BUDGET,
  CODE_TURN_TOOL_MAX_RESULT_BYTES,
  CodeTurnError,
  normalizeCodeEditProposal,
  parseCodeTurnRequest,
  resolveCodeTurnRunBudget,
} from '../src/agent/frontend-reconstruct/code-edit-schema';
import { CodeTurnController } from '../src/agent/frontend-reconstruct/code-turn.controller';
import {
  CODE_TURN_DEFAULT_TIMEOUT_MS,
  CODE_TURN_FACTS_RESOLVER,
  CodeTurnService,
  mapRunStopReason,
} from '../src/agent/frontend-reconstruct/code-turn.service';
import {
  CODE_TURN_RAW_PAYLOAD_NAMES,
  CODE_TURN_TOOL_ALLOWLIST,
  CODE_TURN_TOOL_ERROR_CODES,
  CODE_TURN_TOOL_NAMES,
  buildRawToolPayload,
  clipCodeTurnToolPayload,
  createCodeTurnToolRegistry,
  describeCodeTurnTools,
  type CodeTurnToolName,
} from '../src/agent/frontend-reconstruct/code-turn.tools';
import {
  CODE_TURN_SYSTEM_PROMPT,
  buildCodeTurnUserText,
  resolveCodeTurnFacts,
} from '../src/agent/frontend-reconstruct/code-turn-prompt';
import { loadFrontendFacts } from '../src/agent/frontend-reconstruct/capabilities';
import { loadFrontendPageFacts } from '../src/agent/frontend-reconstruct/page-facts';
import {
  CODE_TURN_CAPTURE_ENV,
  CODE_TURN_CAPTURE_MAX_TEXT_CHARS,
  captureFileName,
  issueLinesOf,
  openCodeTurnCapture,
  replaceImageDataUrls,
  resolveCodeTurnCaptureTarget,
  userMessageText,
} from '../src/agent/frontend-reconstruct/code-turn-capture';
import type { CodeTurnCaptureFs } from '../src/agent/frontend-reconstruct/code-turn-capture';
import { FRONTEND_CAPABILITIES_SNAPSHOT } from '../src/agent/frontend-reconstruct/capabilities.snapshot';
import {
  AgentModelError,
  AgentAbortedError,
  AgentConfigurationError,
  agentRunLimitBounds,
  assertWithinAgentRunLimitBounds,
} from '../src/agent/runtime';
import type { AgentToolContext, ChatCompletionRequest, ChatCompletionResult, ChatModel } from '../src/agent/runtime';
import { SessionAuthGuard } from '../src/common/auth/session-auth.guard';
import { PrismaService } from '../src/database/prisma.service';

/**
 * POST /api/v1/agent/frontend-reconstruct/code-turn 的定向测试（T1）。
 * 模型全部是脚本化 stub：不访问真实 DeepSeek、不发图片 base64 到日志、不写任何文件。
 * 覆盖四类（正常 / 截断 / 非法 / 不可用超时）以及请求校验、结构自查、模块注册行。
 */

const FIXTURE_DIR = fileURLToPath(new URL('../../test/fixtures/frontend-reconstruct/', import.meta.url));
const PNG_BASE64 = readFileSync(join(FIXTURE_DIR, 'reference-tiny.png')).toString('base64');
const SERVER_SRC_DIR = fileURLToPath(new URL('../src/agent/frontend-reconstruct/', import.meta.url));
const MODULE_PATH = fileURLToPath(new URL('../src/agent/agent.module.ts', import.meta.url));

const REQUEST_ID = 'fr-code-turn-0001';
const EXCERPT_MARKER = '<!--CANDIDATE-EXCERPT-MARKER-->';

const apps: INestApplication[] = [];

interface CapturedCall {
  request: ChatCompletionRequest;
}

function completion(
  content: string | null,
  overrides: { finishReason?: string; truncated?: boolean } = {},
): ChatCompletionResult {
  return {
    message: { role: 'assistant', content },
    finishReason: overrides.finishReason ?? 'stop',
    model: 'stub-code-edit',
    latencyMs: 1,
    ...(overrides.truncated === undefined ? {} : { truncated: overrides.truncated }),
  };
}

/** 脚本化模型：按顺序返回给定结果；给 Error 就抛出（用于不可用/超时）。 */
function stubModel(items: Array<ChatCompletionResult | Error>, seen: CapturedCall[] = []): ChatModel {
  const queue = [...items];
  return {
    name: 'stub-code-edit',
    complete: async (chatRequest) => {
      seen.push({ request: chatRequest });
      const next = queue.shift();
      if (next === undefined) throw new Error('stub 脚本已用尽。');
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

async function createApp(
  model: ChatModel,
  extraProviders: Array<{ provide: unknown; useValue: unknown }> = [],
): Promise<INestApplication> {
  const config = {
    NODE_ENV: 'development',
    AGENT_REQUIRE_AUTH: 'false',
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [CodeTurnController],
    providers: [
      CodeTurnService,
      SessionAuthGuard,
      AgentAuthGuard,
      AgentExceptionFilter,
      { provide: ConfigService, useValue: new ConfigService(config) },
      { provide: PrismaService, useValue: { session: { findUnique: async () => null } } },
      { provide: AGENT_CHAT_MODEL, useValue: model },
      ...extraProviders,
    ],
  }).compile();

  // 与 main.ts 一致：/api/v1/agent 前缀放宽到 2 MiB。
  const app = moduleRef.createNestApplication({ bodyParser: false });
  app.setGlobalPrefix('api/v1');
  app.use('/api/v1/agent', json({ limit: 2 * 1024 * 1024 }));
  app.use(json({ limit: '100kb' }));
  await app.init();
  apps.push(app);
  return app;
}

afterAll(async () => {
  for (const app of apps) await app.close();
});

function post(app: INestApplication, body: unknown) {
  return request(app.getHttpServer())
    .post('/api/v1/agent/frontend-reconstruct/code-turn')
    .set('X-Request-Id', 'req_code_turn_0123456789ab')
    .send(body as object);
}

/** 合法入参：参考图 + 目标页 + 候选文件摘要（含一段有界摘录，用于证明它不会被回传）。 */
function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contractVersion: FRONTEND_CODE_EDIT_CONTRACT_VERSION,
    requestId: REQUEST_ID,
    turn: 1,
    targetPages: ['home'],
    images: [{ kind: 'reference', mediaType: 'image/png', dataBase64: PNG_BASE64 }],
    candidateFiles: [
      {
        path: 'pages/home/index.wxml',
        bytes: 1_234,
        digest: 'sha256:abcdef0123',
        summary: 'hero 单列，左下两行文案',
        excerpt: EXCERPT_MARKER + '<view class="hero"></view>',
      },
      { path: 'pages/home/index.wxss', summary: 'hero 背景纯色' },
    ],
    issues: [{ code: 'CODE_EDIT_FORBIDDEN_CONTENT', path: 'pages/home/index.wxss', message: 'hero 背景用了外链图' }],
    instructions: 'hero 改竖向渐变，左下两行文案',
    ...overrides,
  };
}

/** 合法提案（写 + patch + delete，路径都在候选内）。 */
function legalProposal(): Record<string, unknown> {
  return {
    operations: [
      { op: 'write', path: 'pages/home/index.wxml', content: '<view class="hero">兰湘子</view>' },
      {
        op: 'patch',
        path: 'pages/home/index.wxss',
        unifiedDiff: '@@ -1,3 +1,4 @@\n .hero {\n-  background: #fff;\n+  background: linear-gradient(180deg,#d21 0%,#810 100%);\n }',
      },
      { op: 'delete', path: 'pages/home/unused.json' },
    ],
    summary: 'hero 改竖向渐变 + 左下两行文案',
    expectedChecks: ['home.heroGradient', 'home.goMenu'],
  };
}

function jsonText(value: unknown): string {
  return JSON.stringify(value);
}

/** 响应里不得出现绝对路径 / 盘符 / 反斜杠路径。 */
function expectNoAbsolutePath(body: unknown): void {
  const text = jsonText(body);
  expect(/\b[A-Za-z]:[\\/]/.test(text)).toBe(false);
  // 绝对 POSIX 路径在 JSON 里以 "/ 开头（候选基准目录不会出现在响应中）。
  expect(/["']\/(?:Users|home|var|tmp|etc|root|opt)\//.test(text)).toBe(false);
  expect(text.includes('\\\\')).toBe(false);
}

/** 服务端绝不返回写入语义。 */
function expectNoApplied(body: unknown): void {
  const text = jsonText(body);
  expect(text.includes('"applied"')).toBe(false);
  expect(text.includes('"written"')).toBe(false);
  expect(text.includes('"committed"')).toBe(false);
}

describe('code-turn 正常路径：stub 模型返回合法 code-edit.v1 提案', () => {
  it('C1 返回 200，body.proposal 通过契约校验（版本/ops/单文件/单轮总量），且无 applied、无绝对路径', async () => {
    const seen: CapturedCall[] = [];
    const app = await createApp(stubModel([completion(jsonText(legalProposal()))], seen));

    const response = await post(app, validRequest());

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBe('req_code_turn_0123456789ab');
    expect(Object.keys(response.body).sort()).toEqual([
      'contractVersion',
      'meta',
      'outcome',
      'proposal',
      'requestId',
      'trace',
      'turn',
    ]);
    expect(response.body.contractVersion).toBe(FRONTEND_CODE_EDIT_CONTRACT_VERSION);
    expect(response.body.outcome).toBe('proposal');
    expect(response.body.requestId).toBe(REQUEST_ID);
    expect(response.body.turn).toBe(1);
    expect(response.body.trace).toMatchObject({ modelCalls: 1, truncated: false, degraded: false });
    expect(response.body.meta).toMatchObject({ provider: 'deepseek', mock: false });

    // ① 用同一份契约常量独立复核（不依赖服务端内部状态）。
    const proposal = response.body.proposal as {
      contractVersion: string;
      operations: Array<{ op: string; path: string; content?: string; unifiedDiff?: string }>;
    };
    expect(proposal.contractVersion).toBe(FRONTEND_CODE_EDIT_CONTRACT_VERSION);
    expect(proposal.operations.length).toBeLessThanOrEqual(FRONTEND_CODE_EDIT_LIMITS.maxOperationsPerTurn);
    let totalBytes = 0;
    for (const operation of proposal.operations) {
      const payload = operation.content ?? operation.unifiedDiff ?? '';
      expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(
        FRONTEND_CODE_EDIT_LIMITS.maxContentBytesPerFile,
      );
      totalBytes += Buffer.byteLength(payload, 'utf8');
    }
    expect(totalBytes).toBeLessThanOrEqual(FRONTEND_CODE_EDIT_LIMITS.maxTotalContentBytesPerTurn);
    // ② 服务端自己的规范化实现也必须接受这份提案。
    expect(() => normalizeCodeEditProposal(proposal, { requestId: REQUEST_ID, baseTurn: 1 })).not.toThrow();
    // ③ 只回来补丁，没有写入结果/绝对路径/整段候选源码。
    expectNoApplied(response.body);
    expectNoAbsolutePath(response.body);
    expect(jsonText(response.body).includes(EXCERPT_MARKER)).toBe(false);
    expect(response.body).not.toHaveProperty('applied');
    expect(response.body).not.toHaveProperty('files');
    expect(response.body).not.toHaveProperty('written');

    // ④ 模型收到的请求：json_object + 单张内联图片 + 有界摘要（不含整份源码）。
    expect(seen).toHaveLength(1);
    const chatRequest = seen[0]!.request;
    expect(chatRequest.responseFormat).toBe('json_object');
    expect(chatRequest.messages[0]).toMatchObject({ role: 'system', content: CODE_TURN_SYSTEM_PROMPT });
    const userMessage = chatRequest.messages[1] as { role: string; content: Array<Record<string, unknown>> };
    expect(userMessage.role).toBe('user');
    const parts = userMessage.content;
    const textPart = parts.find((part) => part.type === 'text') as { text: string };
    const imagePart = parts.find((part) => part.type === 'image_url') as {
      imageUrl: { url: string };
    };
    expect(textPart.text).toContain('pages/home/index.wxml');
    expect(textPart.text).toContain('CODE_EDIT_FORBIDDEN_CONTENT');
    expect(textPart.text.includes(PNG_BASE64.slice(0, 40))).toBe(false);
    expect(imagePart.imageUrl.url.startsWith('data:image/png;base64,')).toBe(true);
  });

  it('C2 无参考图（只按 issues 修）也能产出提案，user 消息只有文本片段', async () => {
    const seen: CapturedCall[] = [];
    const app = await createApp(stubModel([completion(jsonText(legalProposal()))], seen));
    const response = await post(app, validRequest({ images: undefined, turn: 2 }));

    expect(response.status).toBe(200);
    expect(response.body.turn).toBe(2);
    const userMessage = seen[0]!.request.messages[1] as { content: Array<Record<string, unknown>> };
    expect(userMessage.content).toHaveLength(1);
    expect(userMessage.content[0]!.type).toBe('text');
  });

  it('C3 模型偶发可重试故障后成功：重试一次，trace 如实记录 attempts', async () => {
    const seen: CapturedCall[] = [];
    const app = await createApp(
      stubModel(
        [
          new AgentModelError('DEEPSEEK_UNAVAILABLE', '上游暂时不可用', { retryable: true }),
          completion(jsonText(legalProposal())),
        ],
        seen,
      ),
    );
    const response = await post(app, validRequest());
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(response.body.trace.attempts).toBe(2);
  });
});

describe('code-turn 非法提案：422 + 契约稳定码，且不回传任何写入结果', () => {
  it('C4 非法 JSON → 422 CODE_EDIT_SCHEMA_INVALID', async () => {
    const app = await createApp(stubModel([completion('{"operations": [')]));
    const response = await post(app, validRequest());
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('CODE_EDIT_SCHEMA_INVALID');
    expect(response.body).not.toHaveProperty('proposal');
    expectNoApplied(response.body);
    expectNoAbsolutePath(response.body);
  });

  it('C5 未知键/未知 op/越界操作数/超单文件/超单轮总量/diff 畸形 全部 422 且码来自契约', async () => {
    const tooManyOperations = {
      operations: Array.from({ length: FRONTEND_CODE_EDIT_LIMITS.maxOperationsPerTurn + 1 }, (_, index) => ({
        op: 'write',
        path: `pages/home/part-${index}.wxss`,
        content: '.a{color:#333}',
      })),
    };
    const oversizedFile = {
      operations: [
        {
          op: 'write',
          path: 'pages/home/index.wxml',
          content: 'x'.repeat(FRONTEND_CODE_EDIT_LIMITS.maxContentBytesPerFile + 1),
        },
      ],
    };
    const chunkBytes = Math.ceil(FRONTEND_CODE_EDIT_LIMITS.maxTotalContentBytesPerTurn / 4) + 1;
    const totalOverflow = {
      operations: Array.from({ length: 4 }, (_, index) => ({
        op: 'write',
        path: `pages/home/chunk-${index}.wxss`,
        content: 'y'.repeat(chunkBytes),
      })),
    };
    const cases: Array<{ proposal: unknown; code: string }> = [
      {
        proposal: { operations: [{ op: 'rename', path: 'pages/home/index.wxml', content: 'x' }] },
        code: 'CODE_EDIT_OPERATION_UNKNOWN',
      },
      {
        proposal: { operations: [{ op: 'delete', path: 'pages/home/index.wxml', content: 'x' }] },
        code: 'CODE_EDIT_OPERATION_FIELDS_INVALID',
      },
      {
        proposal: { operations: [{ op: 'write', path: '/tmp/evil.wxml', content: 'x' }] },
        code: 'CODE_EDIT_PATH_ABSOLUTE',
      },
      {
        proposal: { operations: [{ op: 'write', path: 'pages/../app.json', content: '{}' }] },
        code: 'CODE_EDIT_PATH_TRAVERSAL',
      },
      {
        proposal: { operations: [{ op: 'write', path: 'app.json', content: '{}' }] },
        code: 'CODE_EDIT_PATH_FORBIDDEN',
      },
      {
        proposal: { operations: [{ op: 'write', path: 'templates/base/1.0.0/src/app.wxml', content: 'x' }] },
        code: 'CODE_EDIT_PATH_FORBIDDEN',
      },
      {
        proposal: { operations: [{ op: 'write', path: 'docs/notes.md', content: 'x' }] },
        code: 'CODE_EDIT_PATH_OUT_OF_SCOPE',
      },
      {
        proposal: { operations: [{ op: 'write', path: 'pages/home/index.exe', content: 'x' }] },
        code: 'CODE_EDIT_EXTENSION_UNSUPPORTED',
      },
      {
        proposal: { operations: [{ op: 'write', path: 'pages/home/index.js', content: 'eval("1")' }] },
        code: 'CODE_EDIT_FORBIDDEN_CONTENT',
      },
      {
        proposal: { operations: [{ op: 'write', path: 'pages/home/index.js', content: "require('lodash')" }] },
        code: 'CODE_EDIT_FORBIDDEN_CONTENT',
      },
      {
        proposal: { operations: [{ op: 'patch', path: 'pages/home/index.wxss', unifiedDiff: 'hero { color: red; }' }] },
        code: 'CODE_EDIT_DIFF_MALFORMED',
      },
      { proposal: tooManyOperations, code: 'CODE_EDIT_TOO_MANY_OPERATIONS' },
      { proposal: oversizedFile, code: 'CODE_EDIT_CONTENT_TOO_LARGE' },
      { proposal: totalOverflow, code: 'CODE_EDIT_TURN_BUDGET_EXCEEDED' },
      { proposal: { operations: [], summary: '信息不足' }, code: 'CODE_EDIT_SCHEMA_INVALID' },
      { proposal: { ...legalProposal(), extra: 1 }, code: 'CODE_EDIT_SCHEMA_INVALID' },
    ];

    for (const item of cases) {
      const app = await createApp(stubModel([completion(jsonText(item.proposal))]));
      const response = await post(app, validRequest());
      expect(response.status, item.code).toBe(422);
      expect(response.body.code, item.code).toBe(item.code);
      // 稳定码必须来自契约 enums.issueCodes，服务端不自造提案码。
      expect(FRONTEND_CODE_EDIT_ISSUE_CODES as readonly string[]).toContain(response.body.code);
      expect(response.body).not.toHaveProperty('proposal');
      expect(response.body).not.toHaveProperty('applied');
      expectNoApplied(response.body);
    }
  });
});

describe('code-turn 截断与模型不可用：502，且整步作废（不做部分应用）', () => {
  it('C6 finish_reason=length → 502 CODE_TURN_MODEL_TRUNCATED，即使残片看起来是完整 JSON', async () => {
    const app = await createApp(
      stubModel([completion(jsonText(legalProposal()), { finishReason: 'length' })]),
    );
    const response = await post(app, validRequest());
    expect(response.status).toBe(502);
    expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.modelTruncated);
    // 残片绝不解析：没有任何 proposal / operations 回到桌面。
    expect(response.body).not.toHaveProperty('proposal');
    expect(response.body).not.toHaveProperty('operations');
    expectNoApplied(response.body);
  });

  it('C7 适配器字符裁剪（truncated=true）同样 502 CODE_TURN_MODEL_TRUNCATED', async () => {
    const app = await createApp(
      stubModel([completion(jsonText(legalProposal()), { truncated: true })]),
    );
    const response = await post(app, validRequest());
    expect(response.status).toBe(502);
    expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.modelTruncated);
    expect(response.body).not.toHaveProperty('proposal');
  });

  it('C8 DEEPSEEK_TIMEOUT（含重试）→ 502 CODE_TURN_TIME_LIMIT', async () => {
    const seen: CapturedCall[] = [];
    const app = await createApp(
      stubModel(
        [
          new AgentModelError('DEEPSEEK_TIMEOUT', '超时', { retryable: true }),
          new AgentModelError('DEEPSEEK_TIMEOUT', '超时', { retryable: true }),
        ],
        seen,
      ),
    );
    const response = await post(app, validRequest());
    expect(response.status).toBe(502);
    expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.timeLimit);
    expect(seen).toHaveLength(2);
    expect(response.body).not.toHaveProperty('proposal');
  });

  it('C9 模型不可用（可重试，两次都失败）→ 502 CODE_TURN_MODEL_UNAVAILABLE', async () => {
    const seen: CapturedCall[] = [];
    const app = await createApp(
      stubModel(
        [
          new AgentModelError('DEEPSEEK_UNAVAILABLE', '上游不可用', { retryable: true }),
          new AgentModelError('DEEPSEEK_UNAVAILABLE', '上游不可用', { retryable: true }),
        ],
        seen,
      ),
    );
    const response = await post(app, validRequest());
    expect(response.status).toBe(502);
    expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.modelUnavailable);
    expect(seen).toHaveLength(2);
  });

  it('C10 鉴权失败（不可重试）→ 502 CODE_TURN_MODEL_UNAVAILABLE，且只调用一次', async () => {
    const seen: CapturedCall[] = [];
    const app = await createApp(
      stubModel([new AgentModelError('DEEPSEEK_AUTH_FAILED', '鉴权失败', { retryable: false })], seen),
    );
    const response = await post(app, validRequest());
    expect(response.status).toBe(502);
    expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.modelUnavailable);
    expect(seen).toHaveLength(1);
  });

  it('C11 模型返回空内容 → 502 CODE_TURN_MODEL_UNAVAILABLE（不猜、不补）', async () => {
    // H3：循环交给 runtime，空回复会先被「空回复提示」补一次（这是 runtime 既有语义）；
    // 再空一次即判定 empty_reply → 仍然是既有 502 码，绝不拿残片猜提案。
    const seen: CapturedCall[] = [];
    const app = await createApp(stubModel([completion('   '), completion(null)], seen));
    const response = await post(app, validRequest());
    expect(response.status).toBe(502);
    expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.modelUnavailable);
    expect(response.body).not.toHaveProperty('proposal');
    expect(seen).toHaveLength(2);
  });

  it('C12 取消信号贯穿：stub 抛 AgentAbortedError → 499 CODE_TURN_ABORTED', async () => {
    const app = await createApp(stubModel([new AgentAbortedError()]));
    const response = await post(app, validRequest());
    expect(response.status).toBe(499);
    expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.aborted);
  });
});

describe('code-turn 请求校验：不合法入参在调用模型之前就被拒', () => {
  it('C13 未知键 / 版本不符 / 非法 requestId / 非法 turn 全部在调用模型前被拒', async () => {
    const cases: Array<{ body: Record<string, unknown>; status: number; code: string }> = [
      { body: validRequest({ extra: true }), status: 400, code: CODE_TURN_ERROR_CODES.requestInvalid },
      {
        body: validRequest({ contractVersion: 'frontend-reconstruct.v1' }),
        status: 400,
        code: CODE_TURN_ERROR_CODES.contractMismatch,
      },
      {
        body: validRequest({ requestId: 'not-a-request-id' }),
        status: 400,
        code: CODE_TURN_ERROR_CODES.requestInvalid,
      },
      { body: validRequest({ turn: 0 }), status: 400, code: CODE_TURN_ERROR_CODES.requestInvalid },
      {
        body: validRequest({ turn: FRONTEND_CODE_EDIT_LIMITS.roundsLimit + 1 }),
        status: 400,
        code: CODE_TURN_ERROR_CODES.requestInvalid,
      },
      {
        body: validRequest({ targetPages: ['Home'] }),
        status: 422,
        code: CODE_TURN_ERROR_CODES.targetPagesUnsupported,
      },
      // 候选文件不接受「换名字再送源码」的键：data / text / source 出现即整包拒绝。
      {
        body: validRequest({ candidateFiles: [{ path: 'pages/home/index.wxml', data: 'x'.repeat(64) }] }),
        status: 400,
        code: CODE_TURN_ERROR_CODES.requestInvalid,
      },
      // content 是契约内字段（2026-12-14 起允许给目标页下发正文），但必须在上限内。
      {
        body: validRequest({
          candidateFiles: [{
            path: 'pages/home/index.wxml',
            content: 'x'.repeat(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxFileContentChars + 1),
          }],
        }),
        status: 400,
        code: CODE_TURN_ERROR_CODES.requestInvalid,
      },
      // 有界摘录也必须在上限内。
      {
        body: validRequest({ candidateFiles: [{ path: 'pages/home/index.wxml', excerpt: 'x'.repeat(601) }] }),
        status: 400,
        code: CODE_TURN_ERROR_CODES.requestInvalid,
      },
      {
        body: validRequest({ instructions: 'x'.repeat(601) }),
        status: 400,
        code: CODE_TURN_ERROR_CODES.requestInvalid,
      },
    ];

    for (const item of cases) {
      const seen: CapturedCall[] = [];
      const app = await createApp(stubModel([completion(jsonText(legalProposal()))], seen));
      const response = await post(app, item.body);
      expect(response.status, item.code).toBe(item.status);
      expect(response.body.code, item.code).toBe(item.code);
      expect(seen, item.code).toHaveLength(0);
    }
  });

  it('C14 参考图必须是恰好一张 reference（两图 / 非 reference / 非法 base64 都被拒）', async () => {
    const twoImages = validRequest({
      images: [
        { kind: 'reference', mediaType: 'image/png', dataBase64: PNG_BASE64 },
        { kind: 'reference', mediaType: 'image/png', dataBase64: PNG_BASE64 },
      ],
    });
    const nonReference = validRequest({
      images: [{ kind: 'menu', mediaType: 'image/png', dataBase64: PNG_BASE64 }],
    });
    const badBase64 = validRequest({
      images: [{ kind: 'reference', mediaType: 'image/png', dataBase64: 'not-base64!!' }],
    });
    const typeMismatch = validRequest({
      images: [{ kind: 'reference', mediaType: 'image/jpeg', dataBase64: PNG_BASE64 }],
    });

    const expectations: Array<[Record<string, unknown>, number, string]> = [
      [twoImages, 400, CODE_TURN_ERROR_CODES.imageRequired],
      [nonReference, 400, CODE_TURN_ERROR_CODES.requestInvalid],
      [badBase64, 422, CODE_TURN_ERROR_CODES.imageInvalid],
      [typeMismatch, 422, CODE_TURN_ERROR_CODES.imageInvalid],
    ];
    for (const [body, status, code] of expectations) {
      const seen: CapturedCall[] = [];
      const app = await createApp(stubModel([completion(jsonText(legalProposal()))], seen));
      const response = await post(app, body);
      expect(response.status, code).toBe(status);
      expect(response.body.code, code).toBe(code);
      expect(seen, code).toHaveLength(0);
    }
  });

  it('C15 请求解析入口可被直接复用（不依赖 HTTP）', () => {
    const parsed = parseCodeTurnRequest(validRequest());
    expect(parsed.requestId).toBe(REQUEST_ID);
    expect(parsed.turn).toBe(1);
    expect(parsed.targetPages).toEqual(['home']);
    expect(parsed.candidateFiles).toHaveLength(2);
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.images).toHaveLength(1);
  });

  it('C15b 目标页正文 content 被接收（原样保留换行），并进入 user 文本的「当前源码」一节', () => {
    const source = '<view class="hero">\n  <text>{{store.name}}</text>\n</view>\n';
    const parsed = parseCodeTurnRequest(validRequest({
      candidateFiles: [{ path: 'pages/home/index.wxml', bytes: source.length, content: source }],
    }));
    // 不做 trim：模型要照着原文改，缩进被吃掉就会改出格式不一致的补丁。
    expect(parsed.candidateFiles[0].content).toBe(source);

    const text = buildCodeTurnUserText(parsed, resolveCodeTurnFacts());
    expect(text).toContain('目标页面当前源码');
    expect(text).toContain('{{store.name}}');
    // 超过单文件上限时整包拒收（不静默截断成半截源码）。
    expect(() => parseCodeTurnRequest(validRequest({
      candidateFiles: [{
        path: 'pages/home/index.wxml',
        content: 'x'.repeat(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxFileContentChars + 1),
      }],
    }))).toThrow();
  });
});

describe('code-turn 边界自证：零磁盘写入、无绝对路径、提示词红线、模块注册行只增不改', () => {
  it('C16 服务端代码路径没有任何 fs 写操作（也没有 child_process/命令执行）', () => {
    const files = [
      'code-turn.controller.ts',
      'code-turn.service.ts',
      'code-edit-schema.ts',
      'code-turn-prompt.ts',
      // H3：7 个只读工具只读打包快照（零 IO、零网络），必须一起被这条静态扫描管住。
      'code-turn.tools.ts',
    ];
    const fsTokens = [
      "from 'node:fs'",
      'from "node:fs"',
      "require('fs')",
      'writeFileSync',
      'writeFile(',
      'appendFileSync',
      'createWriteStream',
      'mkdirSync',
      'rmSync(',
      'unlinkSync',
      'renameSync',
      'readFileSync',
    ];
    // 提示词里会「提到」child_process 作为禁区说明，所以执行类 token 只扫代码文件。
    const execTokens = ['child_process', 'execSync', 'spawnSync'];
    const codeFiles = ['code-turn.controller.ts', 'code-turn.service.ts', 'code-edit-schema.ts'];
    for (const name of files) {
      const source = readFileSync(join(SERVER_SRC_DIR, name), 'utf8');
      for (const token of fsTokens) {
        expect(source.includes(token), name + ' 不得包含 ' + token).toBe(false);
      }
      if (!codeFiles.includes(name)) continue;
      for (const token of execTokens) {
        expect(source.includes(token), name + ' 不得包含 ' + token).toBe(false);
      }
    }
  });

  it('C17 系统提示词覆盖五条红线，且上限数字来自契约常量', () => {
    for (const phrase of [
      '最小补丁',
      '一次只改一个区域',
      '不得引入第三方库',
      'AppID',
      '白名单域名',
      '不要输出解释',
      // 2026-12-14 改口：组件不再「禁建」，而是「可以建但必须注册、且不许留两套同职责实现」。
      '可以新建组件',
      'usingComponents',
      '两套',
      '用户验收',
      'eval',
      'require',
    ]) {
      expect(CODE_TURN_SYSTEM_PROMPT.includes(phrase), phrase).toBe(true);
    }
    expect(CODE_TURN_SYSTEM_PROMPT.includes(String(FRONTEND_CODE_EDIT_LIMITS.maxOperationsPerTurn))).toBe(true);
    expect(CODE_TURN_SYSTEM_PROMPT.includes(String(FRONTEND_CODE_EDIT_LIMITS.maxContentBytesPerFile))).toBe(true);
    expect(CODE_TURN_SYSTEM_PROMPT.includes(String(FRONTEND_CODE_EDIT_LIMITS.maxTotalContentBytesPerTurn))).toBe(true);
    expect(CODE_TURN_SYSTEM_PROMPT.includes(String(FRONTEND_CODE_EDIT_LIMITS.maxUnifiedDiffLinesPerFile))).toBe(true);
    // 提示词里不得出现图片正文或绝对路径。
    expect(CODE_TURN_SYSTEM_PROMPT.includes('base64,')).toBe(false);
    expect(/[A-Za-z]:\\/.test(CODE_TURN_SYSTEM_PROMPT)).toBe(false);
  });

  it('C18 user 文本只带路径与有界摘要，不带图片 base64', () => {
    const text = buildCodeTurnUserText(parseCodeTurnRequest(validRequest()), resolveCodeTurnFacts());
    expect(text).toContain('pages/home/index.wxml');
    expect(text).toContain(EXCERPT_MARKER);
    expect(text.includes(PNG_BASE64.slice(0, 40))).toBe(false);
    expect(text.length).toBeLessThanOrEqual(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxUserTextChars);
  });

  it('C20 第 2 轮错误反馈使 user 文本超过通用 8000 上限时，仍按 code-turn 契约调用模型', async () => {
    const candidateFiles = Array.from({ length: FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxCandidateFiles }, (_, index) => ({
      path: `pages/home/section-${index}.wxml`,
      bytes: 1_000 + index,
      summary: 's'.repeat(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxFileSummaryChars),
      excerpt: 'e'.repeat(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxExcerptChars),
    }));
    const rawRequest = validRequest({
      turn: 2,
      candidateFiles,
      issues: [{
        code: 'CODE_TURN_MODEL_TRUNCATED',
        path: null,
        message: '上一轮补丁提案被截断，请拆更小的补丁。',
      }],
    });
    const parsed = parseCodeTurnRequest(rawRequest);
    const text = buildCodeTurnUserText(parsed, resolveCodeTurnFacts());
    expect(Array.from(text).length).toBeGreaterThan(8_000);
    expect(Array.from(text).length).toBeLessThanOrEqual(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxUserTextChars);

    const seen: CapturedCall[] = [];
    const app = await createApp(stubModel([completion(jsonText(legalProposal()))], seen));
    const response = await post(app, rawRequest);

    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    const sentText = (seen[0]!.request.messages[1] as { content: Array<{ type: string; text?: string }> })
      .content.find((part) => part.type === 'text')?.text ?? '';
    expect(Array.from(sentText).length).toBeGreaterThan(8_000);
  });

  it('C19 agent.module.ts 只新增注册行：既有 controller/provider 顺序不变', () => {
    const source = readFileSync(MODULE_PATH, 'utf8');
    const controllersBlock = /controllers: \[([\s\S]*?)\]/.exec(source)?.[1] ?? '';
    const providersBlock = /providers: \[([\s\S]*?)\n  \]/.exec(source)?.[1] ?? '';
    const controllerOrder = [
      'AgentController',
      'StoreSetupAgentController',
      'AppAssistantController',
      'TemplateReviseController',
      'TemplateCandidatesController',
      'FrontendReconstructController',
      'CodeTurnController',
    ];
    let lastIndex = -1;
    for (const name of controllerOrder) {
      const index = controllersBlock.indexOf(name);
      expect(index, name + ' 必须注册在 controllers 里').toBeGreaterThan(lastIndex);
      lastIndex = index;
    }
    expect(providersBlock).toContain('FrontendReconstructService');
    expect(providersBlock).toContain('CodeTurnService');
    // 既有服务仍在（不受新链路影响）。
    expect(providersBlock).toContain('AgentService');
  });
});

/**
 * T6：code-turn 从「改候选代码」升级为「看图复刻」。
 *
 * 这里只证明两件事，且都不靠「测试没红」：
 * 1. 五类「我们有什么」与硬规则都**真的进了** user 文本，而且清单逐条与快照同源（不手写副本）。
 * 2. facts 缺失/为空一律 fail-closed（502 + 契约码），模型一次都不调用。
 */
describe('code-turn 看图复刻：权威事实注入（T6）', () => {
  it('D1 user 文本包含五类注入：区块结构 / 组件清单 / 数据路径 / 动作 / 静态资源', () => {
    const facts = resolveCodeTurnFacts();
    const parsed = parseCodeTurnRequest(validRequest({
      candidateFiles: [
        { path: 'pages/home/index.wxml', summary: 'hero 单列' },
        { path: 'src/assets/tabbar/home.png' },
        { path: 'src/assets/img/hero-bg.jpg' },
      ],
    }));
    const text = buildCodeTurnUserText(parsed, facts);

    // ① 目标页面现有区块结构（来自 pageFacts + pageBlueprints，不是手写）。
    expect(text).toContain('一、目标页面现有区块结构');
    expect(text).toContain('[slot] home-hero');
    expect(text).toContain('本页可引用的数据路径');
    const homeSections = FRONTEND_CAPABILITIES_SNAPSHOT.pageBlueprints.home.sections;
    expect(text).toContain('- 1. [slot] home-hero');
    expect(homeSections.length).toBeGreaterThan(0);

    // ② 可用组件清单：componentId + 真实 props + 真实 events + 一行可抄用法。
    expect(text).toContain('二、可用组件清单');
    expect(text).toContain('- cart-bar：props ');
    expect(text).toContain('- store-header：props ');
    const cartBarProps = FRONTEND_CAPABILITIES_SNAPSHOT.components['cart-bar'].props;
    for (const prop of cartBarProps) expect(text, prop).toContain(prop);
    // H3 修复①：用法必须是快照 componentLibrary 里的**真实 WXML 示例**（字符串形态），
    // 不再退化成机械占位 `total-cents="{{…}}"`。
    const realUsage = FRONTEND_CAPABILITIES_SNAPSHOT.componentLibrary['cart-bar'].usage;
    expect(typeof realUsage).toBe('string');
    expect(text).toContain('用法 ' + realUsage);
    expect(text).not.toContain('total-cents="{{…}}"');
    // H3 修复②：属性必须带真实类型（components 条目里只有 props/events，类型在 componentLibrary.properties）。
    const cartBarProperties = FRONTEND_CAPABILITIES_SNAPSHOT.componentLibrary['cart-bar'].properties;
    for (const [name, type] of Object.entries(cartBarProperties)) {
      expect(text, name).toContain(name + '(' + type + ')');
    }
    // 不许自造 props 的硬要求必须在文本里。
    expect(text).toContain('不得自造 props');

    // ③ 可引用数据路径（逐个来自快照）。
    expect(text).toContain('三、可引用的数据路径');
    for (const dataPath of ['store.name', 'menu.products', 'cart.totalCents']) {
      expect(text, dataPath).toContain('- ' + dataPath);
    }

    // ④ 可引用动作。
    expect(text).toContain('四、可引用的动作');
    for (const action of ['home.goMenu', 'menu.onCheckout']) {
      expect(text, action).toContain('- ' + action);
    }

    // ⑤ 项目内可用静态资源：只来自宿主候选清单里的真实图片路径。
    expect(text).toContain('五、项目内可用静态资源');
    expect(text).toContain('- src/assets/tabbar/home.png');
    expect(text).toContain('- src/assets/img/hero-bg.jpg');
    expect(text).not.toContain('- pages/home/index.wxml\n- src/assets');

    // ⑥ 后端接口已接好、禁止新增网络请求。
    expect(text).toContain('六、后端接口：已在 base 页面里接好');
    expect(text).toContain('禁止新增或修改任何网络请求');
  });

  it('D2 硬规则逐条进入 user 文本（白名单/禁改文件/禁新请求/图片/字节上限）', () => {
    const text = buildCodeTurnUserText(parseCodeTurnRequest(validRequest()), resolveCodeTurnFacts());
    for (const phrase of [
      '只改 pages/** 与 components/**',
      '不得新增页面',
      'app.json',
      'project.config.json',
      'env.js',
      'sitemap.json',
      '不得新增后端请求',
      '接口已由 base 接好',
      '纯色/渐变占位',
      '禁止外链',
      'base64 dataURL',
      // 2026-12-14 改口：从「一次只改一个区域」改成「照参考图把目标页面做到位」，允许整页重写。
      '整页重写',
      '不要输出解释性长文',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
    expect(text).toContain(String(FRONTEND_CODE_EDIT_LIMITS.maxContentBytesPerFile));
    expect(text).toContain(String(FRONTEND_CODE_EDIT_LIMITS.maxOperationsPerTurn));
    // 2026-12-14 变更：组件策略撤销「禁止新建组件」（那会让模型不敢按图重做），
    // 改成「可以新建、但必须在页面 json 的 usingComponents 里注册，且不许留两套同职责实现」。
    expect(text + CODE_TURN_SYSTEM_PROMPT).toContain('可以新建组件');
    expect(text + CODE_TURN_SYSTEM_PROMPT).toContain('usingComponents');
    expect(text + CODE_TURN_SYSTEM_PROMPT).toMatch(/两套同职责/);
  });

  it('D3 清单与既有权威加载器逐项同源，没有手写第二份清单', () => {
    const facts = resolveCodeTurnFacts();
    const snapshotFacts = loadFrontendFacts();
    const pageFacts = loadFrontendPageFacts();

    // 全量遍历快照组件（不写死 10 个；t28 补齐后自动带上）。
    expect(facts.components.map((component) => component.id)).toEqual(Object.keys(snapshotFacts.components));
    expect(facts.dataPaths).toEqual([...snapshotFacts.dataPaths]);
    expect(facts.actions).toEqual([...snapshotFacts.actions]);
    expect(facts.pageIds).toEqual([...snapshotFacts.pageIds]);
    expect(facts.themeTokens).toEqual([...snapshotFacts.themeTokens]);
    for (const page of facts.pages) {
      expect(page.dataPaths).toEqual([...pageFacts[page.pageId].dataPaths]);
      expect(page.components).toEqual([...pageFacts[page.pageId].components]);
      expect(page.sections.length).toBe(FRONTEND_CAPABILITIES_SNAPSHOT.pageBlueprints[page.pageId].sections.length);
    }
    for (const component of facts.components) {
      const raw = FRONTEND_CAPABILITIES_SNAPSHOT.components[component.id as keyof typeof FRONTEND_CAPABILITIES_SNAPSHOT.components];
      expect(component.props).toEqual([...raw.props]);
      expect(component.events).toEqual([...raw.events]);
    }

    // 每个组件都必须真的出现在 user 文本里（模型一轮只能看到这段文本）。
    const text = buildCodeTurnUserText(parseCodeTurnRequest(validRequest()), facts);
    for (const component of facts.components) {
      expect(text, component.id).toContain('- ' + component.id + '：props ');
    }
  });

  it('D4 facts 缺失或为空一律 fail-closed：502 + 契约码，模型一次都不调用', async () => {
    // ① 加载器抛错 → 结构化 502（不return空清单）。
    expect(() => resolveCodeTurnFacts({
      loadFacts: () => {
        throw new Error('snapshot unreadable');
      },
    })).toThrowError(CodeTurnError);

    // ② 空组件目录 → 同样 fail-closed。
    const emptyComponents = {
      ...loadFrontendFacts(),
      components: {},
    };
    let emptyError: unknown;
    try {
      resolveCodeTurnFacts({ loadFacts: () => emptyComponents as never });
    } catch (error) {
      emptyError = error;
    }
    expect(emptyError).toBeInstanceOf(CodeTurnError);
    expect((emptyError as CodeTurnError).code).toBe(CODE_TURN_ERROR_CODES.responseInvalid);

    // ③ HTTP 层：注入一个抛错的事实解析器 → 502，且模型完全没被调用。
    const seen: CapturedCall[] = [];
    const app = await createApp(
      stubModel([completion(jsonText(legalProposal()))], seen),
      [{
        provide: CODE_TURN_FACTS_RESOLVER,
        useValue: () => {
          throw new CodeTurnError(
            CODE_TURN_ERROR_CODES.responseInvalid,
            { httpStatus: 502, retryable: false, message: '事实不可用' },
            { reason: 'facts_unavailable' },
          );
        },
      }],
    );
    const response = await post(app, validRequest());
    expect(response.status).toBe(502);
    expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.responseInvalid);
    expect(seen.length).toBe(0);

    // ④ HTTP 层：解析器给出空清单 → 同样 502（builder 里还有一层兜底）。
    const seenEmpty: CapturedCall[] = [];
    const appEmpty = await createApp(
      stubModel([completion(jsonText(legalProposal()))], seenEmpty),
      [{
        provide: CODE_TURN_FACTS_RESOLVER,
        useValue: () => ({ pageIds: [], components: [], dataPaths: [], actions: [], themeTokens: [], sizeKeys: [], pages: [] }),
      }],
    );
    const emptyResponse = await post(appEmpty, validRequest());
    expect(emptyResponse.status).toBe(502);
    expect(emptyResponse.body.code).toBe(CODE_TURN_ERROR_CODES.responseInvalid);
    expect(seenEmpty.length).toBe(0);
  });

  it('D5 超长输入被裁剪到 maxUserTextChars，且用户要求与 issues 不被裁掉', () => {
    const manyFiles = Array.from({ length: 32 }, (_, index) => ({
      path: 'pages/home/block-' + index + '.wxml',
      bytes: 1_000 + index,
      summary: 's'.repeat(160),
      excerpt: 'e'.repeat(600),
    }));
    const instructions = '一'.repeat(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxInstructionChars);
    const parsed = parseCodeTurnRequest(validRequest({
      candidateFiles: manyFiles,
      instructions,
      issues: Array.from({ length: 8 }, (_, index) => ({
        code: 'CODE_EDIT_FORBIDDEN_CONTENT',
        path: 'pages/home/block-' + index + '.wxml',
        message: 'm'.repeat(80),
      })),
    }));
    const facts = resolveCodeTurnFacts();
    const text = buildCodeTurnUserText(parsed, facts);

    expect(Array.from(text).length).toBeLessThanOrEqual(FRONTEND_CODE_EDIT_REQUEST_LIMITS.maxUserTextChars);
    // 预算被候选摘录吃掉时，先裁候选清单，用户要求与 issues 必须还在。
    expect(text).toContain('用户补充要求：一');
    expect(text).toContain('上一轮 issues（只修这些，不要扩散）');
    expect(text).toContain('候选清单已按提示词上限裁剪');
    expect(text).toContain('现在只输出本轮补丁提案 JSON');
    // 注入的清单本身短，不会被裁：组件清单仍完整可见。
    expect(text).toContain('- cart-bar：props ');
  });
});

describe('code-turn 工具循环（H3）：7 个只读契约工具 + 预算单一来源 + 失败回灌', () => {
  /** 一条「只调工具、不出提案」的 stub 结果。 */
  function toolCompletion(name: string, args: Record<string, unknown>): ChatCompletionResult {
    return {
      message: {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'call_' + name, name, argumentsText: JSON.stringify(args) }],
      },
      finishReason: 'tool_calls',
      model: 'stub-code-edit',
      latencyMs: 1,
    };
  }

  function toolContext(): AgentToolContext {
    return {
      runId: 'frun-code-turn-test',
      requestId: REQUEST_ID,
      step: 1,
      signal: new AbortController().signal,
      logger: { log: () => undefined },
      metadata: {},
    };
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const tool = createCodeTurnToolRegistry().get(name);
    expect(tool, name).toBeDefined();
    const result = await tool!.execute(args, toolContext());
    return result as Record<string, unknown>;
  }

  it('E1 模型请求里带 7 个只读工具；注册表/白名单/提示词三处同一份，且参数不接受自由文本', async () => {
    const seen: CapturedCall[] = [];
    const app = await createApp(stubModel([completion(jsonText(legalProposal()))], seen));
    const response = await post(app, validRequest());
    expect(response.status).toBe(200);

    // ① 工具真的随请求发给模型（不是只写在提示词里）。
    const tools = seen[0]!.request.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual([...CODE_TURN_TOOL_NAMES].sort());
    expect(tools).toHaveLength(7);

    // ② 注册表 = 白名单 = 提示词，三处同一份，不手抄第二份清单。
    const registry = createCodeTurnToolRegistry();
    expect(registry.size).toBe(CODE_TURN_TOOL_NAMES.length);
    for (const name of CODE_TURN_TOOL_NAMES) {
      const tool = registry.get(name);
      expect(tool, name).toBeDefined();
      expect(tool!.sideEffect, name).toBe('read');
      expect(tool!.requiresApproval, name).toBe(false);
      // ③ 不接受自由文本入参：未知键一律拒（additionalProperties:false），参数只有可枚举的 string 过滤项。
      expect(tool!.parameters.additionalProperties, name).toBe(false);
      const properties = (tool!.parameters.properties ?? {}) as Record<string, { type?: unknown }>;
      for (const [key, schema] of Object.entries(properties)) {
        expect(schema.type, name + '.' + key).toBe('string');
      }
      expect(CODE_TURN_SYSTEM_PROMPT, name).toContain(name);
    }
    expect(CODE_TURN_TOOL_ALLOWLIST).toEqual([...CODE_TURN_TOOL_NAMES]);
    expect(describeCodeTurnTools()).toContain('list_components');
    // 提示词给的是「查证入口」，事实施注入也还在（两样都要）。
    expect(CODE_TURN_SYSTEM_PROMPT).toContain('工具自查');
    expect(CODE_TURN_SYSTEM_PROMPT).toContain('同一工具同一参数');
  });

  it('E2 工具查得到真事实：组件契约（类型/用法/用在哪些页）、service httpPath、后端路由、store 字段', async () => {
    // ① 组件契约：类型表、真实用法、用在哪些页，全部来自快照。
    const component = await callTool('get_component_contract', { id: 'cart-bar' });
    expect(component.ok).toBe(true);
    expect(component.properties).toEqual(FRONTEND_CAPABILITIES_SNAPSHOT.componentLibrary['cart-bar'].properties);
    expect(component.usage).toBe(FRONTEND_CAPABILITIES_SNAPSHOT.componentLibrary['cart-bar'].usage);
    expect((component.usedBy as string[]).length).toBeGreaterThan(0);

    // ② 组件清单与快照同源（不写死 10 个）。
    const listed = await callTool('list_components', {});
    expect(listed.count).toBe(Object.keys(FRONTEND_CAPABILITIES_SNAPSHOT.components).length);

    // ③ service 契约：能查到真实 httpPath（这是「接口到底存不存在」的查证入口）。
    const service = await callTool('get_service_contract', { name: 'order.createOrder' });
    expect(service.ok).toBe(true);
    const serviceList = service.services as Array<{ httpMethod: string | null; httpPath: string | null }>;
    expect(serviceList.length).toBeGreaterThan(0);
    expect(serviceList.some((item) => typeof item.httpPath === 'string' && item.httpPath.length > 0)).toBe(true);

    // ④ 后端路由：过滤命中 code-turn 自己的路由（快照里真实存在）。
    const routes = await callTool('get_backend_routes', { pathContains: 'frontend-reconstruct/code-turn' });
    expect(routes.ok).toBe(true);
    const routeList = routes.routes as Array<{ path: string }>;
    expect(routeList.length).toBeGreaterThan(0);
    expect(routeList[0]!.path).toContain('frontend-reconstruct/code-turn');

    // ⑤ store 字段（visit-store 有真实字段；空 fields 也如实返回空）。
    const store = await callTool('get_store_shape', { module: 'visit-store' });
    expect(store.ok).toBe(true);
    const stores = store.stores as Array<{ module: string; fields: string[] }>;
    expect(stores[0]!.module).toBe('visit-store');

    // ⑥ 数据路径与工具输出都是纯事实，不含候选源码。
    const dataPaths = await callTool('list_data_paths', { page: 'home' });
    expect(dataPaths.ok).toBe(true);
    expect((dataPaths.dataPaths as string[]).length).toBeGreaterThan(0);
    expect(JSON.stringify(dataPaths)).not.toContain('<view');
  });

  it('E3 工具失败/非法入参：返回可读中文错误而不是抛异常，且不含盘符/绝对路径', async () => {
    const missing = await callTool('get_component_contract', { id: '根本没有这个组件' });
    expect(missing.ok).toBe(false);
    const error = missing.error as { code: string; message: string; details: { issues: Array<{ message: string; path: string }> } };
    expect(error.code).toBe(CODE_TURN_TOOL_ERROR_CODES.notFound);
    // 中文可读 + 告诉模型合法取值（不是「internal error」）。
    expect(error.message.length).toBeGreaterThan(0);
    expect(error.message).toContain('组件 id 不存在');
    expect(error.message).toContain('cart-bar');
    expect(error.details.issues[0]!.message).toBe(error.message);
    expect(/[A-Za-z]:[\\/]/.test(JSON.stringify(missing))).toBe(false);
    expect(JSON.stringify(missing).includes('\\\\')).toBe(false);

    const badArg = await callTool('get_backend_routes', { freeText: '把我刚才的想法写进代码' });
    expect(badArg.ok).toBe(true); // 未知键在这里不会炸，schema 层由 runtime 拦（additionalProperties:false）
    // 语义错误经统一入口返回（不 throw）：service 名写错也给中文 + 建议取值。
    const noService = await callTool('get_service_contract', { name: 'order.不存在的方法' });
    expect(noService.ok).toBe(false);
    expect((noService.error as { message: string }).message).toContain('service 不存在');
    // 缺参数同样不 throw。
    const noModuleArg = await callTool('get_store_shape', { module: 'no-such-store' });
    expect(noModuleArg.ok).toBe(false);
    expect((noModuleArg.error as { message: string }).message).toContain('store 模块不存在');
  });

  it('E4 单工具输出有字节上限，超限显式说明已裁剪（不让模型以为「就这些」）', () => {
    // ① 真实快照下的最大输出仍在预算内。
    for (const payload of [
      { ok: true, services: FRONTEND_CAPABILITIES_SNAPSHOT.services },
      { ok: true, routes: FRONTEND_CAPABILITIES_SNAPSHOT.backendRoutes },
    ]) {
      const out = clipCodeTurnToolPayload(payload as unknown as Record<string, unknown>);
      expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(CODE_TURN_TOOL_MAX_RESULT_BYTES);
    }

    // ② 超限时必须裁剪 + 明确标注。
    const huge = { ok: true, rows: Array.from({ length: 500 }, (_, index) => '第 ' + index + ' 行：'.padEnd(60, 'x')) };
    const clippedOut = clipCodeTurnToolPayload(huge as unknown as Record<string, unknown>) as {
      truncated?: boolean;
      note?: string;
    };
    expect(clippedOut.truncated).toBe(true);
    expect(clippedOut.note).toContain('已裁剪');
    expect(Buffer.byteLength(JSON.stringify(clippedOut), 'utf8')).toBeLessThanOrEqual(CODE_TURN_TOOL_MAX_RESULT_BYTES);
  });

  it('E5 预算只有单一来源：6/6 落在 runtime 允许区间内，服务端不再自写循环与预算字面量', () => {
    const limits = resolveCodeTurnRunBudget(CODE_TURN_DEFAULT_TIMEOUT_MS);
    expect(limits.maxModelCalls).toBe(6);
    expect(limits.maxToolCalls).toBe(6);
    expect(() => assertWithinAgentRunLimitBounds(limits)).not.toThrow();
    const bounds = agentRunLimitBounds();
    expect(limits.maxModelCalls).toBeLessThanOrEqual(bounds.maxModelCalls.max);
    expect(limits.maxToolCalls).toBeLessThanOrEqual(bounds.maxToolCalls.max);
    expect(CODE_TURN_RUN_BUDGET.maxModelCalls).toBeLessThanOrEqual(6);
    expect(CODE_TURN_RUN_BUDGET.maxToolCalls).toBeLessThanOrEqual(6);

    // 服务端编排层没有自写模型循环，也没有自己写死预算表：预算只经 turn-budget 单一源解析。
    const serviceSource = readFileSync(join(SERVER_SRC_DIR, 'code-turn.service.ts'), 'utf8');
    expect(serviceSource).not.toContain('while (');
    expect(serviceSource).not.toContain('for (let attempt');
    expect(serviceSource).toContain('resolveCodeTurnRunBudget');
    expect(serviceSource).toContain('runAgent(');
    const schemaSource = readFileSync(join(SERVER_SRC_DIR, 'code-edit-schema.ts'), 'utf8');
    expect(schemaSource).toContain('resolveTurnBudget(');
  });

  it('E6 预算耗尽/原地打转：一律 502 + 可区分 reason，绝不放行成 429（429 陷阱回归）', async () => {
    // ① 映射表逐条断言：预算耗尽全部落到既有 502 码，reason 可区分，永远不是 429。
    for (const stopReason of ['max_model_calls', 'max_tool_calls', 'loop_detected']) {
      const mapped = mapRunStopReason({ stopReason, truncated: false, finishReason: 'tool_calls' });
      expect(mapped, stopReason).not.toBeNull();
      expect(mapped!.httpStatus).not.toBe(429);
      expect(mapped!.httpStatus).toBe(502);
      expect(mapped!.code).toBe(CODE_TURN_ERROR_CODES.modelUnavailable);
      expect(mapped!.details?.reason).toBe(stopReason);
    }

    // ② 真打 HTTP：模型每轮只调一次工具、永不出提案 → 打满 6 次模型调用，仍必须是 502。
    const budgetCalls = Array.from({ length: CODE_TURN_RUN_BUDGET.maxModelCalls + 2 }, (_, index) =>
      toolCompletion('get_backend_routes', { pathContains: '/api/v1/probe-' + index }));
    const budgetSeen: CapturedCall[] = [];
    const budgetApp = await createApp(stubModel(budgetCalls, budgetSeen));
    const budgetResponse = await post(budgetApp, validRequest());
    expect(budgetResponse.status).not.toBe(429);
    expect(budgetResponse.status).toBe(502);
    expect(budgetResponse.body.code).toBe(CODE_TURN_ERROR_CODES.modelUnavailable);
    expect(budgetSeen.length).toBe(CODE_TURN_RUN_BUDGET.maxModelCalls);

    // ③ 原地打转（同工具同参数重复调，runtime 第 3 次判定）→ 也是 502，不是 429。
    const loopSeen: CapturedCall[] = [];
    const loopApp = await createApp(stubModel([
      toolCompletion('list_data_paths', { page: 'home' }),
      toolCompletion('list_data_paths', { page: 'home' }),
      toolCompletion('list_data_paths', { page: 'home' }),
      completion(jsonText(legalProposal())),
    ], loopSeen));
    const loopResponse = await post(loopApp, validRequest());
    expect(loopResponse.status).not.toBe(429);
    expect(loopResponse.status).toBe(502);
    expect(loopResponse.body.code).toBe(CODE_TURN_ERROR_CODES.modelUnavailable);
  });

  it('E7 先查证再出提案：trace.modelCalls=2，第二次请求里带工具结果（模型能读到事实）', async () => {
    const seen: CapturedCall[] = [];
    const app = await createApp(stubModel([
      toolCompletion('get_component_contract', { id: 'cart-bar' }),
      completion(jsonText(legalProposal())),
    ], seen));
    const response = await post(app, validRequest());

    expect(response.status).toBe(200);
    expect(response.body.trace.modelCalls).toBe(2);
    expect(seen).toHaveLength(2);

    // 第二次请求里必须有 tool 消息，内容是可解析的事实（不是「internal error」）。
    const toolMessage = seen[1]!.request.messages.find((message) => message.role === 'tool');
    expect(toolMessage).toBeDefined();
    // 执行器统一信封：{ok:true, result:<工具返回值>}。
    const envelope = JSON.parse(String(toolMessage!.content)) as { ok: boolean; result: Record<string, unknown> };
    expect(envelope.ok).toBe(true);
    const payload = envelope.result as {
      ok: boolean;
      properties: Record<string, string>;
      usage: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.properties).toEqual(FRONTEND_CAPABILITIES_SNAPSHOT.componentLibrary['cart-bar'].properties);
    expect(payload.usage).toBe(FRONTEND_CAPABILITIES_SNAPSHOT.componentLibrary['cart-bar'].usage);
    // 模型自己的那次 tool call 也在上下文里（可复现、可审计）。
    expect(seen[1]!.request.messages.some(
      (message) => message.role === 'assistant' && Array.isArray(message.toolCalls) && message.toolCalls.length > 0,
    )).toBe(true);
  });

  it('E8 宿主只回灌 {path,code}（message=null）时，模型看到的中文 message 仍非空且不含盘符', () => {
    const parsed = parseCodeTurnRequest(validRequest({
      issues: [
        { code: 'CODE_EDIT_FORBIDDEN_CONTENT', path: 'pages/home/index.wxss' },
        { code: 'CODE_EDIT_PATH_FORBIDDEN', path: 'pages/home/index.json' },
        { code: 'CODE_EDIT_DIFF_MALFORMED', path: 'pages/home/index.wxss' },
      ],
    }));
    const text = buildCodeTurnUserText(parsed, resolveCodeTurnFacts());
    const issueLines = text.split('\n').filter((line) => /^- \[CODE_EDIT_/.test(line));
    expect(issueLines).toHaveLength(3);
    for (const line of issueLines) {
      // 不再只有 `[CODE] path`：必须带中文说明 + 期望/实际对照。
      expect(line).toContain('期望：');
      expect(line).toContain('实际：');
      expect(line.replace(/^- \[CODE_EDIT_[A-Z_]+\] \S+：/, '').length).toBeGreaterThan(20);
      expect(/[A-Za-z]:[\\/]/.test(line)).toBe(false);
      expect(line.includes('\\\\')).toBe(false);
    }
    // 每类码的「期望」写实，不是一句通用兜底。
    expect(text).toContain('正文里不出现外链 URL');
    expect(text).toContain('首行必须是 hunk 头');
    // 归一器给的重复提醒也在。
    expect(text).toContain('不要换个写法再犯同一处');
  });

  /**
   * t37 复核抓到的真问题：`list_services({})` 曾经**必现** TypeError。
   *
   * 根因不是「边界输入」，而是真实快照形状：68 个 service 里有 3 条 `kind:'value'` 的导出
   * `params:null`，`[...service.params]` 直接炸；runtime 把它兜成一条没有细节的
   * `TOOL_EXECUTION_FAILED`，模型拿不到任何可纠正的信息 —— H3「模型能自查」在这条出口上就废了。
   *
   * 所以这张表必须**一个工具一行**：新增工具不填表，下面的键集合断言直接变红。
   */
  const TOOL_SELF_CHECK: Record<CodeTurnToolName, {
    legal: Record<string, string>;
    illegal: Record<string, string>;
    /** 过滤型工具没有封闭取值集，只能返回「空结果 + 中文说明」，不硬造一个假错误。 */
    illegalKind: 'error' | 'empty';
  }> = {
    list_components: { legal: { page: 'home' }, illegal: { page: 'no-such-page' }, illegalKind: 'error' },
    get_component_contract: { legal: { id: 'cart-bar' }, illegal: { id: 'no-such-component' }, illegalKind: 'error' },
    list_services: { legal: { module: 'order' }, illegal: { module: 'no-such-module' }, illegalKind: 'error' },
    get_service_contract: { legal: { name: 'order.createOrder' }, illegal: { name: 'order.noSuchExport' }, illegalKind: 'error' },
    get_backend_routes: {
      legal: { pathContains: '/orders' },
      illegal: { pathContains: '/definitely-not-a-route-xyz' },
      illegalKind: 'empty',
    },
    get_store_shape: { legal: { module: 'cart-store' }, illegal: { module: 'no-such-store' }, illegalKind: 'error' },
    list_data_paths: { legal: { page: 'home' }, illegal: { page: 'no-such-page' }, illegalKind: 'error' },
  };

  /** 工具绝不该炸：炸了就把「可纠正的错误」退化成一条没有细节的通用失败。 */
  async function runTool(name: CodeTurnToolName, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      return await callTool(name, args);
    } catch (error) {
      throw new Error(name + ' 抛异常（工具必须返回可读错误，不能 throw）：'
        + (error instanceof Error ? error.message : String(error)));
    }
  }

  function expectCjkMessage(name: string, payload: Record<string, unknown>): void {
    const message = String((payload.error as { message?: unknown } | undefined)?.message ?? '');
    expect(message.length, name + ' 的 error.message 不能为空').toBeGreaterThan(0);
    expect(message, name + ' 的 error.message 必须是中文可读').toMatch(/[\u4e00-\u9fff]/);
    expect(/[A-Za-z]:[\\/]/.test(JSON.stringify(payload)), name + ' 不得含盘符').toBe(false);
    expect(JSON.stringify(payload).includes('\\\\'), name + ' 不得含 UNC 路径').toBe(false);
  }

  function expectWithinByteCap(name: string, payload: Record<string, unknown>): void {
    expect(
      Buffer.byteLength(JSON.stringify(payload), 'utf8'),
      name + ' 的输出必须落在 CODE_TURN_TOOL_MAX_RESULT_BYTES 内',
    ).toBeLessThanOrEqual(CODE_TURN_TOOL_MAX_RESULT_BYTES);
  }

  /** 一律按 UTF-8 字节量：按字符数量会低估中文（上限本身就是字节）。 */
  function byteLength(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  }

  /** 索引类输出 ≤ 上限 50%；下钻/其它工具 ≤ 70%（留出余量，不能贴线）。 */
  const INDEX_HEADROOM = 0.5;
  const TOOL_HEADROOM = 0.7;

  /**
   * 真实快照下的**全部合法调用**矩阵。
   *
   * 只跑「默认调用」不够：默认调用很容易不超上限，真正危险的是某个下钻格子悄悄贴线
   * （H8 事故就是 list_services 默认调用恰好 8192B、余量 0 字节）。
   * 所以分页工具逐模块、逐页面、逐过滤值，以及 68 条 service 契约逐条，都要进矩阵。
   */
  function legalCallMatrix(): Array<{ name: CodeTurnToolName; args: Record<string, unknown> }> {
    const services = FRONTEND_CAPABILITIES_SNAPSHOT.services as Array<{ module: string; name: string; kind: string }>;
    const pageIds = FRONTEND_CAPABILITIES_SNAPSHOT.pageIds as readonly string[];
    const componentIds = Object.keys(FRONTEND_CAPABILITIES_SNAPSHOT.componentLibrary ?? {});
    const storeModules = (FRONTEND_CAPABILITIES_SNAPSHOT.state as Array<{ module: string }>).map((store) => store.module);
    const routes = FRONTEND_CAPABILITIES_SNAPSHOT.backendRoutes as Array<{ method: string }>;
    const methods = [...new Set(routes.map((route) => route.method))];
    const modules = [...new Set(services.map((service) => service.module))];
    const kinds = [...new Set(services.map((service) => service.kind))];

    const calls: Array<{ name: CodeTurnToolName; args: Record<string, unknown> }> = [];
    for (const name of CODE_TURN_TOOL_NAMES) calls.push({ name, args: {} });
    for (const page of pageIds) calls.push({ name: 'list_components', args: { page } });
    for (const page of pageIds) calls.push({ name: 'list_data_paths', args: { page } });
    for (const id of componentIds) calls.push({ name: 'get_component_contract', args: { id } });
    for (const module of modules) calls.push({ name: 'list_services', args: { module } });
    for (const kind of kinds) calls.push({ name: 'list_services', args: { kind } });
    for (const module of modules) calls.push({ name: 'list_services', args: { module, kind: 'function' } });
    calls.push({ name: 'list_services', args: { query: 'order' } });
    calls.push({ name: 'list_services', args: { query: 'STORAGE' } });
    for (const service of services) {
      calls.push({ name: 'get_service_contract', args: { name: service.module + '.' + service.name } });
    }
    for (const method of methods) calls.push({ name: 'get_backend_routes', args: { method } });
    calls.push({ name: 'get_backend_routes', args: { pathContains: '/api/v1' } });
    calls.push({ name: 'get_backend_routes', args: { method: 'POST', pathContains: '/orders' } });
    for (const module of storeModules) calls.push({ name: 'get_store_shape', args: { module } });
    return calls;
  }

  /** 合法调用的响应里必须有这些**结构化字段**（而不是被裁剪成纯文本）。 */
  const STRUCTURED_KEYS: Record<CodeTurnToolName, readonly string[]> = {
    list_components: ['components'],
    get_component_contract: ['properties', 'props', 'events'],
    // 默认是索引（modules），下钻是条目（services）——两种形态都必须结构化。
    list_services: ['modules', 'services'],
    get_service_contract: ['services'],
    get_backend_routes: ['routes'],
    get_store_shape: ['stores'],
    list_data_paths: ['dataPaths'],
  };

  it('E9 7 个工具逐格自检：默认调用/合法入参都不炸且 ok，非法入参给中文可读错误，输出有字节上限', async () => {
    // ① 表与工具清单必须同集合：新增工具不填表 → 这里直接红。
    expect(Object.keys(TOOL_SELF_CHECK).sort()).toEqual([...CODE_TURN_TOOL_NAMES].sort());

    const registry = createCodeTurnToolRegistry();
    for (const name of CODE_TURN_TOOL_NAMES) {
      const row = TOOL_SELF_CHECK[name];
      const tool = registry.get(name);
      expect(tool, name).toBeDefined();
      const required = (tool!.parameters.required ?? []) as string[];

      // ② 默认调用（一个参数都不带）：绝不抛；无必填参数的工具必须直接给出事实。
      const defaultPayload = await runTool(name, {});
      if (required.length === 0) {
        expect(defaultPayload.ok, name + ' 默认调用').toBe(true);
        expect(JSON.stringify(defaultPayload).length, name + ' 默认调用不该是空壳').toBeGreaterThan(50);
      } else {
        // 有必填参数：默认调用必须是「可读的缺参错误」，不是异常。
        expect(defaultPayload.ok, name + ' 默认调用').toBe(false);
        expect((defaultPayload.error as { code: string }).code, name).toBe(CODE_TURN_TOOL_ERROR_CODES.argumentInvalid);
        expectCjkMessage(name, defaultPayload);
      }
      expectWithinByteCap(name, defaultPayload);

      // ③ 合法入参：必须 ok。
      const legalPayload = await runTool(name, row.legal);
      expect(legalPayload.ok, name + ' 合法入参').toBe(true);
      expectWithinByteCap(name, legalPayload);

      // ④ 非法入参：可读中文错误（过滤型工具是「空结果 + 中文说明」）。
      const illegalPayload = await runTool(name, row.illegal);
      expectWithinByteCap(name, illegalPayload);
      if (row.illegalKind === 'error') {
        expect(illegalPayload.ok, name + ' 非法入参').toBe(false);
        expectCjkMessage(name, illegalPayload);
      } else {
        expect(illegalPayload.ok, name + ' 非法入参（过滤型）').toBe(true);
        expect(String(illegalPayload.note ?? ''), name + ' 空结果必须有中文说明').toMatch(/[\u4e00-\u9fff]/);
      }
    }
  });

  it('E10 真实快照每一条都查得动：68 个 service（含 3 条 params:null）逐个调用不抛、ok，且说明 kind=value 不接收参数', async () => {
    const services = FRONTEND_CAPABILITIES_SNAPSHOT.services as Array<{
      module: string;
      name: string;
      kind: string;
      params: readonly string[] | null;
    }>;

    // ① 逐条查：任何一条都不能让工具抛异常（这正是 t37 抓到的回归面）。
    for (const service of services) {
      const label = service.module + '.' + service.name;
      const payload = await runTool('get_service_contract', { name: label });
      expect(payload.ok, label).toBe(true);
      expectWithinByteCap(label, payload);
    }

    // ② list_services 的**默认调用**也必须覆盖全部条目 —— 曾经就是这一格必炸。
    //    H8 起默认调用是**模块索引**（不铺开条目），覆盖性靠 totalCount + 逐模块下钻保证。
    const all = await runTool('list_services', {});
    expect(all.ok).toBe(true);
    expect(all.count).toBe(services.length);
    expect(all.totalCount).toBe(services.length);
    const index = all.modules as Array<{ module: string; count: number; kinds: Record<string, number>; sample: string[] }>;
    expect(index.length).toBe(new Set(services.map((service) => service.module)).size);
    expect(index.reduce((sum, entry) => sum + entry.count, 0)).toBe(services.length);
    for (const entry of index) expect(entry.services, entry.module + ' 索引不得铺开条目').toBeUndefined();

    const drilled: Array<{ name: string; kind: string; params: string[]; kindNote?: string }> = [];
    const drillLabels: string[] = [];
    for (const entry of index) {
      const modulePayload = await runTool('list_services', { module: entry.module });
      expect(modulePayload.ok, entry.module).toBe(true);
      const items = modulePayload.services as typeof drilled;
      expect(items.length, entry.module + ' 下钻必须是该模块全量').toBe(entry.count);
      drilled.push(...items);
      drillLabels.push(...items.map((item) => entry.module + '.' + item.name));
    }
    expect(drilled.length).toBe(services.length);
    expect(new Set(drillLabels).size).toBe(services.length);

    // ③ params:null 的三条：空数组是**正确事实**，并带中文 kindNote，别让模型以为参数丢了。
    const nullParamLabels = services
      .filter((service) => service.params === null)
      .map((service) => service.module + '.' + service.name)
      .sort();
    expect(nullParamLabels).toEqual(['platform.memoryStorage', 'platform.storage', 'session.STORAGE_KEY']);

    for (const label of ['platform.storage', 'session.STORAGE_KEY']) {
      const payload = await runTool('get_service_contract', { name: label });
      expect(payload.ok, label).toBe(true);
      const items = payload.services as Array<{ label: string; kind: string; params: string[]; kindNote?: string }>;
      const item = items.find((entry) => entry.label === label);
      expect(item, label).toBeDefined();
      expect(item!.params, label + ' 的 params 必须是空数组').toEqual([]);
      expect(item!.kind, label).toBe('value');
      expect(item!.kindNote ?? '', label + ' 必须说明这是一次性值').toContain('不接收参数');
    }

    // list_services 侧同样要如实说明这 3 条（模型通常先调它，下钻到下钻为止都成立）。
    const valueEntries = drilled.filter((entry) => entry.kind === 'value');
    expect(valueEntries.length).toBe(nullParamLabels.length);
    for (const entry of valueEntries) {
      expect(entry.params, entry.name).toEqual([]);
      expect(entry.kindNote ?? '', entry.name).toContain('不接收参数');
    }
  });

  it('E11 list_services 是**真分页**：默认只给模块索引（≤50%），下钻才给该模块全量（≤70%）', async () => {
    const services = FRONTEND_CAPABILITIES_SNAPSHOT.services as Array<{ module: string; name: string; kind: string }>;
    const modules = [...new Set(services.map((service) => service.module))];

    // ① 默认调用 = 模块索引：每模块条目数 / kind 分布 / 示例名，外加 totalCount。
    const index = await runTool('list_services', {});
    expect(index.ok).toBe(true);
    expect(index.totalCount).toBe(services.length);
    expect(index.count).toBe(services.length);
    expect(index.moduleCount).toBe(modules.length);
    const entries = index.modules as Array<{
      module: string;
      count: number;
      kinds: Record<string, number>;
      sample: string[];
    }>;
    expect(entries.map((entry) => entry.module).sort()).toEqual([...modules].sort());

    // 条目数与 kind 分布必须等于快照真值（不写死，但也不许对不上）。
    const counts: Record<string, number> = {};
    const kinds: Record<string, Record<string, number>> = {};
    for (const service of services) {
      counts[service.module] = (counts[service.module] ?? 0) + 1;
      const bucket = kinds[service.module] ?? {};
      bucket[service.kind] = (bucket[service.kind] ?? 0) + 1;
      kinds[service.module] = bucket;
    }
    for (const entry of entries) {
      expect(entry.count, entry.module + ' 条目数').toBe(counts[entry.module]);
      expect(entry.kinds, entry.module + ' kind 分布').toEqual(kinds[entry.module]);
      expect(entry.sample.length, entry.module + ' 只给示例名').toBeLessThanOrEqual(3);
    }
    // H8 验收点名的模块规模：快照真实变大了这条会红，提醒重新核对分页参数。
    expect(counts).toEqual({
      auth: 8,
      merchant: 15,
      order: 5,
      platform: 9,
      request: 4,
      'request-core': 7,
      session: 15,
      store: 5,
    });

    // ② 余量：索引 ≤ 50%（改造前这一格是 8192B 贴线、余量 0 字节）。
    const indexBytes = byteLength(index);
    expect(
      indexBytes,
      '默认调用的模块索引必须 ≤ 50%×' + CODE_TURN_TOOL_MAX_RESULT_BYTES,
    ).toBeLessThanOrEqual(CODE_TURN_TOOL_MAX_RESULT_BYTES * INDEX_HEADROOM);

    // ③ 反向断言：索引里出现的 service 名必须远少于 totalCount。
    //    只靠字节上限一条，随便削减字段、把 68 条硬塞进索引也能通过 —— 那仍是一次性全量灌注。
    const namesInIndex = new Set(entries.flatMap((entry) => entry.sample));
    expect(namesInIndex.size, '索引里出现的 service 名去重数').toBeLessThanOrEqual(15);
    expect(namesInIndex.size).toBeLessThan(services.length / 4);
    for (const entry of entries) {
      expect(entry, entry.module + ' 索引不得铺开条目').not.toHaveProperty('services');
    }
    // 索引必须自己说清下一步怎么下钻（模型不读源码，只在工具输出里找路）。
    expect(String(index.nextStep ?? '')).toContain('module');

    // ④ 下钻：该模块全量，字节 ≤ 70%，并钉住实测字节（±20%）—— 涨得没理由就红。
    // 基线对应**含 module / moduleCount / note 的当前形状**：改动这三个字段（增删改名、改文案长度）
    // 要让下钻字节跟着动，就必须同步改这里的基线 —— 否则下一个人会以为基线是随手写的数字。
    const PINNED_BYTES: Record<string, number> = {
      auth: 938,
      merchant: 2285,
      order: 772,
      platform: 1279,
      request: 571,
      'request-core': 919,
      session: 1700,
      store: 750,
    };
    const drilledLabels: string[] = [];
    for (const module of modules) {
      const payload = await runTool('list_services', { module });
      expect(payload.ok, module).toBe(true);
      const items = payload.services as Array<{ name: string; kind: string; params: string[] }>;
      expect(items.length, module + ' 必须是该模块全量').toBe(counts[module]);
      expect(payload.count, module + ' count 与条目数一致').toBe(items.length);

      const bytes = byteLength(payload);
      expect(bytes, module + ' 下钻输出必须 ≤ 70%×上限').toBeLessThanOrEqual(
        CODE_TURN_TOOL_MAX_RESULT_BYTES * TOOL_HEADROOM,
      );
      const pinned = PINNED_BYTES[module];
      expect(pinned, module + ' 必须有实测字节基线').toBeDefined();
      expect(bytes, module + ' 实测字节（基线 ' + String(pinned) + 'B，允许 ±20%）')
        .toBeGreaterThanOrEqual(Math.floor(pinned! * 0.8));
      expect(bytes, module + ' 实测字节（基线 ' + String(pinned) + 'B，允许 ±20%）')
        .toBeLessThanOrEqual(Math.ceil(pinned! * 1.2));
      drilledLabels.push(...items.map((item) => module + '.' + item.name));
    }
    // ⑤ 分页不丢条目：8 次下钻的并集 = 全量。
    expect(new Set(drilledLabels).size).toBe(services.length);

    // ⑥ query / kind 过滤保留，可与 module 组合；非法取值给中文可读错误。
    const valueOnly = await runTool('list_services', { kind: 'value' });
    expect(valueOnly.ok).toBe(true);
    expect(valueOnly.count).toBe(services.filter((service) => service.kind === 'value').length);

    const orderScoped = await runTool('list_services', { module: 'order', query: 'or' });
    expect(orderScoped.ok).toBe(true);
    const orderItems = orderScoped.services as Array<{ name: string }>;
    expect(orderItems.length).toBeGreaterThan(0);
    expect(orderItems.length).toBeLessThanOrEqual(counts['order']!);
    for (const item of orderItems) expect(item.name.toLowerCase()).toContain('or');

    const badKind = await runTool('list_services', { kind: 'no-such-kind' });
    expect(badKind.ok).toBe(false);
    expectCjkMessage('list_services(kind)', badKind);
  });

  it('E12 正向不变式（量在裁剪**之前**）：7 工具全部合法调用 ≤ 70%×上限，超了就是「该工具需要分页或裁剪」', () => {
    // ① 原始 payload 构造器必须 7 个一个不少（新增工具忘了填 → 直接红）。
    expect([...CODE_TURN_RAW_PAYLOAD_NAMES].sort()).toEqual([...CODE_TURN_TOOL_NAMES].sort());

    const calls = legalCallMatrix();
    expect(calls.length).toBeGreaterThan(60);

    // ② 量的是 `buildRawToolPayload`（也就是 clipped 的**入参**），不是 execute 的返回值。
    //    只量返回值是恒真式：撑爆后返回体会被换成 {ok,truncated,note,text}，字节反而更小，
    //    「≤ 上限」照样通过，而结构化字段已经全没了（H8 事故形态）。
    const ceiling = CODE_TURN_TOOL_MAX_RESULT_BYTES * TOOL_HEADROOM;
    for (const { name, args } of calls) {
      const bytes = byteLength(buildRawToolPayload(name, args));
      expect(
        bytes,
        name + '(' + JSON.stringify(args) + ') 的原始 payload 是 ' + bytes + 'B，超过 70%×'
        + CODE_TURN_TOOL_MAX_RESULT_BYTES + '=' + ceiling + 'B —— 该工具需要分页或裁剪'
        + '（别调高上限，那只是把地雷往后挪）',
      ).toBeLessThanOrEqual(ceiling);
    }

    // ③ 基线与「其余 6 个工具行为不变」：默认调用的字节数钉住（±20%）。
    //    谁给某个工具的返回体加字段，这里就会红 —— 不是「反正没超上限」就放过。
    //    基线对应**当前返回体形状**：改字段（增删改名、改 note 文案）要同步改基线。
    const DEFAULT_BYTES: Record<string, number> = {
      list_components: 1466,
      list_services: 1022, // H8：模块索引（改造前这一格是 8192B 贴线）
      get_backend_routes: 4339, // 7 个工具里最大的一格，约 53%
      get_store_shape: 418,
      list_data_paths: 551,
    };
    for (const [name, pinned] of Object.entries(DEFAULT_BYTES)) {
      const bytes = byteLength(buildRawToolPayload(name as CodeTurnToolName, {}));
      expect(bytes, name + ' 默认输出字节（基线 ' + pinned + 'B，允许 ±20%）')
        .toBeGreaterThanOrEqual(Math.floor(pinned * 0.8));
      expect(bytes, name + ' 默认输出字节（基线 ' + pinned + 'B，允许 ±20%）')
        .toBeLessThanOrEqual(Math.ceil(pinned * 1.2));
    }
  });

  it('E13 裁剪器不该被用到：真实快照下任何合法调用都不触发裁剪，响应仍是结构化字段', async () => {
    for (const { name, args } of legalCallMatrix()) {
      const label = name + '(' + JSON.stringify(args) + ')';
      const payload = await runTool(name, args);
      // ① 不得走裁剪分支（「裁剪器工作正常」不等于「我们还不需要裁剪器」）。
      expect(payload.truncated, label + ' 不得触发裁剪').not.toBe(true);
      // ② 不得退化成原文片段（{ok,truncated,note,text}）。
      expect(Object.keys(payload), label + ' 不得退化成纯文本').not.toContain('text');
      // ③ 结构化字段必须在：这才是模型能用的东西。
      if (payload.ok === true) {
        const keys = STRUCTURED_KEYS[name];
        expect(
          keys.some((key) => Object.prototype.hasOwnProperty.call(payload, key)),
          label + ' 必须带结构化字段（' + keys.join(' / ') + '）',
        ).toBe(true);
      }
    }
  });
});

describe('code-turn 诊断捕获（H11）：默认零 IO，启用后才有模型原文证据', () => {
  /**
   * 请求级 id：既有的 `post()` 固定发 `X-Request-Id: req_code_turn_0123456789ab`，
   * 捕获文件名用的是这个**上下文** id（不是 body 里的业务 requestId）。
   */
  const CAPTURE_REQUEST_ID = 'req_code_turn_0123456789ab';

  /** 陷阱 fs：任何一次调用都记一笔并抛错 —— 用来证明「未启用时连 stat 都没发生」。 */
  function trapFs(): { fs: CodeTurnCaptureFs; calls: string[] } {
    const calls: string[] = [];
    const touch = (name: string) => () => {
      calls.push(name);
      throw new Error('未启用时不得触碰 fs：' + name);
    };
    const fs: CodeTurnCaptureFs = {
      constants: { W_OK: 2 },
      existsSync: touch('existsSync'),
      statSync: touch('statSync'),
      accessSync: touch('accessSync'),
      realpathSync: touch('realpathSync'),
      writeFileSync: touch('writeFileSync'),
    } as unknown as CodeTurnCaptureFs;
    return { fs, calls };
  }

  it('C20 未设环境变量：捕获模块零 IO（不 stat / 不 mkdir / 不建流），服务端零写入性质不变', () => {
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

    // ① 环境变量没设 → null，且陷阱 fs 一次都没被碰。
    const empty = trapFs();
    expect(resolveCodeTurnCaptureTarget({ env: {}, fs: empty.fs, repoRoot })).toBeNull();
    expect(empty.calls).toEqual([]);

    // ② 空串/纯空白同样视为未启用（防止 shell 里 `VAR=` 意外打开文件写入）。
    for (const value of ['', '   ']) {
      const blank = trapFs();
      expect(resolveCodeTurnCaptureTarget({ env: { [CODE_TURN_CAPTURE_ENV]: value }, fs: blank.fs, repoRoot }))
        .toBeNull();
      expect(blank.calls).toEqual([]);
    }

    // ③ 真实进程环境里没设时，服务构造期解析出来的也是 null。
    if (process.env[CODE_TURN_CAPTURE_ENV] === undefined) {
      expect(resolveCodeTurnCaptureTarget()).toBeNull();
    }

    // ④ target 为 null 时不产生任何捕获句柄（调用方据此完全不碰 fs）。
    expect(openCodeTurnCapture(null, { requestId: REQUEST_ID, turn: 1 })).toBeNull();
  });

  it('C21 危险的捕获目录一律拒绝：仓库内 / templates / miniprogram / 不存在 / 不可写', () => {
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
    const live = fileURLToPath(new URL('../src/agent/frontend-reconstruct/', import.meta.url));

    // ① 仓库内（真实存在的目录）：拒绝，并说明只能写仓库外。
    expect(() => resolveCodeTurnCaptureTarget({ env: { [CODE_TURN_CAPTURE_ENV]: live }, repoRoot }))
      .toThrow(AgentConfigurationError);
    expect(() => resolveCodeTurnCaptureTarget({ env: { [CODE_TURN_CAPTURE_ENV]: repoRoot }, repoRoot }))
      .toThrow(/不允许落在仓库内/);

    const tempRoot = mkdtempSync(join(tmpdir(), 'code-turn-capture-guard-'));
    try {
      // ② templates/ 与 miniprogram/ 段（即使不在仓库内）也拒绝。
      for (const banned of ['templates', 'miniprogram']) {
        const dir = join(tempRoot, banned, 'capture');
        mkdirSync(dir, { recursive: true });
        expect(
          () => resolveCodeTurnCaptureTarget({ env: { [CODE_TURN_CAPTURE_ENV]: dir }, repoRoot }),
          banned,
        ).toThrow(new RegExp('不允许落在 ' + banned));
      }

      // ③ 不存在的目录：拒绝，且**绝不自动创建**（否则等于在用户机器上乱建目录）。
      const missing = join(tempRoot, 'not-created-yet');
      expect(() => resolveCodeTurnCaptureTarget({ env: { [CODE_TURN_CAPTURE_ENV]: missing }, repoRoot }))
        .toThrow(/目录不存在/);
      expect(existsSync(missing), '不得自动创建目录').toBe(false);

      // ④ 指向文件而不是目录：拒绝。
      const file = join(tempRoot, 'capture.ndjson');
      writeFileSync(file, '');
      expect(() => resolveCodeTurnCaptureTarget({ env: { [CODE_TURN_CAPTURE_ENV]: file }, repoRoot }))
        .toThrow(/不是目录/);

      // ⑤ 相对路径：拒绝（否则解析基准随 cwd 漂移，证据会落到想不到的地方）。
      expect(() => resolveCodeTurnCaptureTarget({ env: { [CODE_TURN_CAPTURE_ENV]: 'capture-out' }, repoRoot }))
        .toThrow(/必须是绝对路径/);

      // ⑥ 通过校验的目录：返回校验后的目标（真实存在的 temp 目录）。
      const ok = resolveCodeTurnCaptureTarget({ env: { [CODE_TURN_CAPTURE_ENV]: tempRoot }, repoRoot });
      expect(ok).not.toBeNull();
      expect(ok!.dir.length).toBeGreaterThan(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('C22 启用后每轮写 NDJSON：模型输入/输出原文、工具调用序列、issues 文案、图片只留指纹，wire 仍是 7 键', async () => {
    const captureDir = mkdtempSync(join(tmpdir(), 'code-turn-capture-'));
    const previous = process.env[CODE_TURN_CAPTURE_ENV];
    process.env[CODE_TURN_CAPTURE_ENV] = captureDir;
    try {
      const seen: CapturedCall[] = [];
      const app = await createApp(stubModel([
        {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'call_1', name: 'get_component_contract', argumentsText: JSON.stringify({ id: 'cart-bar' }) }],
          },
          finishReason: 'tool_calls',
          model: 'stub-code-edit',
          latencyMs: 1,
        },
        completion(jsonText(legalProposal())),
      ], seen));

      const response = await post(app, validRequest());
      expect(response.status).toBe(200);
      expect(seen).toHaveLength(2);

      // ① wire 不变：仍是那 7 个键，且没有把 messages 塞进响应。
      expect(Object.keys(response.body).sort()).toEqual([
        'contractVersion', 'meta', 'outcome', 'proposal', 'requestId', 'trace', 'turn',
      ]);
      expect(jsonText(response.body)).not.toContain('"messages"');

      // ② 一次 code-turn 一个文件：<上下文 requestId>-turn-<n>.ndjson。
      const file = join(captureDir, captureFileName(CAPTURE_REQUEST_ID, 1));
      expect(existsSync(file), '应当落下证据文件：' + file).toBe(true);
      const text = readFileSync(file, 'utf8');

      // ③ 绝不写图片 base64（硬保证，不是「模型输出里应该没有图」）。
      expect(text).not.toContain('base64,');
      expect(text).not.toContain(PNG_BASE64.slice(0, 64));

      const events = text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events.map((event) => event.event)).toEqual([
        'capture_start', 'model_call', 'model_call', 'run_end', 'wire',
      ]);

      // ④ 模型**输入**证据：系统提示只有指纹、用户正文在、issues 文案是模型实际读到的那几行、图片只留指纹。
      const start = events[0]!;
      // 业务 requestId（body 里那个）与文件名用的请求级 id 都在，才便于和桌面 replay/ 对齐。
      expect(String(start.codeRequestId)).toBe(REQUEST_ID);
      expect(String(start.requestId)).toBe(CAPTURE_REQUEST_ID);
      expect(String(start.systemPromptSha256)).toMatch(/^[0-9a-f]{64}$/);
      expect(Number(start.systemPromptChars)).toBeGreaterThan(0);
      expect(String(start.userText)).toContain('hero 改竖向渐变');
      expect(String(start.userText)).not.toContain('data:image');
      const issues = start.issues as string[];
      expect(issues.length).toBe(1);
      expect(issues[0]).toMatch(/^- \[CODE_EDIT_FORBIDDEN_CONTENT\]/);
      expect(issues[0]).toContain('期望：');
      const digest = start.imageDigest as { sha256: string; mediaType: string; bytes: number };
      expect(digest.mediaType).toBe('image/png');
      expect(digest.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(digest.bytes).toBe(Buffer.from(PNG_BASE64, 'base64').length);

      // ⑤ 模型**输出**证据：每轮的 attempt/finishReason/truncated/degraded/usage/contentChars + 原文 + 工具序列。
      const first = events[1]!;
      expect(first.step).toBe(1);
      expect(first.attempt).toBe(1);
      expect(first.finishReason).toBe('tool_calls');
      expect(first.truncated).toBe(false);
      expect(first.degraded).toBe(false);
      expect(first.contentChars).toBe(0);
      expect(typeof first.usage).toBe('object');
      const calls = first.toolCalls as Array<{ name: string; argsSha256: string; argsChars: number }>;
      expect(calls.map((call) => call.name)).toEqual(['get_component_contract']);
      expect(calls[0]!.argsSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(calls[0]!.argsChars).toBe(JSON.stringify({ id: 'cart-bar' }).length);

      const second = events[2]!;
      expect(second.step).toBe(2);
      expect(second.finishReason).toBe('stop');
      // 模型原文逐字落盘（去掉围栏前的完整正文；与桌面 replay 的提案字节可对齐）。
      expect(String(second.content)).toBe(jsonText(legalProposal()));
      expect(second.contentChars).toBe(jsonText(legalProposal()).length);
      expect((second.toolCalls as unknown[]).length).toBe(0);

      // ⑥ 运行级证据 + wire 摘要（不重复落响应正文）。
      const end = events[3]!;
      expect(end.stopReason).toBe('final_answer');
      expect(end.modelCalls).toBe(2);
      expect(end.toolCallCount).toBe(1);
      expect(end.toolNames).toEqual(['get_component_contract']);
      const wire = events[4]!;
      expect(wire.outcome).toBe('proposal');
      expect(Number(wire.operations)).toBe((legalProposal().operations as unknown[]).length);
      expect(Number(wire.payloadBytes)).toBeGreaterThan(0);

      // ⑦ 文件权限尽力而为 0o600（Windows 上 ACL 不走 POSIX mode，跳过）。
      if (process.platform !== 'win32') {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
    } finally {
      if (previous === undefined) delete process.env[CODE_TURN_CAPTURE_ENV];
      else process.env[CODE_TURN_CAPTURE_ENV] = previous;
      rmSync(captureDir, { recursive: true, force: true });
    }
  });

  it('C23 失败也留证据：模型不可用时 NDJSON 里有一行 failure（否则「失败时没证据」）', async () => {
    const captureDir = mkdtempSync(join(tmpdir(), 'code-turn-capture-fail-'));
    const previous = process.env[CODE_TURN_CAPTURE_ENV];
    process.env[CODE_TURN_CAPTURE_ENV] = captureDir;
    try {
      const app = await createApp(stubModel([
        new AgentModelError('DEEPSEEK_UNAVAILABLE', '上游不可用', { retryable: true }),
        new AgentModelError('DEEPSEEK_UNAVAILABLE', '上游不可用', { retryable: true }),
      ]));
      const response = await post(app, validRequest());
      expect(response.status).toBe(502);
      expect(response.body.code).toBe(CODE_TURN_ERROR_CODES.modelUnavailable);

      const file = join(captureDir, captureFileName(CAPTURE_REQUEST_ID, 1));
      expect(existsSync(file)).toBe(true);
      const events = readFileSync(file, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const failure = events.find((event) => event.event === 'failure');
      expect(failure, '失败必须留证据').toBeDefined();
      // 证据里记的是**上游真实原因**（DEEPSEEK_*），wire 上才是映射后的 CODE_TURN_*：
      // 两层都保留，才既有可对齐的码，又有可排查的原因。
      expect(String(failure!.code)).toBe('DEEPSEEK_UNAVAILABLE');
      expect(String(failure!.message).length).toBeGreaterThan(0);
      // 失败路径也不许把图片写进证据。
      expect(readFileSync(file, 'utf8')).not.toContain('base64,');
    } finally {
      if (previous === undefined) delete process.env[CODE_TURN_CAPTURE_ENV];
      else process.env[CODE_TURN_CAPTURE_ENV] = previous;
      rmSync(captureDir, { recursive: true, force: true });
    }
  });

  it('C25 attempt 不是写死的 1：模型重试过的轮次记为 attempt=2（否则这一列等于假数据）', async () => {
    const captureDir = mkdtempSync(join(tmpdir(), 'code-turn-capture-retry-'));
    const previous = process.env[CODE_TURN_CAPTURE_ENV];
    process.env[CODE_TURN_CAPTURE_ENV] = captureDir;
    try {
      const app = await createApp(stubModel([
        // 第 1 轮第 1 次：可重试的模型错误 → runtime 退避后重试同一 step。
        new AgentModelError('DEEPSEEK_UNAVAILABLE', '上游抖动', { retryable: true }),
        {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'call_1', name: 'list_components', argumentsText: '{}' }],
          },
          finishReason: 'tool_calls',
          model: 'stub-code-edit',
          latencyMs: 1,
        },
        completion(jsonText(legalProposal())),
      ]));
      const response = await post(app, validRequest());
      expect(response.status).toBe(200);

      const file = join(captureDir, captureFileName(CAPTURE_REQUEST_ID, 1));
      const events = readFileSync(file, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const calls = events.filter((event) => event.event === 'model_call');
      expect(calls.map((event) => [event.step, event.attempt])).toEqual([[1, 2], [2, 1]]);
    } finally {
      if (previous === undefined) delete process.env[CODE_TURN_CAPTURE_ENV];
      else process.env[CODE_TURN_CAPTURE_ENV] = previous;
      rmSync(captureDir, { recursive: true, force: true });
    }
  });

  it('C24 「绝不写 base64」是执行点而不是假设：任何 data URL 字符串都被换成指纹占位并截断', () => {
    const dataUrl = `data:image/png;base64,${PNG_BASE64}`;
    const replaced = replaceImageDataUrls(`前面的话 ${dataUrl} 后面的话`);
    expect(replaced).not.toContain('base64,');
    expect(replaced).toContain('<imageDigest:sha256:');
    expect(replaced).toContain('前面的话');
    expect(replaced).toContain('后面的话');

    // 同一张图两次替换得到同一指纹（可与桌面按字节对齐）。
    const fingerprintOf = (value: string): string => /<imageDigest:sha256:[0-9a-f]+/.exec(value)?.[0] ?? '';
    expect(fingerprintOf(replaceImageDataUrls(`x${dataUrl}y`))).toBe(fingerprintOf(replaced));

    // 超长文本按上限截断，并明确标注已截断（不静默留下半截）。
    const huge = 'a'.repeat(CODE_TURN_CAPTURE_MAX_TEXT_CHARS + 1_000);
    const capped = replaceImageDataUrls(huge);
    expect(capped.length).toBeLessThan(huge.length);
    expect(capped).toContain('[capture 已按上限截断]');

    // issues 行提取：只取模型实际读到的那几行（不是宿主的原始 code/path）。
    const lines = issueLinesOf(['随便一句', '- [CODE_EDIT_PATH_FORBIDDEN] index.json：期望：…；实际：…', '- 不是 issue'].join('\n'));
    expect(lines).toEqual(['- [CODE_EDIT_PATH_FORBIDDEN] index.json：期望：…；实际：…']);

    // 用户消息取文本片段（图片部分永不进文本）。
    const text = userMessageText([
      { type: 'text', text: '第一段' },
      { type: 'image_url', imageUrl: { url: dataUrl } },
      { type: 'text', text: '第二段' },
    ] as never);
    expect(text).toBe('第一段\n第二段');
    expect(text).not.toContain('base64');
  });
});
