/**
 * ModelCallLog 持久化仓库（真实 MySQL，原生 SQL）。
 *
 * 为什么用原生 SQL：
 * - 台账是热路径，需要稳定的单条 INSERT；
 * - 管理员查询需要聚合与时间范围筛选，原生 SQL 更直接；
 * - 与既有 CloudExportRepository 风格一致，不引入第二套查询风格。
 *
 * 字段白名单：写入与查询都只涉及台账表自身的列；
 * 表里**不存在** prompt / 图片字节 / Authorization / 上游响应正文列，
 * 因此无论查询怎么写都不可能把敏感内容读出来。
 */

import { Injectable } from '@nestjs/common';
import { createId } from '../common/ids';
import { PrismaService } from '../database/prisma.service';
import type { ModelCallLogEntry } from './model-gateway.types';

export interface ModelCallLogFilters {
  page: number;
  pageSize: number;
  from?: Date | null;
  to?: Date | null;
  provider?: string | null;
  model?: string | null;
  operation?: string | null;
  status?: string | null;
}

export interface ModelCallLogRow {
  id: string;
  requestId: string | null;
  userId: string | null;
  sessionId: string | null;
  operation: string;
  route: string;
  provider: string;
  model: string;
  status: string;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  imageCount: number;
  upstreamStatus: number | null;
  errorCode: string | null;
  createdAt: Date;
}

export interface ModelCallLogPage {
  items: ModelCallLogRow[];
  page: number;
  pageSize: number;
  total: number;
}

export interface ModelCallLogSummary {
  total: number;
  success: number;
  failed: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  imageCount: number;
}

const INSERT_SQL =
  'INSERT INTO `model_call_logs` ' +
  '(`id`,`request_id`,`user_id`,`session_id`,`operation`,`route`,`provider`,`model`,`status`,' +
  '`latency_ms`,`prompt_tokens`,`completion_tokens`,`total_tokens`,`image_count`,' +
  '`upstream_status`,`error_code`,`created_at`) ' +
  'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';

@Injectable()
export class ModelCallLogRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** 追加一条调用记录（一次真实上游 HTTP 请求一条）。 */
  async append(entry: Omit<ModelCallLogEntry, 'id'> & { id?: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      INSERT_SQL,
      entry.id ?? createId('mcl'),
      entry.requestId,
      entry.userId,
      entry.sessionId,
      entry.operation,
      entry.route,
      entry.provider,
      entry.model,
      entry.status,
      entry.latencyMs,
      entry.promptTokens,
      entry.completionTokens,
      entry.totalTokens,
      entry.imageCount,
      entry.upstreamStatus,
      entry.errorCode,
      entry.createdAt,
    );
  }

  /** 有界分页查询；筛选条件全部来自白名单参数，排序固定 created_at DESC。 */
  async list(filters: ModelCallLogFilters): Promise<ModelCallLogPage> {
    const where = buildWhere(filters);
    const offset = (filters.page - 1) * filters.pageSize;
    const rows = (await this.prisma.$queryRawUnsafe(
      'SELECT `id`,`request_id`,`user_id`,`session_id`,`operation`,`route`,`provider`,`model`,' +
        '`status`,`latency_ms`,`prompt_tokens`,`completion_tokens`,`total_tokens`,`image_count`,' +
        '`upstream_status`,`error_code`,`created_at` FROM `model_call_logs`' +
        where.sql +
        ' ORDER BY `created_at` DESC, `id` DESC LIMIT ? OFFSET ?',
      ...where.params,
      filters.pageSize,
      offset,
    )) as Array<Record<string, unknown>>;

    const countRows = (await this.prisma.$queryRawUnsafe(
      'SELECT COUNT(*) AS total FROM `model_call_logs`' + where.sql,
      ...where.params,
    )) as Array<Record<string, unknown>>;

    return {
      items: rows.map(toRow),
      page: filters.page,
      pageSize: filters.pageSize,
      total: toNumber(countRows[0]?.total) ?? 0,
    };
  }

  /** 汇总（成功/失败数量与 Token、图片用量）。 */
  async summary(range: { from?: Date | null; to?: Date | null } = {}): Promise<ModelCallLogSummary> {
    const where = buildWhere({ page: 1, pageSize: 1, from: range.from ?? null, to: range.to ?? null });
    const rows = (await this.prisma.$queryRawUnsafe(
      'SELECT COUNT(*) AS total,' +
        ' SUM(CASE WHEN `status` = \'success\' THEN 1 ELSE 0 END) AS success,' +
        ' SUM(CASE WHEN `status` <> \'success\' THEN 1 ELSE 0 END) AS failed,' +
        ' SUM(`prompt_tokens`) AS prompt_tokens,' +
        ' SUM(`completion_tokens`) AS completion_tokens,' +
        ' SUM(`total_tokens`) AS total_tokens,' +
        ' SUM(`image_count`) AS image_count' +
        ' FROM `model_call_logs`' +
        where.sql,
      ...where.params,
    )) as Array<Record<string, unknown>>;
    const row = rows[0] ?? {};
    return {
      total: toNumber(row.total) ?? 0,
      success: toNumber(row.success) ?? 0,
      failed: toNumber(row.failed) ?? 0,
      promptTokens: toNullableNumber(row.prompt_tokens),
      completionTokens: toNullableNumber(row.completion_tokens),
      totalTokens: toNullableNumber(row.total_tokens),
      imageCount: toNumber(row.image_count) ?? 0,
    };
  }
}

function buildWhere(filters: Partial<ModelCallLogFilters>): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.from instanceof Date) {
    clauses.push('`created_at` >= ?');
    params.push(filters.from);
  }
  if (filters.to instanceof Date) {
    clauses.push('`created_at` <= ?');
    params.push(filters.to);
  }
  if (filters.provider) {
    clauses.push('`provider` = ?');
    params.push(filters.provider);
  }
  if (filters.model) {
    clauses.push('`model` = ?');
    params.push(filters.model);
  }
  if (filters.operation) {
    clauses.push('`operation` = ?');
    params.push(filters.operation);
  }
  if (filters.status) {
    clauses.push('`status` = ?');
    params.push(filters.status);
  }
  return { sql: clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '', params };
}

function toRow(row: Record<string, unknown>): ModelCallLogRow {
  return {
    id: String(row.id),
    requestId: row.request_id === null || row.request_id === undefined ? null : String(row.request_id),
    userId: row.user_id === null || row.user_id === undefined ? null : String(row.user_id),
    sessionId: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    operation: String(row.operation),
    route: String(row.route),
    provider: String(row.provider),
    model: String(row.model),
    status: String(row.status),
    latencyMs: toNumber(row.latency_ms) ?? 0,
    promptTokens: toNullableNumber(row.prompt_tokens),
    completionTokens: toNullableNumber(row.completion_tokens),
    totalTokens: toNullableNumber(row.total_tokens),
    imageCount: toNumber(row.image_count) ?? 0,
    upstreamStatus: toNullableNumber(row.upstream_status),
    errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
  };
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'bigint' ? Number(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toNullableNumber(value: unknown): number | null {
  return toNumber(value);
}
