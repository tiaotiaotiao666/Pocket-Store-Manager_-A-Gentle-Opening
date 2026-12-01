/**
 * C1 云导出仓储：全部状态与归属判定都落 MySQL。
 *
 * 三条硬规则：
 * 1. **数据库是唯一真相**：没有内存任务表、没有「队列失败就当成功」的兜底；
 *    数据库不可用时统一抛 `EXPORT_STORAGE_UNAVAILABLE`（503），调用方必须失败。
 * 2. **状态只能由服务端迁移**：所有状态变更都是带条件的 UPDATE（状态 + attempts + 租约），
 *    受影响行数不为 1 就是被拒绝的写入（迟到回写、重复完成、attempt 不匹配）。
 * 3. **幂等靠唯一约束收敛**：`(project_id, command_id)` 与 `job_id` 上的唯一键负责并发提交与
 *    重复完成的最终裁决，不依赖进程内锁。
 *
 * 实现说明：本文件用 `$executeRawUnsafe/$queryRawUnsafe` 而不是生成的 Prisma 模型方法，
 * 原因是服务端构建/测试环境里 `prisma generate` 需要写 node_modules 引擎文件、可能被宿主策略拒绝；
 * 用显式 SQL 可以让「迁移 SQL == 运行时 SQL」保持同一口径，且不引入新的客户端生成依赖。
 * schema.prisma 已声明同名模型（`CloudProject` 等）作为模型事实源，字段与列一一对应。
 */

import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AppError } from '../common/http/app-error';
import { createId } from '../common/ids';
import { hashSessionToken } from '../common/auth/session-auth.guard';
import { exportError } from './cloud-export.contract';
import type {
  CloudArtifactRecord,
  CloudAssetRecord,
  CloudJobRecord,
  CloudJobState,
  CloudProjectRecord,
  CloudSnapshotRecord,
  CompleteJobInput,
  CreateJobInput,
  CreateSnapshotInput,
} from './cloud-export.types';

type Row = Record<string, unknown>;

export interface QuotaUsage {
  minuteUsed: number;
  dailyUsed: number;
  activeJobs: number;
}

export type SubmitQuotaOutcome = 'created' | 'duplicate' | 'rate_limited' | 'daily_limit' | 'active_limit';

export interface SubmitWithQuotaResult {
  outcome: SubmitQuotaOutcome;
  job: CloudJobRecord | null;
  usage: QuotaUsage;
}

/** MySQL DATETIME(3) 统一按 UTC 字符串写入，避免时区漂移。 */
export function toSqlDate(value: Date): string {
  return value.toISOString().slice(0, 23).replace('T', ' ');
}

function asDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'string') return new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  return new Date(Number(value));
}

function asDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return asDate(value);
}

function asNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (value === null || value === undefined) return 0;
  return Number(value);
}

function asStringOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** 数据库/连接类错误 → 明确的存储不可用，绝不降级成「成功」。 */
export function isStorageUnavailableError(error: unknown): boolean {
  const record = error as { code?: unknown; message?: unknown; name?: unknown } | null;
  const code = typeof record?.code === 'string' ? record.code : '';
  const message = typeof record?.message === 'string' ? record.message : '';
  if (['P1000', 'P1001', 'P1002', 'P1003', 'P1008', 'P1010', 'P1017', 'P2024', 'P2034'].includes(code)) return true;
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|Connection refused|Can't reach database server/i.test(message)) {
    return true;
  }
  if (code === 'P2010' && /connect|Connection|server has gone away|Lost connection/i.test(message)) return true;
  return false;
}

export function isUniqueViolationError(error: unknown): boolean {
  const record = error as { code?: unknown; message?: unknown } | null;
  const code = typeof record?.code === 'string' ? record.code : '';
  const message = typeof record?.message === 'string' ? record.message : '';
  if (code === 'P2002') return true;
  return /Duplicate entry|ER_DUP_ENTRY/i.test(message);
}

const PROJECT_COLUMNS = 'id, owner_id, name, store_id, created_at, updated_at';
const JOB_COLUMNS =
  'id, project_id, snapshot_id, owner_id, command_id, spec_digest, state, progress_stage, progress_percent, error_code, error_message, attempts, lease_owner, lease_expires_at, created_at, updated_at';
const ARTIFACT_COLUMNS =
  'id, job_id, project_id, owner_id, spec_digest, store_id, store_config_version, catalog_version, tree_sha256, zip_sha256, bytes, file_count, storage_kind, storage_key, state, created_at';

@Injectable()
export class CloudExportRepository {
  private readonly logger = new Logger('CloudExportRepository');

  constructor(private readonly prisma: PrismaService) {}

  /** 探活：数据库不可用时这里就抛 EXPORT_STORAGE_UNAVAILABLE。 */
  async ping(): Promise<void> {
    try {
      await this.prisma.$queryRawUnsafe('SELECT 1 AS ok');
    } catch (error) {
      this.rethrowStorage(error);
    }
  }

  private rethrowStorage(error: unknown): never {
    if (error instanceof AppError) throw error;
    if (isStorageUnavailableError(error)) {
      this.logger.error('cloud-export 存储不可用：' + String((error as Error)?.message ?? error).slice(0, 200));
      throw exportError('EXPORT_STORAGE_UNAVAILABLE', '任务持久化存储不可用，本次提交未成功，请稍后重试。');
    }
    throw error;
  }

  private async query(sql: string, ...params: unknown[]): Promise<Row[]> {
    try {
      return (await this.prisma.$queryRawUnsafe(sql, ...params)) as Row[];
    } catch (error) {
      this.rethrowStorage(error);
      return [];
    }
  }

  private async execute(sql: string, ...params: unknown[]): Promise<number> {
    try {
      return await this.prisma.$executeRawUnsafe(sql, ...params);
    } catch (error) {
      this.rethrowStorage(error);
      return 0;
    }
  }

  private async transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => fn(tx), { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      this.rethrowStorage(error);
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // 项目
  // -------------------------------------------------------------------------

  private mapProject(row: Row): CloudProjectRecord {
    return {
      id: String(row.id),
      ownerId: String(row.owner_id),
      name: String(row.name),
      storeId: String(row.store_id),
      createdAt: asDate(row.created_at),
      updatedAt: asDate(row.updated_at),
    };
  }

  async createProject(input: {
    id: string;
    ownerId: string;
    name: string;
    storeId: string;
    now: Date;
  }): Promise<CloudProjectRecord> {
    const now = toSqlDate(input.now);
    await this.execute(
      `INSERT INTO cloud_projects (id, owner_id, name, store_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      input.id,
      input.ownerId,
      input.name,
      input.storeId,
      now,
      now,
    );
    const found = await this.findProjectById(input.id);
    if (!found) throw exportError('EXPORT_STORAGE_UNAVAILABLE', '项目写入后无法读回，视为持久化失败。');
    return found;
  }

  async findProjectById(projectId: string): Promise<CloudProjectRecord | null> {
    const rows = await this.query(`SELECT ${PROJECT_COLUMNS} FROM cloud_projects WHERE id = ? LIMIT 1`, projectId);
    return rows.length > 0 ? this.mapProject(rows[0]) : null;
  }

  async listProjectsByOwner(ownerId: string): Promise<CloudProjectRecord[]> {
    const rows = await this.query(
      `SELECT ${PROJECT_COLUMNS} FROM cloud_projects WHERE owner_id = ? ORDER BY updated_at DESC, id ASC`,
      ownerId,
    );
    return rows.map((row) => this.mapProject(row));
  }

  // -------------------------------------------------------------------------
  // 不可变快照
  // -------------------------------------------------------------------------

  private mapSnapshot(row: Row): CloudSnapshotRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      ownerId: String(row.owner_id),
      projectRevision: asNumber(row.project_revision),
      specDigest: String(row.spec_digest),
      sourceKind: String(row.source_kind),
      storeId: String(row.store_id),
      storeEnvironment: String(row.store_environment),
      payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload as Record<string, unknown>),
      createdAt: asDate(row.created_at),
    };
  }

  /** 内容寻址：同一 (projectId, specDigest) 复用同一条快照，不重复写。 */
  async insertSnapshot(input: CreateSnapshotInput): Promise<CloudSnapshotRecord> {
    await this.execute(
      `INSERT INTO cloud_export_snapshots
        (id, project_id, owner_id, project_revision, spec_digest, source_kind, store_id, store_environment, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?)`,
      input.id,
      input.projectId,
      input.ownerId,
      input.projectRevision,
      input.specDigest,
      input.sourceKind,
      input.storeId,
      input.storeEnvironment,
      JSON.stringify(input.payload),
      toSqlDate(input.createdAt),
    ).catch(async (error) => {
      if (isUniqueViolationError(error)) return 0;
      throw error;
    });
    const existing = await this.findSnapshot(input.projectId, input.specDigest);
    if (!existing) throw exportError('EXPORT_STORAGE_UNAVAILABLE', '导出快照写入后无法读回，视为持久化失败。');
    return existing;
  }

  async findSnapshot(projectId: string, specDigest: string): Promise<CloudSnapshotRecord | null> {
    const rows = await this.query(
      `SELECT id, project_id, owner_id, project_revision, spec_digest, source_kind, store_id, store_environment, payload, created_at
         FROM cloud_export_snapshots WHERE project_id = ? AND spec_digest = ? LIMIT 1`,
      projectId,
      specDigest,
    );
    return rows.length > 0 ? this.mapSnapshot(rows[0]) : null;
  }

  async findSnapshotById(snapshotId: string): Promise<CloudSnapshotRecord | null> {
    const rows = await this.query(
      `SELECT id, project_id, owner_id, project_revision, spec_digest, source_kind, store_id, store_environment, payload, created_at
         FROM cloud_export_snapshots WHERE id = ? LIMIT 1`,
      snapshotId,
    );
    return rows.length > 0 ? this.mapSnapshot(rows[0]) : null;
  }

  // -------------------------------------------------------------------------
  // 任务
  // -------------------------------------------------------------------------

  private mapJob(row: Row): CloudJobRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      snapshotId: String(row.snapshot_id),
      ownerId: String(row.owner_id),
      commandId: String(row.command_id),
      specDigest: String(row.spec_digest),
      state: String(row.state) as CloudJobState,
      progressStage: asStringOrNull(row.progress_stage),
      progressPercent: row.progress_percent === null || row.progress_percent === undefined ? null : asNumber(row.progress_percent),
      errorCode: asStringOrNull(row.error_code),
      errorMessage: asStringOrNull(row.error_message),
      attempts: asNumber(row.attempts),
      leaseOwner: asStringOrNull(row.lease_owner),
      leaseExpiresAt: asDateOrNull(row.lease_expires_at),
      createdAt: asDate(row.created_at),
      updatedAt: asDate(row.updated_at),
    };
  }

  async findJobByCommand(projectId: string, commandId: string): Promise<CloudJobRecord | null> {
    const rows = await this.query(
      `SELECT ${JOB_COLUMNS} FROM cloud_export_jobs WHERE project_id = ? AND command_id = ? LIMIT 1`,
      projectId,
      commandId,
    );
    return rows.length > 0 ? this.mapJob(rows[0]) : null;
  }

  async findJobById(jobId: string): Promise<CloudJobRecord | null> {
    const rows = await this.query(`SELECT ${JOB_COLUMNS} FROM cloud_export_jobs WHERE id = ? LIMIT 1`, jobId);
    return rows.length > 0 ? this.mapJob(rows[0]) : null;
  }

  /**
   * 插入任务。`(project_id, command_id)` 唯一冲突返回 null（由调用方判定复用还是冲突）。
   */
  async insertJob(input: CreateJobInput): Promise<CloudJobRecord | null> {
    const now = toSqlDate(input.createdAt);
    try {
      await this.execute(
        `INSERT INTO cloud_export_jobs
          (id, project_id, snapshot_id, owner_id, command_id, spec_digest, state, progress_stage, progress_percent, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, 0, ?, ?)`,
        input.id,
        input.projectId,
        input.snapshotId,
        input.ownerId,
        input.commandId,
        input.specDigest,
        now,
        now,
      );
    } catch (error) {
      if (isUniqueViolationError(error)) return null;
      throw error;
    }
    await this.appendEvent({
      jobId: input.id,
      attempt: 0,
      fromState: null,
      toState: 'queued',
      actor: 'api',
      actorId: input.ownerId,
      errorCode: null,
      now: input.createdAt,
    });
    return this.findJobById(input.id);
  }

  /** 领取任务：只有 queued 或「租约已过期」的 running 能被领取；返回新的 attempt。 */
  async claimJob(
    jobId: string,
    leaseOwner: string,
    leaseTtlMs: number,
    now: Date,
  ): Promise<{ job: CloudJobRecord; attempt: number; previousState: CloudJobState } | null> {
    const previous = await this.findJobById(jobId);
    if (!previous) return null;
    const nowSql = toSqlDate(now);
    const leaseSql = toSqlDate(new Date(now.getTime() + leaseTtlMs));
    const affected = await this.execute(
      `UPDATE cloud_export_jobs
          SET state = 'running', attempts = attempts + 1, lease_owner = ?, lease_expires_at = ?,
              error_code = NULL, error_message = NULL, progress_stage = 'claim', progress_percent = 0, updated_at = ?
        WHERE id = ?
          AND (state = 'queued'
               OR (state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < ?)))`,
      leaseOwner,
      leaseSql,
      nowSql,
      jobId,
      nowSql,
    );
    if (affected !== 1) return null;
    const claimed = await this.findJobById(jobId);
    if (!claimed) return null;
    await this.appendEvent({
      jobId,
      attempt: claimed.attempts,
      fromState: previous.state,
      toState: 'running',
      actor: 'worker',
      actorId: leaseOwner,
      errorCode: null,
      now,
    });
    return { job: claimed, attempt: claimed.attempts, previousState: previous.state };
  }

  /** 下一个可领取任务（只返回 jobId；具体领取仍走 claimJob 的条件更新）。 */
  async findNextClaimableJobId(now: Date): Promise<string | null> {
    const rows = await this.query(
      `SELECT id FROM cloud_export_jobs
        WHERE state = 'queued' OR (state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < ?))
        ORDER BY created_at ASC, id ASC LIMIT 1`,
      toSqlDate(now),
    );
    return rows.length > 0 ? String(rows[0].id) : null;
  }

  /** 进度回写：必须持租约且 attempt 匹配，否则视为迟到回写，直接拒绝。 */
  async updateProgress(
    jobId: string,
    attempt: number,
    leaseOwner: string,
    stage: string,
    percent: number,
    now: Date,
  ): Promise<boolean> {
    const affected = await this.execute(
      `UPDATE cloud_export_jobs SET progress_stage = ?, progress_percent = ?, updated_at = ?
        WHERE id = ? AND attempts = ? AND state = 'running' AND lease_owner = ?`,
      stage,
      Math.max(0, Math.min(100, Math.round(percent))),
      toSqlDate(now),
      jobId,
      attempt,
      leaseOwner,
    );
    return affected === 1;
  }

  /**
   * 成功回写 + 产物落库，同一个事务里完成：
   * 1. 带 attempt/租约/状态条件的 UPDATE（唯一赢家）；
   * 2. 插入 artifact（job_id 唯一，重复完成不可能产出第二条产物）；
   * 3. 追加状态事件。
   *
   * 条件不满足时按现场判定错误码：已有产物 → EXPORT_COMPLETION_CONFLICT，
   * attempts 不匹配 → EXPORT_STALE_ATTEMPT。
   */
  async completeJob(input: CompleteJobInput): Promise<CloudJobRecord> {
    const { artifact, attempt, leaseOwner } = input;
    const nowSql = toSqlDate(new Date());
    let applied = false;
    try {
      applied = await this.transaction(async (tx) => {
        const updated = await tx.$executeRawUnsafe(
          `UPDATE cloud_export_jobs
              SET state = 'succeeded', progress_stage = 'succeeded', progress_percent = 100,
                  error_code = NULL, error_message = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE id = ? AND attempts = ? AND state IN ('running', 'reconciling') AND lease_owner = ?`,
          nowSql,
          artifact.jobId,
          attempt,
          leaseOwner,
        );
        if (updated !== 1) return false;
        await tx.$executeRawUnsafe(
          `INSERT INTO cloud_export_artifacts
            (id, job_id, project_id, owner_id, spec_digest, store_id, store_config_version, catalog_version,
             tree_sha256, zip_sha256, bytes, file_count, storage_kind, storage_key, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
          artifact.id,
          artifact.jobId,
          artifact.projectId,
          artifact.ownerId,
          artifact.specDigest,
          artifact.storeId,
          artifact.storeConfigVersion,
          artifact.catalogVersion,
          artifact.treeSha256,
          artifact.zipSha256,
          artifact.bytes,
          artifact.fileCount,
          artifact.storageKind,
          artifact.storageKey,
          nowSql,
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO cloud_export_job_events (job_id, attempt, from_state, to_state, actor, actor_id, error_code, created_at)
           VALUES (?, ?, 'running', 'succeeded', 'worker', ?, NULL, ?)`,
          artifact.jobId,
          attempt,
          leaseOwner,
          nowSql,
        );
        return true;
      });
    } catch (error) {
      if (isUniqueViolationError(error)) {
        throw exportError('EXPORT_COMPLETION_CONFLICT', '该任务已有产物，重复完成回写被拒绝。', { jobId: artifact.jobId });
      }
      throw error;
    }

    const current = await this.findJobById(artifact.jobId);
    if (!current) throw exportError('EXPORT_JOB_NOT_FOUND');
    if (!applied) {
      const existing = await this.findArtifactByJob(artifact.jobId);
      if (existing) {
        throw exportError('EXPORT_COMPLETION_CONFLICT', '该任务已有产物，重复完成回写被拒绝。', {
          jobId: artifact.jobId,
          artifactId: existing.id,
        });
      }
      throw exportError('EXPORT_STALE_ATTEMPT', '回写的 attempt/租约已过期或不是当前持有者，写入被拒绝。', {
        jobId: artifact.jobId,
        attempt,
        currentAttempts: current.attempts,
        state: current.state,
      });
    }
    return current;
  }

  /** 失败回写：留下稳定错误码，避免任务永久停在 running。 */
  async failJob(
    jobId: string,
    attempt: number,
    leaseOwner: string,
    errorCode: string,
    errorMessage: string,
    now: Date,
  ): Promise<CloudJobRecord> {
    const affected = await this.execute(
      `UPDATE cloud_export_jobs
          SET state = 'failed', error_code = ?, error_message = ?, lease_owner = NULL, lease_expires_at = NULL,
              progress_stage = 'failed', updated_at = ?
        WHERE id = ? AND attempts = ? AND state IN ('running', 'reconciling') AND lease_owner = ?`,
      errorCode,
      errorMessage.slice(0, 255),
      toSqlDate(now),
      jobId,
      attempt,
      leaseOwner,
    );
    const current = await this.findJobById(jobId);
    if (!current) throw exportError('EXPORT_JOB_NOT_FOUND');
    if (affected !== 1) {
      throw exportError('EXPORT_STALE_ATTEMPT', '失败回写的 attempt/租约已过期，写入被拒绝。', {
        jobId,
        attempt,
        currentAttempts: current.attempts,
        state: current.state,
      });
    }
    await this.appendEvent({
      jobId,
      attempt,
      fromState: 'running',
      toState: 'failed',
      actor: 'worker',
      actorId: leaseOwner,
      errorCode,
      now,
    });
    return current;
  }

  /** 取消：只允许 queued/running/reconciling。 */
  async cancelJob(jobId: string, now: Date, actorId: string): Promise<CloudJobRecord | null> {
    const before = await this.findJobById(jobId);
    if (!before) return null;
    const affected = await this.execute(
      `UPDATE cloud_export_jobs
          SET state = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, progress_stage = 'cancelled', updated_at = ?
        WHERE id = ? AND state IN ('queued', 'running', 'reconciling')`,
      toSqlDate(now),
      jobId,
    );
    if (affected !== 1) return null;
    await this.appendEvent({
      jobId,
      attempt: before.attempts,
      fromState: before.state,
      toState: 'cancelled',
      actor: 'user',
      actorId,
      errorCode: null,
      now,
    });
    return this.findJobById(jobId);
  }

  /** 重试：只有 failed/cancelled 能重新排队，清空错误与租约。 */
  async requeueJob(jobId: string, now: Date, actorId: string): Promise<CloudJobRecord | null> {
    const before = await this.findJobById(jobId);
    if (!before) return null;
    const affected = await this.execute(
      `UPDATE cloud_export_jobs
          SET state = 'queued', error_code = NULL, error_message = NULL, lease_owner = NULL, lease_expires_at = NULL,
              progress_stage = 'queued', progress_percent = 0, updated_at = ?
        WHERE id = ? AND state IN ('failed', 'cancelled')`,
      toSqlDate(now),
      jobId,
    );
    if (affected !== 1) return null;
    await this.appendEvent({
      jobId,
      attempt: before.attempts,
      fromState: before.state,
      toState: 'queued',
      actor: 'user',
      actorId,
      errorCode: null,
      now,
    });
    return this.findJobById(jobId);
  }

  async countJobsCreatedSince(ownerId: string, since: Date): Promise<number> {
    const rows = await this.query(
      'SELECT COUNT(*) AS total FROM cloud_export_jobs WHERE owner_id = ? AND created_at >= ?',
      ownerId,
      toSqlDate(since),
    );
    return rows.length > 0 ? asNumber(rows[0].total) : 0;
  }

  async countActiveJobs(ownerId: string): Promise<number> {
    const rows = await this.query(
      `SELECT COUNT(*) AS total FROM cloud_export_jobs
        WHERE owner_id = ? AND state IN ('queued', 'running', 'reconciling')`,
      ownerId,
    );
    return rows.length > 0 ? asNumber(rows[0].total) : 0;
  }

  // -------------------------------------------------------------------------
  // C2-P：配额原子性
  //
  // C1 的 `enforceQuota()` 是「先 COUNT 再 INSERT」，两个并发提交都能通过检查，
  // 配额上限只是表面约束。这里把「锁行 → 重新计数 → 写快照 → 写任务 → 写事件」
  // 收进同一个 ReadCommitted 事务，并以 `cloud_export_quota_locks` 的主键行锁
  // 按 owner 串行化。多 API 实例共享同一行锁，不依赖进程内计数。
  // -------------------------------------------------------------------------

  async submitWithQuota(input: {
    snapshot: CreateSnapshotInput;
    job: CreateJobInput;
    quota: { dailyLimit: number; maxActiveJobs: number; submissionsPerMinute: number };
    dailySince: Date;
    minuteSince: Date;
  }): Promise<SubmitWithQuotaResult> {
    const ownerId = input.job.ownerId;
    const nowSql = toSqlDate(input.job.createdAt);
    return this.transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'INSERT INTO cloud_export_quota_locks (owner_id, created_at) VALUES (?, ?) ON DUPLICATE KEY UPDATE owner_id = owner_id',
        ownerId,
        nowSql,
      );
      const lock = await tx.$queryRawUnsafe<Row[]>(
        'SELECT owner_id FROM cloud_export_quota_locks WHERE owner_id = ? FOR UPDATE',
        ownerId,
      );
      if (!Array.isArray(lock) || lock.length !== 1) {
        throw exportError('EXPORT_STORAGE_UNAVAILABLE', '配额锁行不可用，本次提交未成功。');
      }

      const minuteRows = await tx.$queryRawUnsafe<Row[]>(
        'SELECT COUNT(*) AS total FROM cloud_export_jobs WHERE owner_id = ? AND created_at >= ?',
        ownerId,
        toSqlDate(input.minuteSince),
      );
      const dailyRows = await tx.$queryRawUnsafe<Row[]>(
        'SELECT COUNT(*) AS total FROM cloud_export_jobs WHERE owner_id = ? AND created_at >= ?',
        ownerId,
        toSqlDate(input.dailySince),
      );
      const activeRows = await tx.$queryRawUnsafe<Row[]>(
        `SELECT COUNT(*) AS total FROM cloud_export_jobs
          WHERE owner_id = ? AND state IN ('queued', 'running', 'reconciling')`,
        ownerId,
      );
      const usage: QuotaUsage = {
        minuteUsed: minuteRows.length > 0 ? asNumber(minuteRows[0].total) : 0,
        dailyUsed: dailyRows.length > 0 ? asNumber(dailyRows[0].total) : 0,
        activeJobs: activeRows.length > 0 ? asNumber(activeRows[0].total) : 0,
      };

      if (input.quota.submissionsPerMinute > 0 && usage.minuteUsed >= input.quota.submissionsPerMinute) {
        return { outcome: 'rate_limited', job: null, usage };
      }
      if (input.quota.dailyLimit > 0 && usage.dailyUsed >= input.quota.dailyLimit) {
        return { outcome: 'daily_limit', job: null, usage };
      }
      if (input.quota.maxActiveJobs > 0 && usage.activeJobs >= input.quota.maxActiveJobs) {
        return { outcome: 'active_limit', job: null, usage };
      }

      await tx.$executeRawUnsafe(
        `INSERT INTO cloud_export_snapshots
          (id, project_id, owner_id, project_revision, spec_digest, source_kind, store_id, store_environment, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?)
         ON DUPLICATE KEY UPDATE id = id`,
        input.snapshot.id,
        input.snapshot.projectId,
        input.snapshot.ownerId,
        input.snapshot.projectRevision,
        input.snapshot.specDigest,
        input.snapshot.sourceKind,
        input.snapshot.storeId,
        input.snapshot.storeEnvironment,
        JSON.stringify(input.snapshot.payload),
        toSqlDate(input.snapshot.createdAt),
      );
      const snapshots = await tx.$queryRawUnsafe<Row[]>(
        'SELECT id FROM cloud_export_snapshots WHERE project_id = ? AND spec_digest = ? LIMIT 1',
        input.snapshot.projectId,
        input.snapshot.specDigest,
      );
      if (snapshots.length !== 1) {
        throw exportError('EXPORT_STORAGE_UNAVAILABLE', '导出快照写入后无法读回，视为持久化失败。');
      }

      try {
        await tx.$executeRawUnsafe(
          `INSERT INTO cloud_export_jobs
            (id, project_id, snapshot_id, owner_id, command_id, spec_digest, state, progress_stage, progress_percent, attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, 0, ?, ?)`,
          input.job.id,
          input.job.projectId,
          String(snapshots[0].id),
          input.job.ownerId,
          input.job.commandId,
          input.job.specDigest,
          nowSql,
          nowSql,
        );
      } catch (error) {
        if (isUniqueViolationError(error)) {
          const existing = await tx.$queryRawUnsafe<Row[]>(
            `SELECT ${JOB_COLUMNS} FROM cloud_export_jobs WHERE project_id = ? AND command_id = ? LIMIT 1`,
            input.job.projectId,
            input.job.commandId,
          );
          return {
            outcome: 'duplicate',
            job: existing.length > 0 ? this.mapJob(existing[0]) : null,
            usage,
          };
        }
        throw error;
      }

      await tx.$executeRawUnsafe(
        `INSERT INTO cloud_export_job_events (job_id, attempt, from_state, to_state, actor, actor_id, error_code, created_at)
         VALUES (?, 0, NULL, 'queued', 'api', ?, NULL, ?)`,
        input.job.id,
        ownerId,
        nowSql,
      );
      const created = await tx.$queryRawUnsafe<Row[]>(
        `SELECT ${JOB_COLUMNS} FROM cloud_export_jobs WHERE id = ? LIMIT 1`,
        input.job.id,
      );
      if (created.length !== 1) {
        throw exportError('EXPORT_STORAGE_UNAVAILABLE', '任务写入后无法读回，视为持久化失败。');
      }
      return { outcome: 'created', job: this.mapJob(created[0]), usage };
    });
  }

  // -------------------------------------------------------------------------
  // C2-P：Worker 心跳
  // -------------------------------------------------------------------------

  async upsertWorkerHeartbeat(input: {
    workerId: string;
    buildSha: string;
    status: 'running' | 'stopped';
    startedAt: Date;
    now: Date;
  }): Promise<void> {
    await this.execute(
      `INSERT INTO cloud_worker_heartbeats (worker_id, build_sha, status, started_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE build_sha = VALUES(build_sha), status = VALUES(status), last_seen_at = VALUES(last_seen_at)`,
      input.workerId,
      input.buildSha,
      input.status,
      toSqlDate(input.startedAt),
      toSqlDate(input.now),
    );
  }

  async findLatestWorkerHeartbeat(): Promise<{
    workerId: string;
    buildSha: string;
    status: string;
    startedAt: Date;
    lastSeenAt: Date;
  } | null> {
    const rows = await this.query(
      'SELECT worker_id, build_sha, status, started_at, last_seen_at FROM cloud_worker_heartbeats ORDER BY last_seen_at DESC LIMIT 1',
    );
    if (rows.length === 0) return null;
    return {
      workerId: String(rows[0].worker_id),
      buildSha: String(rows[0].build_sha),
      status: String(rows[0].status),
      startedAt: asDate(rows[0].started_at),
      lastSeenAt: asDate(rows[0].last_seen_at),
    };
  }


  // -------------------------------------------------------------------------
  // 产物
  // -------------------------------------------------------------------------

  private mapArtifact(row: Row): CloudArtifactRecord {
    return {
      id: String(row.id),
      jobId: String(row.job_id),
      projectId: String(row.project_id),
      ownerId: String(row.owner_id),
      specDigest: String(row.spec_digest),
      storeId: String(row.store_id),
      storeConfigVersion: asNumber(row.store_config_version),
      catalogVersion: asNumber(row.catalog_version),
      treeSha256: String(row.tree_sha256),
      zipSha256: String(row.zip_sha256),
      bytes: asNumber(row.bytes),
      fileCount: asNumber(row.file_count),
      storageKind: String(row.storage_kind),
      storageKey: String(row.storage_key),
      state: String(row.state),
      createdAt: asDate(row.created_at),
    };
  }

  async findArtifactByJob(jobId: string): Promise<CloudArtifactRecord | null> {
    const rows = await this.query(
      `SELECT ${ARTIFACT_COLUMNS} FROM cloud_export_artifacts WHERE job_id = ? LIMIT 1`,
      jobId,
    );
    return rows.length > 0 ? this.mapArtifact(rows[0]) : null;
  }

  async findArtifactById(artifactId: string): Promise<CloudArtifactRecord | null> {
    const rows = await this.query(
      `SELECT ${ARTIFACT_COLUMNS} FROM cloud_export_artifacts WHERE id = ? LIMIT 1`,
      artifactId,
    );
    return rows.length > 0 ? this.mapArtifact(rows[0]) : null;
  }

  // -------------------------------------------------------------------------
  // 媒体资产（归属校验用；本阶段不做上传接口）
  // -------------------------------------------------------------------------

  private mapAsset(row: Row): CloudAssetRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      ownerId: String(row.owner_id),
      kind: String(row.kind),
      sha256: String(row.sha256),
      bytes: asNumber(row.bytes),
      mimeType: String(row.mime_type),
      storageKey: String(row.storage_key),
      createdAt: asDate(row.created_at),
    };
  }

  async findAsset(projectId: string, assetId: string): Promise<CloudAssetRecord | null> {
    const rows = await this.query(
      `SELECT id, project_id, owner_id, kind, sha256, bytes, mime_type, storage_key, created_at
         FROM cloud_assets WHERE project_id = ? AND id = ? LIMIT 1`,
      projectId,
      assetId,
    );
    return rows.length > 0 ? this.mapAsset(rows[0]) : null;
  }

  async insertAsset(input: {
    id: string;
    projectId: string;
    ownerId: string;
    kind: string;
    sha256: string;
    bytes: number;
    mimeType: string;
    storageKey: string;
    now: Date;
  }): Promise<CloudAssetRecord> {
    await this.execute(
      `INSERT INTO cloud_assets (id, project_id, owner_id, kind, sha256, bytes, mime_type, storage_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.projectId,
      input.ownerId,
      input.kind,
      input.sha256,
      input.bytes,
      input.mimeType,
      input.storageKey,
      toSqlDate(input.now),
    );
    const found = await this.findAsset(input.projectId, input.id);
    if (!found) throw exportError('EXPORT_STORAGE_UNAVAILABLE', '媒体资产写入后无法读回。');
    return found;
  }

  // -------------------------------------------------------------------------
  // 状态事件
  // -------------------------------------------------------------------------

  async appendEvent(input: {
    jobId: string;
    attempt: number;
    fromState: string | null;
    toState: string;
    actor: string;
    actorId: string | null;
    errorCode: string | null;
    now: Date;
  }): Promise<void> {
    await this.execute(
      `INSERT INTO cloud_export_job_events (job_id, attempt, from_state, to_state, actor, actor_id, error_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.jobId,
      input.attempt,
      input.fromState,
      input.toState,
      input.actor,
      input.actorId,
      input.errorCode,
      toSqlDate(input.now),
    );
  }

  async listEvents(jobId: string): Promise<Array<{ attempt: number; fromState: string | null; toState: string; actor: string; errorCode: string | null; createdAt: Date }>> {
    const rows = await this.query(
      `SELECT attempt, from_state, to_state, actor, error_code, created_at FROM cloud_export_job_events
        WHERE job_id = ? ORDER BY id ASC`,
      jobId,
    );
    return rows.map((row) => ({
      attempt: asNumber(row.attempt),
      fromState: asStringOrNull(row.from_state),
      toState: String(row.to_state),
      actor: String(row.actor),
      errorCode: asStringOrNull(row.error_code),
      createdAt: asDate(row.created_at),
    }));
  }

  // -------------------------------------------------------------------------
  // 快照版本（用于 EXPORT_SPEC_EXPIRED 判定）
  // -------------------------------------------------------------------------

  async findLatestProjectRevision(projectId: string): Promise<number | null> {
    const rows = await this.query(
      'SELECT MAX(project_revision) AS revision FROM cloud_export_snapshots WHERE project_id = ?',
      projectId,
    );
    if (rows.length === 0) return null;
    const value = rows[0].revision;
    if (value === null || value === undefined) return null;
    return asNumber(value);
  }

  // -------------------------------------------------------------------------
  // 云演示账号登录（仅 cloud profile + CLOUD_DEMO_LOGIN_ENABLED=true）
  //
  // 它是**一个固定的真实 users 行**（open_id = cloud-demo-account）+ 真实 sessions 行，
  // 不是匿名身份，也不是「任意 displayName 换会话」。访问码由服务端配置，
  // 页面不保存任何模型密钥；所有项目/任务仍然按该用户归属校验。
  // -------------------------------------------------------------------------

  async createDemoUserSession(displayName?: string): Promise<Record<string, unknown>> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 12 * 60 * 60 * 1000);
    const name =
      typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 64) : '云端演示账号';
    const token = randomBytes(32).toString('base64url');
    const openId = 'cloud-demo-account';
    try {
      const user = await this.prisma.user.upsert({
        where: { openId },
        update: { displayName: name, updatedAt: now },
        create: { id: createId('usr'), openId, displayName: name, createdAt: now, updatedAt: now },
      });
      // 清理同一演示账号的过期会话，避免长期运行后 sessions 无界增长。
      await this.prisma.session.deleteMany({ where: { userId: user.id, expiresAt: { lt: now } } });
      await this.prisma.session.create({
        data: {
          id: createId('ses'),
          userId: user.id,
          tokenHash: hashSessionToken(token),
          expiresAt,
          createdAt: now,
        },
      });
      return {
        user: { id: user.id, displayName: user.displayName },
        token,
        expiresAt: expiresAt.toISOString(),
        note: '云端演示账号（cloud profile + CLOUD_DEMO_LOGIN_ENABLED=true）；仅用于评委演示，不是生产身份体系。',
      };
    } catch (error) {
      this.rethrowStorage(error);
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // 开发登录（仅 local profile + CLOUD_EXPORT_LOCAL_DEV=true）
  //
  // 这不是「匿名身份」：仍然创建真实 users 行 + 真实 sessions 行（token 只在创建时返回一次，
  // 库里只存 sha256），云 profile 下这条路径根本不会被注册。
  // -------------------------------------------------------------------------

  async createDevUserSession(displayName?: string): Promise<Record<string, unknown>> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 12 * 60 * 60 * 1000);
    const name = typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 64) : 'C1 本地测试用户';
    const token = randomBytes(24).toString('base64url');
    const userId = createId('usr');
    const sessionId = createId('ses');
    try {
      await this.prisma.user.create({
        data: {
          id: userId,
          openId: `dev-local-${userId}`,
          displayName: name,
          createdAt: now,
          updatedAt: now,
        },
      });
      await this.prisma.session.create({
        data: {
          id: sessionId,
          userId,
          tokenHash: hashSessionToken(token),
          expiresAt,
          createdAt: now,
        },
      });
    } catch (error) {
      this.rethrowStorage(error);
    }
    return {
      user: { id: userId, displayName: name },
      token,
      expiresAt: expiresAt.toISOString(),
      note: '本地开发专用会话（local profile + CLOUD_EXPORT_LOCAL_DEV=true）；云 profile 不开放此接口。',
    };
  }
}
