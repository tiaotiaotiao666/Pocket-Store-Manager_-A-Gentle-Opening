/**
 * 只读管理查询实现。
 *
 * 全部是跨用户统计，只允许平台管理员访问（由 PlatformAdminGuard 保证）。
 * 不提供任何写操作；不返回 Prompt、图片字节、Key、openId、Session 或上游响应正文。
 */

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';
import { ModelCallLogRepository, type ModelCallLogPage } from '../model-gateway/model-call-log.repository';
import { ModelQuotaService, type ModelUsagePage } from '../model-gateway/model-quota.service';
import { AdminAuditService, type AdminAuditPage } from './admin-audit.service';

export interface AdminOverview {
  users: number;
  cloudProjects: number;
  jobs: { total: number; byState: Record<string, number> };
  artifacts: { total: number; totalBytes: number };
  stores: number;
  products: number;
  modelCalls: {
    total: number;
    success: number;
    failed: number;
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    imageCount: number;
  };
}

export interface AdminProviderView {
  provider: string;
  purpose: string;
  configured: boolean;
  baseUrl: string | null;
  models: string[];
  timeoutMs: number | null;
  notes: string;
}

export interface AdminJobsSummary {
  total: number;
  byState: Record<string, number>;
  recent24h: number;
  /** C5-A2：只读分页列表（字段白名单，不含 ownerId / 快照 / 摘要 / 租约 / 错误正文）。 */
  items: AdminJobRow[];
  listTotal: number;
  page: number;
  pageSize: number;
}

export interface AdminJobRow {
  id: string;
  projectId: string;
  state: string;
  progressStage: string | null;
  progressPercent: number | null;
  errorCode: string | null;
  attempts: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdminArtifactsSummary {
  total: number;
  totalBytes: number;
  byState: Record<string, number>;
  /** C5-A2：只读分页列表（字段白名单，不含 ownerId / storageKey / 摘要）。 */
  items: AdminArtifactRow[];
  listTotal: number;
  page: number;
  pageSize: number;
}

export interface AdminArtifactRow {
  id: string;
  jobId: string;
  projectId: string;
  state: string;
  bytes: number;
  fileCount: number;
  storageKind: string;
  createdAt: Date;
}

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly callLogs: ModelCallLogRepository,
    private readonly quota: ModelQuotaService,
    private readonly audit: AdminAuditService,
  ) {}

  async overview(): Promise<AdminOverview> {
    const [users, cloudProjects, jobRows, artifacts, stores, products, modelCalls] = await Promise.all([
      this.count('SELECT COUNT(*) AS total FROM `users`'),
      this.count('SELECT COUNT(*) AS total FROM `cloud_projects`'),
      this.group('SELECT `state` AS `key`, COUNT(*) AS total FROM `cloud_export_jobs` GROUP BY `state`'),
      this.sumRow(
        'SELECT COUNT(*) AS total, COALESCE(SUM(`bytes`), 0) AS bytes FROM `cloud_export_artifacts`',
      ),
      this.count('SELECT COUNT(*) AS total FROM `stores`'),
      this.count('SELECT COUNT(*) AS total FROM `products`'),
      this.callLogs.summary(),
    ]);

    const byState = toStateMap(jobRows);
    return {
      users,
      cloudProjects,
      jobs: { total: Object.values(byState).reduce((sum, value) => sum + value, 0), byState },
      artifacts: { total: toNumber(artifacts?.total) ?? 0, totalBytes: toNumber(artifacts?.bytes) ?? 0 },
      stores,
      products,
      modelCalls,
    };
  }

  async modelCalls(query: {
    page: number;
    pageSize: number;
    from?: string;
    to?: string;
    provider?: string;
    model?: string;
    operation?: string;
    status?: string;
  }): Promise<ModelCallLogPage> {
    return this.callLogs.list({
      page: query.page,
      pageSize: query.pageSize,
      from: query.from ? new Date(query.from) : null,
      to: query.to ? new Date(query.to) : null,
      provider: query.provider ?? null,
      model: query.model ?? null,
      operation: query.operation ?? null,
      status: query.status ?? null,
    });
  }

  /** Provider 只读视图：密钥只以 configured 布尔值出现。 */
  providers(): { providers: AdminProviderView[]; quota: ReturnType<ModelQuotaService['limits']> } {
    const read = (key: string): string => {
      const value = this.config.get(key);
      const text = value === undefined || value === null ? '' : String(value).trim();
      return text || String(process.env[key] ?? '').trim();
    };

    const deepseekKey = read('DEEPSEEK_API_KEY');
    const deepseekBase = read('DEEPSEEK_API_BASE_URL') || 'https://api.deepseek.com';
    const imageBase = read('IMAGE_API_BASE_URL');
    const imageKey = read('IMAGE_API_KEY');

    const providers: AdminProviderView[] = [
      {
        provider: 'deepseek',
        purpose: 'Agent 文本 / 视觉 / 多轮工具调用 / 纯模型代理',
        configured: Boolean(deepseekKey),
        baseUrl: originOf(deepseekBase),
        models: [read('DEEPSEEK_MODEL') || 'deepseek-chat', read('DEEPSEEK_VISION_MODEL') || 'deepseek-flash'],
        timeoutMs: toInt(read('DEEPSEEK_TIMEOUT_MS'), 30000),
        notes: '密钥只显示是否已配置；服务端控制 baseUrl / 模型 / Key。',
      },
      {
        provider: process.env.IMAGE_PROVIDER_NAME || 'third-party-image-api',
        purpose: '正式海报生图（PosterGenerationService）',
        configured: Boolean(imageBase && imageKey),
        baseUrl: originOf(imageBase),
        models: [read('POSTER_IMAGE_MODEL') || read('IMAGE_MODEL_NAME') || 'gpt-image-2.6'],
        timeoutMs: toInt(read('POSTER_IMAGE_TIMEOUT_MS') || read('IMAGE_API_TIMEOUT_MS'), 90000),
        notes: '只读；本阶段不提供密钥替换接口。',
      },
      {
        provider: 'legacy-generation',
        purpose: '旧版 icons / images / recommend-style 路由（默认关闭）',
        configured: Boolean(imageBase && imageKey),
        baseUrl: originOf(imageBase),
        models: [read('IMAGE_MODEL_NAME'), read('VISION_MODEL_NAME')].filter((item) => item.length > 0),
        timeoutMs: toInt(read('IMAGE_API_TIMEOUT_MS'), 60000),
        notes: 'GENERATION_LEGACY_ROUTES_ENABLED=false 时这些路由返回 410。',
      },
    ];

    return { providers, quota: this.quota.limits() };
  }

  async quotas(page: number, pageSize: number): Promise<{
    periodKey: string;
    limits: ReturnType<ModelQuotaService['limits']>;
    usage: ModelUsagePage;
  }> {
    const limits = this.quota.limits();
    const usage = await this.quota.listUsage(page, pageSize);
    return { periodKey: usage.items[0]?.periodKey ?? new Date().toISOString().slice(0, 10), limits, usage };
  }

  async auditLogs(page: number, pageSize: number, action: string | null): Promise<AdminAuditPage> {
    return this.audit.list(page, pageSize, action);
  }

  /**
   * 任务只读视图：原有汇总字段保持不变，追加有界分页列表。
   *
   * 兼容性：旧调用方只读 total/byState/recent24h；新增 items/listTotal/page/pageSize
   * 是纯追加字段，不改变既有字段语义。
   */
  async jobs(page = 1, pageSize = 20): Promise<AdminJobsSummary> {
    const rows = await this.group('SELECT `state` AS `key`, COUNT(*) AS total FROM `cloud_export_jobs` GROUP BY `state`');
    const byState = toStateMap(rows);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = (await this.prisma.$queryRawUnsafe(
      'SELECT COUNT(*) AS total FROM `cloud_export_jobs` WHERE `created_at` >= ?',
      since,
    )) as Array<Record<string, unknown>>;
    const offset = (page - 1) * pageSize;
    const listRows = (await this.prisma.$queryRawUnsafe(
      'SELECT `id`,`project_id`,`state`,`progress_stage`,`progress_percent`,`error_code`,`attempts`,' +
        '`created_at`,`updated_at` FROM `cloud_export_jobs`' +
        ' ORDER BY `created_at` DESC, `id` DESC LIMIT ? OFFSET ?',
      pageSize,
      offset,
    )) as Array<Record<string, unknown>>;
    const countRows = (await this.prisma.$queryRawUnsafe(
      'SELECT COUNT(*) AS total FROM `cloud_export_jobs`',
    )) as Array<Record<string, unknown>>;
    return {
      total: Object.values(byState).reduce((sum, value) => sum + value, 0),
      byState,
      recent24h: toNumber(recent[0]?.total) ?? 0,
      items: listRows.map(toJobRow),
      listTotal: toNumber(countRows[0]?.total) ?? 0,
      page,
      pageSize,
    };
  }

  /** 产物只读视图：原有汇总字段保持不变，追加有界分页列表。 */
  async artifacts(page = 1, pageSize = 20): Promise<AdminArtifactsSummary> {
    const rows = await this.group(
      'SELECT `state` AS `key`, COUNT(*) AS total FROM `cloud_export_artifacts` GROUP BY `state`',
    );
    const byState = toStateMap(rows);
    const bytesRow = await this.sumRow(
      'SELECT COUNT(*) AS total, COALESCE(SUM(`bytes`), 0) AS bytes FROM `cloud_export_artifacts`',
    );
    const offset = (page - 1) * pageSize;
    const listRows = (await this.prisma.$queryRawUnsafe(
      'SELECT `id`,`job_id`,`project_id`,`state`,`bytes`,`file_count`,`storage_kind`,`created_at`' +
        ' FROM `cloud_export_artifacts` ORDER BY `created_at` DESC, `id` DESC LIMIT ? OFFSET ?',
      pageSize,
      offset,
    )) as Array<Record<string, unknown>>;
    return {
      total: toNumber(bytesRow?.total) ?? 0,
      totalBytes: toNumber(bytesRow?.bytes) ?? 0,
      byState,
      items: listRows.map(toArtifactRow),
      listTotal: toNumber(bytesRow?.total) ?? 0,
      page,
      pageSize,
    };
  }

  private async count(sql: string): Promise<number> {
    const rows = (await this.prisma.$queryRawUnsafe(sql)) as Array<Record<string, unknown>>;
    return toNumber(rows[0]?.total) ?? 0;
  }

  private async group(sql: string): Promise<Array<Record<string, unknown>>> {
    return (await this.prisma.$queryRawUnsafe(sql)) as Array<Record<string, unknown>>;
  }

  private async sumRow(sql: string): Promise<Record<string, unknown> | null> {
    const rows = (await this.prisma.$queryRawUnsafe(sql)) as Array<Record<string, unknown>>;
    return rows[0] ?? null;
  }
}

function toStateMap(rows: Array<Record<string, unknown>>): Record<string, number> {
  const map: Record<string, number> = {};
  for (const row of rows) {
    const key = row.key === null || row.key === undefined ? 'unknown' : String(row.key);
    map[key] = toNumber(row.total) ?? 0;
  }
  return map;
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function toJobRow(row: Record<string, unknown>): AdminJobRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    state: String(row.state),
    progressStage: nullableText(row.progress_stage),
    progressPercent: toNumber(row.progress_percent),
    errorCode: nullableText(row.error_code),
    attempts: toNumber(row.attempts) ?? 0,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function toArtifactRow(row: Record<string, unknown>): AdminArtifactRow {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    projectId: String(row.project_id),
    state: String(row.state),
    bytes: toNumber(row.bytes) ?? 0,
    fileCount: toNumber(row.file_count) ?? 0,
    storageKind: String(row.storage_kind),
    createdAt: toDate(row.created_at),
  };
}

function originOf(raw: string): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function toInt(raw: string, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
