/**
 * 持久化用户模型配额（真实 MySQL，跨实例共享）。
 *
 * 设计要点：
 * 1. **不是进程内 Map、不是单机文件**：计数落在 `model_usage_counters`，
 *    两个应用实例共享同一数据库时看到同一份用量；重启不丢。
 * 2. **请求次数 / 图片次数用数据库原子预检**：`UPDATE ... WHERE 计数 + 增量 <= 上限`
 *    由 MySQL 行锁串行化，两个实例同时抢同一行也不会越过上限。
 * 3. **Token 只在上游真实返回后累计**；上游没返回 usage 时列保持 NULL（未知），
 *    绝不估算。
 * 4. **主体键是 userId，不是 sessionId**：新建会话不会清零累计用量；
 *    无法归属用户（桌面会话/匿名回环）时落到单一 `anonymous` 桶，同样不会因换会话清零。
 *
 * 配额未启用（默认）时仍然记账，但不拦截；管理 API 会如实返回 `enforced: false`，
 * 不会把「未启用」说成「限额已生效」。
 */

import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { MODEL_GATEWAY_ERROR_CODES, ModelGatewayError, type ModelTokenUsage } from './model-gateway.types';

export interface ModelQuotaLimits {
  /** 是否真正拦截（false = 只记账，不限额）。 */
  enforced: boolean;
  maxRequests: number | null;
  maxImages: number | null;
  maxTokens: number | null;
}

export interface ModelUsageSnapshot {
  subjectKey: string;
  periodKey: string;
  requestCount: number;
  imageCount: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  updatedAt: Date | null;
}

export interface ModelUsagePage {
  items: ModelUsageSnapshot[];
  page: number;
  pageSize: number;
  total: number;
}

/** 统计周期：UTC 自然日。 */
export function currentPeriodKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function readOptionalPositiveInt(env: NodeJS.ProcessEnv, key: string): number | null {
  const raw = env[key];
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.floor(parsed);
}

/**
 * 读取配额配置。
 *
 * `MODEL_QUOTA_ENABLED` 只有显式为 `true` 才拦截；其余一律只记账。
 * 未配置任何上限时同样不拦截。
 */
export function readModelQuotaLimits(env: NodeJS.ProcessEnv = process.env): ModelQuotaLimits {
  const enabled = String(env.MODEL_QUOTA_ENABLED ?? '').trim().toLowerCase() === 'true';
  const maxRequests = readOptionalPositiveInt(env, 'MODEL_QUOTA_REQUESTS_PER_DAY');
  const maxImages = readOptionalPositiveInt(env, 'MODEL_QUOTA_IMAGES_PER_DAY');
  const maxTokens = readOptionalPositiveInt(env, 'MODEL_QUOTA_TOKENS_PER_DAY');
  const hasAnyLimit = maxRequests !== null || maxImages !== null || maxTokens !== null;
  return {
    enforced: enabled && hasAnyLimit,
    maxRequests,
    maxImages,
    maxTokens,
  };
}

@Injectable()
export class ModelQuotaService {
  private readonly logger = new Logger('ModelQuota');

  constructor(private readonly prisma: PrismaService) {}

  limits(): ModelQuotaLimits {
    return readModelQuotaLimits(process.env);
  }

  /**
   * 原子预检 + 预留：成功则本次请求/图片已计入用量；超限则抛出稳定错误码，
   * **调用方必须在发上游请求之前调用**。
   */
  async reserve(input: { subjectKey: string; requests: number; images: number }): Promise<void> {
    const limits = this.limits();
    const periodKey = currentPeriodKey();
    const requests = Math.max(0, Math.floor(input.requests));
    const images = Math.max(0, Math.floor(input.images));

    try {
      await this.ensureRow(input.subjectKey, periodKey);
    } catch (error) {
      return this.handleStorageFailure(error, limits);
    }

    if (!limits.enforced) {
      try {
        await this.prisma.$executeRawUnsafe(
          'UPDATE `model_usage_counters` SET `request_count` = `request_count` + ?,' +
            ' `image_count` = `image_count` + ?, `updated_at` = ?' +
            ' WHERE `subject_key` = ? AND `period_key` = ?',
          requests,
          images,
          new Date(),
          input.subjectKey,
          periodKey,
        );
      } catch (error) {
        // 未启用限额时记账失败不阻断模型调用，但必须留下可观测日志。
        this.logger.warn(`quota accounting skipped: ${describe(error)}`);
      }
      return;
    }

    const conditions: string[] = [];
    const params: unknown[] = [requests, images, new Date(), input.subjectKey, periodKey];
    if (limits.maxRequests !== null) {
      conditions.push('`request_count` + ? <= ?');
      params.push(requests, limits.maxRequests);
    }
    if (limits.maxImages !== null) {
      conditions.push('`image_count` + ? <= ?');
      params.push(images, limits.maxImages);
    }
    if (limits.maxTokens !== null) {
      conditions.push('(`total_tokens` IS NULL OR `total_tokens` < ?)');
      params.push(limits.maxTokens);
    }

    let affected = 0;
    try {
      affected = await this.prisma.$executeRawUnsafe(
        'UPDATE `model_usage_counters` SET `request_count` = `request_count` + ?,' +
          ' `image_count` = `image_count` + ?, `updated_at` = ?' +
          ' WHERE `subject_key` = ? AND `period_key` = ?' +
          (conditions.length > 0 ? ' AND ' + conditions.join(' AND ') : ''),
        ...params,
      );
    } catch (error) {
      // 限额生效时无法确认余量 → 失败关闭，绝不静默放行。
      throw new ModelGatewayError(
        MODEL_GATEWAY_ERROR_CODES.quotaUnavailable,
        '模型配额暂时不可用，请稍后重试。',
        { reason: 'storage' },
      );
    }

    if (affected >= 1) return;

    const usage = await this.readUsage(input.subjectKey, periodKey);
    const limit = resolveExceededLimit(limits, usage, requests, images);
    throw new ModelGatewayError(
      MODEL_GATEWAY_ERROR_CODES.quotaExceeded,
      '模型调用次数已达上限，请稍后再试。',
      {
        limit,
        maxRequests: limits.maxRequests,
        maxImages: limits.maxImages,
        maxTokens: limits.maxTokens,
        requestCount: usage?.requestCount ?? null,
        imageCount: usage?.imageCount ?? null,
        totalTokens: usage?.totalTokens ?? null,
      },
    );
  }

  /** 上游真实返回 usage 后累计；没有 usage 时调用方不要调用本方法。 */
  async accumulateTokens(input: { subjectKey: string; usage: ModelTokenUsage }): Promise<void> {
    const periodKey = currentPeriodKey();
    try {
      await this.prisma.$executeRawUnsafe(
        'UPDATE `model_usage_counters` SET' +
          ' `prompt_tokens` = COALESCE(`prompt_tokens`, 0) + ?,' +
          ' `completion_tokens` = COALESCE(`completion_tokens`, 0) + ?,' +
          ' `total_tokens` = COALESCE(`total_tokens`, 0) + ?,' +
          ' `updated_at` = ?' +
          ' WHERE `subject_key` = ? AND `period_key` = ?',
        input.usage.promptTokens,
        input.usage.completionTokens,
        input.usage.totalTokens,
        new Date(),
        input.subjectKey,
        periodKey,
      );
    } catch (error) {
      this.logger.warn(`token accounting skipped: ${describe(error)}`);
    }
  }

  async readUsage(subjectKey: string, periodKey: string = currentPeriodKey()): Promise<ModelUsageSnapshot | null> {
    const rows = (await this.prisma.$queryRawUnsafe(
      'SELECT `subject_key`,`period_key`,`request_count`,`image_count`,' +
        '`prompt_tokens`,`completion_tokens`,`total_tokens`,`updated_at`' +
        ' FROM `model_usage_counters` WHERE `subject_key` = ? AND `period_key` = ?',
      subjectKey,
      periodKey,
    )) as Array<Record<string, unknown>>;
    const row = rows[0];
    return row ? toSnapshot(row) : null;
  }

  /** 管理端：有界分页列出用量（只暴露 subjectKey，不暴露 openId / session）。 */
  async listUsage(page: number, pageSize: number, periodKey: string = currentPeriodKey()): Promise<ModelUsagePage> {
    const offset = (page - 1) * pageSize;
    const rows = (await this.prisma.$queryRawUnsafe(
      'SELECT `subject_key`,`period_key`,`request_count`,`image_count`,' +
        '`prompt_tokens`,`completion_tokens`,`total_tokens`,`updated_at`' +
        ' FROM `model_usage_counters` WHERE `period_key` = ?' +
        ' ORDER BY `request_count` DESC, `subject_key` ASC LIMIT ? OFFSET ?',
      periodKey,
      pageSize,
      offset,
    )) as Array<Record<string, unknown>>;
    const countRows = (await this.prisma.$queryRawUnsafe(
      'SELECT COUNT(*) AS total FROM `model_usage_counters` WHERE `period_key` = ?',
      periodKey,
    )) as Array<Record<string, unknown>>;
    return {
      items: rows.map(toSnapshot),
      page,
      pageSize,
      total: toNumber(countRows[0]?.total) ?? 0,
    };
  }

  private async ensureRow(subjectKey: string, periodKey: string): Promise<void> {
    const now = new Date();
    await this.prisma.$executeRawUnsafe(
      'INSERT INTO `model_usage_counters`' +
        ' (`subject_key`,`period_key`,`request_count`,`image_count`,' +
        '`prompt_tokens`,`completion_tokens`,`total_tokens`,`created_at`,`updated_at`)' +
        ' VALUES (?,?,0,0,NULL,NULL,NULL,?,?)' +
        ' ON DUPLICATE KEY UPDATE `updated_at` = VALUES(`updated_at`)',
      subjectKey,
      periodKey,
      now,
      now,
    );
  }

  private handleStorageFailure(error: unknown, limits: ModelQuotaLimits): void {
    if (limits.enforced) {
      throw new ModelGatewayError(
        MODEL_GATEWAY_ERROR_CODES.quotaUnavailable,
        '模型配额暂时不可用，请稍后重试。',
        { reason: 'storage' },
      );
    }
    this.logger.warn(`quota row unavailable, accounting skipped: ${describe(error)}`);
  }
}

function resolveExceededLimit(
  limits: ModelQuotaLimits,
  usage: ModelUsageSnapshot | null,
  requests: number,
  images: number,
): string {
  if (limits.maxRequests !== null && (usage?.requestCount ?? 0) + requests > limits.maxRequests) return 'requests';
  if (limits.maxImages !== null && (usage?.imageCount ?? 0) + images > limits.maxImages) return 'images';
  if (limits.maxTokens !== null && (usage?.totalTokens ?? 0) >= limits.maxTokens) return 'tokens';
  return 'unknown';
}

function toSnapshot(row: Record<string, unknown>): ModelUsageSnapshot {
  return {
    subjectKey: String(row.subject_key),
    periodKey: String(row.period_key),
    requestCount: toNumber(row.request_count) ?? 0,
    imageCount: toNumber(row.image_count) ?? 0,
    promptTokens: toNullableNumber(row.prompt_tokens),
    completionTokens: toNullableNumber(row.completion_tokens),
    totalTokens: toNullableNumber(row.total_tokens),
    updatedAt: row.updated_at instanceof Date ? row.updated_at : row.updated_at ? new Date(String(row.updated_at)) : null,
  };
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toNullableNumber(value: unknown): number | null {
  return toNumber(value);
}

/** 只保留错误类型与首行，绝不打印连接串或凭据。 */
function describe(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? 'Error';
  const message = String((error as { message?: string } | null)?.message ?? '').split('\n')[0] ?? '';
  return `${name}: ${message.slice(0, 120)}`;
}
