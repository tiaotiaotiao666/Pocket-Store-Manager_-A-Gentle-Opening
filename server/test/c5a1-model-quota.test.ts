import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelGateway } from '../src/model-gateway/model-gateway.service';
import { MODEL_GATEWAY_ERROR_CODES } from '../src/model-gateway/model-gateway.types';
import { runWithModelRequestContext } from '../src/model-gateway/model-request-context';
import { ModelQuotaService, readModelQuotaLimits } from '../src/model-gateway/model-quota.service';
import type { PrismaService } from '../src/database/prisma.service';
import type { ModelCallLogRepository } from '../src/model-gateway/model-call-log.repository';
import type { ModelCallLogEntry } from '../src/model-gateway/model-gateway.types';

/**
 * C5-A1：持久化配额语义测试。
 *
 * 重要说明（不要误读成真实数据库证据）：
 * 这里的 `FakeQuotaDb` 是一个**内存替身**，只按 `ModelQuotaService` 实际发出的 SQL
 * 语义（INSERT ... ON DUPLICATE KEY / 条件 UPDATE / SELECT）执行，并且「检查 + 递增」
 * 在同一同步步骤里完成（等价于 MySQL 行锁串行化）。
 * 它证明的是**代码的配额语义与原子性写法**，不是「真实 MySQL 跨实例」证据；
 * 真实双实例 + 真实 MySQL 的验证在本机没有数据库，属于 BLOCKED（见交接文档）。
 */

interface Row {
  subject_key: string;
  period_key: string;
  request_count: number;
  image_count: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  created_at: Date;
  updated_at: Date;
}

class FakeQuotaDb {
  readonly rows = new Map<string, Row>();
  failNext = false;

  private key(subject: string, period: string): string {
    return `${subject}|${period}`;
  }

  async $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<number> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('storage down');
    }
    if (sql.startsWith('INSERT INTO `model_usage_counters`')) {
      const subject = String(params[0]);
      const period = String(params[1]);
      const now = params[2] as Date;
      const existing = this.rows.get(this.key(subject, period));
      if (existing) {
        existing.updated_at = params[3] as Date;
        return 0;
      }
      this.rows.set(this.key(subject, period), {
        subject_key: subject,
        period_key: period,
        request_count: 0,
        image_count: 0,
        prompt_tokens: null,
        completion_tokens: null,
        total_tokens: null,
        created_at: now,
        updated_at: params[3] as Date,
      });
      return 1;
    }

    if (sql.includes('COALESCE(`prompt_tokens`')) {
      const row = this.rows.get(this.key(String(params[4]), String(params[5])));
      if (!row) return 0;
      row.prompt_tokens = (row.prompt_tokens ?? 0) + Number(params[0]);
      row.completion_tokens = (row.completion_tokens ?? 0) + Number(params[1]);
      row.total_tokens = (row.total_tokens ?? 0) + Number(params[2]);
      row.updated_at = params[3] as Date;
      return 1;
    }

    if (sql.startsWith('UPDATE `model_usage_counters`')) {
      const requests = Number(params[0]);
      const images = Number(params[1]);
      const row = this.rows.get(this.key(String(params[3]), String(params[4])));
      if (!row) return 0;
      let index = 5;
      let allowed = true;
      if (sql.includes('`request_count` + ? <= ?')) {
        const increment = Number(params[index]);
        const max = Number(params[index + 1]);
        index += 2;
        if (row.request_count + increment > max) allowed = false;
      }
      if (sql.includes('`image_count` + ? <= ?')) {
        const increment = Number(params[index]);
        const max = Number(params[index + 1]);
        index += 2;
        if (row.image_count + increment > max) allowed = false;
      }
      if (sql.includes('`total_tokens` IS NULL OR `total_tokens` < ?')) {
        const max = Number(params[index]);
        index += 1;
        if (!(row.total_tokens === null || row.total_tokens < max)) allowed = false;
      }
      if (!allowed) return 0;
      row.request_count += requests;
      row.image_count += images;
      row.updated_at = params[2] as Date;
      return 1;
    }

    throw new Error(`unexpected execute sql: ${sql.slice(0, 40)}`);
  }

  async $queryRawUnsafe(sql: string, ...params: unknown[]): Promise<Array<Record<string, unknown>>> {
    if (sql.includes('COUNT(*)')) {
      const period = String(params[0]);
      const total = [...this.rows.values()].filter((row) => row.period_key === period).length;
      return [{ total }];
    }
    if (sql.includes('LIMIT')) {
      const period = String(params[0]);
      const limit = Number(params[1]);
      const offset = Number(params[2]);
      return [...this.rows.values()]
        .filter((row) => row.period_key === period)
        .sort((a, b) => b.request_count - a.request_count || a.subject_key.localeCompare(b.subject_key))
        .slice(offset, offset + limit)
        .map((row) => ({ ...row }));
    }
    const row = this.rows.get(this.key(String(params[0]), String(params[1])));
    return row ? [{ ...row }] : [];
  }
}

function createQuota(db: FakeQuotaDb): ModelQuotaService {
  return new ModelQuotaService(db as unknown as PrismaService);
}

async function expectQuotaError(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: { code?: string } | null = null;
  try {
    await promise;
  } catch (error) {
    caught = error as { code?: string };
  }
  expect(caught).not.toBeNull();
  expect(caught?.code).toBe(code);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('配额配置语义', () => {
  it('未显式启用时只记账、不拦截（不会把未启用说成限额生效）', () => {
    expect(readModelQuotaLimits({} as NodeJS.ProcessEnv)).toMatchObject({ enforced: false });
    expect(
      readModelQuotaLimits({ MODEL_QUOTA_REQUESTS_PER_DAY: '5' } as NodeJS.ProcessEnv),
    ).toMatchObject({ enforced: false, maxRequests: 5 });
    expect(
      readModelQuotaLimits({ MODEL_QUOTA_ENABLED: 'true' } as NodeJS.ProcessEnv),
    ).toMatchObject({ enforced: false });
    expect(
      readModelQuotaLimits({
        MODEL_QUOTA_ENABLED: 'true',
        MODEL_QUOTA_REQUESTS_PER_DAY: '5',
      } as NodeJS.ProcessEnv),
    ).toMatchObject({ enforced: true, maxRequests: 5 });
  });

  it('未启用时仍然记账，但不拦截', async () => {
    const db = new FakeQuotaDb();
    const quota = createQuota(db);
    await quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 });
    await quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 });
    const usage = await quota.readUsage('user:u1');
    expect(usage?.requestCount).toBe(2);
  });
});

describe('配额原子预检与超限', () => {
  it('超限抛稳定错误码 MODEL_QUOTA_EXCEEDED，且不会把计数加过头', async () => {
    vi.stubEnv('MODEL_QUOTA_ENABLED', 'true');
    vi.stubEnv('MODEL_QUOTA_REQUESTS_PER_DAY', '2');
    const db = new FakeQuotaDb();
    const quota = createQuota(db);

    await quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 });
    await quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 });
    await expectQuotaError(
      quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 }),
      MODEL_GATEWAY_ERROR_CODES.quotaExceeded,
    );

    const usage = await quota.readUsage('user:u1');
    expect(usage?.requestCount).toBe(2);
  });

  it('请求次数与图片次数是分开的两条口径', async () => {
    vi.stubEnv('MODEL_QUOTA_ENABLED', 'true');
    vi.stubEnv('MODEL_QUOTA_IMAGES_PER_DAY', '1');
    const db = new FakeQuotaDb();
    const quota = createQuota(db);

    await quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 1 });
    await expectQuotaError(
      quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 1 }),
      MODEL_GATEWAY_ERROR_CODES.quotaExceeded,
    );
    // 不带图的请求不受图片额度影响。
    await quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 });
    const usage = await quota.readUsage('user:u1');
    expect(usage).toMatchObject({ requestCount: 2, imageCount: 1 });
  });

  it('超限请求不会发送上游请求，也不会写台账', async () => {
    vi.stubEnv('MODEL_QUOTA_ENABLED', 'true');
    vi.stubEnv('MODEL_QUOTA_REQUESTS_PER_DAY', '1');
    const db = new FakeQuotaDb();
    const quota = createQuota(db);
    const entries: ModelCallLogEntry[] = [];
    const rawFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    const gateway = new ModelGateway(
      { append: async (entry: ModelCallLogEntry) => void entries.push(entry) } as unknown as ModelCallLogRepository,
      quota,
      rawFetch,
    );

    await gateway.request('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' });
    await expectQuotaError(
      gateway.request('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' }),
      MODEL_GATEWAY_ERROR_CODES.quotaExceeded,
    );

    expect(rawFetch).toHaveBeenCalledTimes(1);
    expect(entries).toHaveLength(1);
  });

  it('启用限额时存储不可用 → 失败关闭（MODEL_QUOTA_UNAVAILABLE）', async () => {
    vi.stubEnv('MODEL_QUOTA_ENABLED', 'true');
    vi.stubEnv('MODEL_QUOTA_REQUESTS_PER_DAY', '5');
    const db = new FakeQuotaDb();
    const quota = createQuota(db);
    db.failNext = true;
    await expectQuotaError(
      quota.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 }),
      MODEL_GATEWAY_ERROR_CODES.quotaUnavailable,
    );
  });
});

describe('跨实例 / 重启 / 会话语义（内存替身，非真实 MySQL）', () => {
  it('两个独立配额服务实例共享同一存储时，合计不会越过上限', async () => {
    vi.stubEnv('MODEL_QUOTA_ENABLED', 'true');
    vi.stubEnv('MODEL_QUOTA_REQUESTS_PER_DAY', '2');
    const db = new FakeQuotaDb();
    const instanceA = createQuota(db);
    const instanceB = createQuota(db);

    await instanceA.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 });
    await instanceB.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 });
    await expectQuotaError(
      instanceA.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 }),
      MODEL_GATEWAY_ERROR_CODES.quotaExceeded,
    );
    await expectQuotaError(
      instanceB.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 }),
      MODEL_GATEWAY_ERROR_CODES.quotaExceeded,
    );

    const usage = await instanceB.readUsage('user:u1');
    expect(usage?.requestCount).toBe(2);
  });

  it('并发预检（两个实例同时抢同一行）也不会越过上限', async () => {
    vi.stubEnv('MODEL_QUOTA_ENABLED', 'true');
    vi.stubEnv('MODEL_QUOTA_REQUESTS_PER_DAY', '1');
    const db = new FakeQuotaDb();
    const instanceA = createQuota(db);
    const instanceB = createQuota(db);

    const results = await Promise.allSettled([
      instanceA.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 }),
      instanceB.reserve({ subjectKey: 'user:u1', requests: 1, images: 0 }),
    ]);
    const fulfilled = results.filter((item) => item.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    const usage = await instanceA.readUsage('user:u1');
    expect(usage?.requestCount).toBe(1);
  });

  it('重启后（新建服务实例）使用量仍在', async () => {
    const db = new FakeQuotaDb();
    await createQuota(db).reserve({ subjectKey: 'user:u1', requests: 1, images: 2 });
    const restarted = createQuota(db);
    const usage = await restarted.readUsage('user:u1');
    expect(usage).toMatchObject({ requestCount: 1, imageCount: 2 });
  });

  it('新建会话不会清零累计使用量（主体键是 userId，不是 sessionId）', async () => {
    vi.stubEnv('MODEL_QUOTA_ENABLED', 'true');
    vi.stubEnv('MODEL_QUOTA_REQUESTS_PER_DAY', '1');
    const db = new FakeQuotaDb();
    const quota = createQuota(db);
    const entries: ModelCallLogEntry[] = [];
    const gateway = new ModelGateway(
      { append: async (entry: ModelCallLogEntry) => void entries.push(entry) } as unknown as ModelCallLogRepository,
      quota,
      async () => new Response('{}', { status: 200 }),
    );

    await runWithModelRequestContext(
      { requestId: 'r1', userId: 'u1', sessionId: 'session-old', route: '/api/v1/agent/turn' },
      () => gateway.request('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' }),
    );
    await expectQuotaError(
      runWithModelRequestContext(
        { requestId: 'r2', userId: 'u1', sessionId: 'session-new', route: '/api/v1/agent/turn' },
        () => gateway.request('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' }),
      ),
      MODEL_GATEWAY_ERROR_CODES.quotaExceeded,
    );
  });

  it('Token 只在上游真实返回 usage 后累计；上游没返回就保持未知', async () => {
    const db = new FakeQuotaDb();
    const quota = createQuota(db);
    const gateway = new ModelGateway(
      { append: async () => undefined } as unknown as ModelCallLogRepository,
      quota,
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }),
    );

    await gateway.request('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' });
    let usage = await quota.readUsage('anonymous');
    expect(usage?.totalTokens).toBeNull();

    const withUsage = new ModelGateway(
      { append: async () => undefined } as unknown as ModelCallLogRepository,
      quota,
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'ok' } }],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
          }),
          { status: 200 },
        ),
    );
    await withUsage.request('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' });
    usage = await quota.readUsage('anonymous');
    expect(usage).toMatchObject({ promptTokens: 3, completionTokens: 4, totalTokens: 7 });
  });
});
