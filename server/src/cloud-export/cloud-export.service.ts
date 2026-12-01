/**
 * C1 云端导出服务：身份/归属/幂等/配额/状态机都在服务端这一层收敛。
 *
 * 关键不变量：
 * - 每个入口先过 `ensureEnabled()`：缺 SERVER_PROFILE=cloud（且未显式开启本地开发）时云导出能力拒绝服务；
 * - 每个资源查询都带 owner 校验，跨用户一律 403/404，前端隐藏按钮不算数；
 * - 提交先查 commandId 幂等再扣配额：重放不重复扣额度、不重复起 Worker；
 * - 客户端只能取消/重试，状态迁移由服务端写。
 */

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AppError } from '../common/http/app-error';
import type { AuthenticatedUser } from '../common/http/request-context';
import { isCloudProfile, resolveServerProfile } from '../common/config/server-profile';
import {
  compositionPlanDigest,
  exportError,
  repoPath,
  validateExportRequest,
} from './cloud-export.contract';
import { inspectCloudRuntimeConfig } from './cloud-export.config';
import { createArtifactStorage, type ArtifactStorage } from './artifact-storage';
import { loadCjs } from './cjs-loader';
import { createCloudId } from './ids';
import { CloudExportRepository } from './cloud-export.repository';
import type { CloudArtifactRecord, CloudJobRecord, CloudProjectRecord } from './cloud-export.types';

/** 定长摘要比较：不泄漏长度差，也不把访问码本身写进日志。 */
function safeCompare(provided: string, expected: string): boolean {
  const left = createHash('sha256').update(provided, 'utf8').digest();
  const right = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(left, right);
}

export interface CloudExportQuotaOptions {
  dailyLimit: number;
  maxActiveJobs: number;
  submissionsPerMinute: number;
  localDevEnabled: boolean;
}

export interface SubmitOutcome {
  reusedJob: boolean;
  response: Record<string, unknown>;
}

type Record_ = Record<string, unknown>;

function asRecord(value: unknown): Record_ {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record_) : {};
}

function readNumber(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

export function readCloudExportQuotaOptions(env: NodeJS.ProcessEnv = process.env): CloudExportQuotaOptions {
  return {
    dailyLimit: readNumber(env, 'CLOUD_EXPORT_DAILY_LIMIT', 20),
    maxActiveJobs: readNumber(env, 'CLOUD_EXPORT_MAX_ACTIVE_JOBS', 2),
    submissionsPerMinute: readNumber(env, 'CLOUD_EXPORT_SUBMISSIONS_PER_MINUTE', 6),
    localDevEnabled: env.CLOUD_EXPORT_LOCAL_DEV === 'true',
  };
}

@Injectable()
export class CloudExportService {
  private readonly logger = new Logger('CloudExportService');
  private readonly quota: CloudExportQuotaOptions;
  private readonly storage: ArtifactStorage;

  constructor(
    private readonly repository: CloudExportRepository,
    private readonly config?: ConfigService,
  ) {
    this.quota = readCloudExportQuotaOptions(process.env);
    this.storage = createArtifactStorage(process.env);
  }

  // -------------------------------------------------------------------------
  // profile 闸门
  // -------------------------------------------------------------------------

  /**
   * 云导出能力闸门。
   *
   * 合规形态是 `SERVER_PROFILE=cloud`；只有显式 `CLOUD_EXPORT_LOCAL_DEV=true` 的本地开发/测试
   * 进程才允许以 local profile 提供服务，且开发登录接口在这种情况下才存在。
   * 两者都没有时**拒绝服务**，而不是悄悄按本地单机模式跑。
   */
  ensureEnabled(): { profile: 'local' | 'cloud'; localDev: boolean } {
    const source = this.config ?? process.env;
    const profile = resolveServerProfile(source);
    if (isCloudProfile(source)) return { profile: 'cloud', localDev: false };
    if (this.quota.localDevEnabled) return { profile: 'local', localDev: true };
    throw exportError(
      'EXPORT_PROFILE_REQUIRED',
      '云端导出未启用：必须设置 SERVER_PROFILE=cloud（本地开发需显式 CLOUD_EXPORT_LOCAL_DEV=true）。',
    );
  }

  get storageKind(): string {
    return this.storage.kind;
  }

  get artifactStorage(): ArtifactStorage {
    return this.storage;
  }

  // -------------------------------------------------------------------------
  // 项目
  // -------------------------------------------------------------------------

  async createProject(
    user: AuthenticatedUser,
    body: unknown,
  ): Promise<Record<string, unknown>> {
    this.ensureEnabled();
    const input = asRecord(body);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const storeId = typeof input.storeId === 'string' ? input.storeId.trim() : '';
    if (!name || name.length > 64) {
      throw exportError('EXPORT_INCOMPATIBLE', '项目名称必填且不超过 64 个字符。', { field: 'name' });
    }
    if (!storeId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(storeId)) {
      throw exportError('EXPORT_STORE_BINDING_MISSING', '创建项目必须显式绑定门店 storeId，禁止回退共享演示店。', {
        field: 'storeId',
      });
    }
    const now = new Date();
    let project: CloudProjectRecord;
    try {
      project = await this.repository.createProject({
        id: createCloudId('p'),
        ownerId: user.id,
        name,
        storeId,
        now,
      });
    } catch (error) {
      const message = String((error as Error)?.message ?? '');
      if (/Duplicate entry|ER_DUP_ENTRY|P2002/i.test(message)) {
        throw exportError('EXPORT_PROJECT_EXISTS', '同一用户下已存在同名项目。', { name });
      }
      throw error;
    }
    return {
      projectId: project.id,
      name: project.name,
      storeId: project.storeId,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
    };
  }

  async listProjects(user: AuthenticatedUser): Promise<{ projects: Array<Record<string, unknown>> }> {
    this.ensureEnabled();
    const projects = await this.repository.listProjectsByOwner(user.id);
    return {
      projects: projects.map((project) => ({
        projectId: project.id,
        name: project.name,
        storeId: project.storeId,
        createdAt: project.createdAt.toISOString(),
        updatedAt: project.updatedAt.toISOString(),
      })),
    };
  }

  async getProject(user: AuthenticatedUser, projectId: string): Promise<Record<string, unknown>> {
    this.ensureEnabled();
    const project = await this.requireOwnedProject(user, projectId);
    return {
      projectId: project.id,
      name: project.name,
      storeId: project.storeId,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
    };
  }

  private async requireOwnedProject(user: AuthenticatedUser, projectId: string): Promise<CloudProjectRecord> {
    if (typeof projectId !== 'string' || !/^p_[a-z0-9]{8,24}$/.test(projectId)) {
      throw exportError('EXPORT_PROJECT_NOT_FOUND', '项目不存在。');
    }
    const project = await this.repository.findProjectById(projectId);
    if (!project) throw exportError('EXPORT_PROJECT_NOT_FOUND', '项目不存在。');
    if (project.ownerId !== user.id) {
      // 跨用户访问：明确拒绝，且不泄漏该项目任何字段。
      throw exportError('EXPORT_FORBIDDEN', '项目不属于当前用户。');
    }
    return project;
  }

  private async requireOwnedJob(user: AuthenticatedUser, jobId: string): Promise<CloudJobRecord> {
    if (typeof jobId !== 'string' || !/^job_[a-z0-9]{8,32}$/.test(jobId)) {
      throw exportError('EXPORT_JOB_NOT_FOUND', '任务不存在。');
    }
    const job = await this.repository.findJobById(jobId);
    if (!job) throw exportError('EXPORT_JOB_NOT_FOUND', '任务不存在。');
    if (job.ownerId !== user.id) throw exportError('EXPORT_JOB_NOT_FOUND', '任务不存在。');
    return job;
  }

  // -------------------------------------------------------------------------
  // 提交（幂等 + 配额 + 状态机入口）
  // -------------------------------------------------------------------------

  async submit(user: AuthenticatedUser, rawRequest: unknown): Promise<SubmitOutcome> {
    this.ensureEnabled();
    const request = asRecord(rawRequest);
    const validation = validateExportRequest(request);
    if (!validation.ok) {
      throw exportError(validation.code, validation.message, validation.details ?? undefined);
    }
    const specDigest = validation.specDigest;

    const projectId = String(request.projectId);
    const commandId = String(request.commandId);
    const project = await this.requireOwnedProject(user, projectId);

    await this.assertSpecConsistency(project, request);

    const existing = await this.repository.findJobByCommand(projectId, commandId);
    if (existing) return this.replayExisting(existing, specDigest, request);

    const latestRevision = await this.repository.findLatestProjectRevision(projectId);
    const requestedRevision = Number(request.projectRevision);
    if (latestRevision !== null && requestedRevision < latestRevision) {
      throw exportError('EXPORT_SPEC_EXPIRED', '提交的 projectRevision 已落后于云端最新快照，请重新生成快照。', {
        requestedRevision,
        latestRevision,
      });
    }

    const now = new Date();
    const store = asRecord(request.store);
    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const submitted = await this.repository.submitWithQuota({
      snapshot: {
        id: createCloudId('snap'),
        projectId,
        ownerId: user.id,
        projectRevision: requestedRevision,
        specDigest,
        sourceKind: String(request.sourceKind),
        storeId: String(store.storeId),
        storeEnvironment: String(store.environment),
        payload: {
          ...request,
          // 服务端记录实际生效的门店绑定，便于独立复验时核对身份。
          storeBinding: {
            storeId: String(store.storeId),
            storeConfigVersion: Number(store.storeConfigVersion),
            catalogVersion: Number(store.catalogVersion),
            environment: String(store.environment),
          },
        },
        createdAt: now,
      },
      job: {
        id: createCloudId('job'),
        projectId,
        snapshotId: '',
        ownerId: user.id,
        commandId,
        specDigest,
        createdAt: now,
      },
      quota: {
        dailyLimit: this.quota.dailyLimit,
        maxActiveJobs: this.quota.maxActiveJobs,
        submissionsPerMinute: this.quota.submissionsPerMinute,
      },
      dailySince: startOfDay,
      minuteSince: new Date(now.getTime() - 60_000),
    });

    if (submitted.outcome === 'rate_limited') {
      throw exportError('EXPORT_RATE_LIMITED', '提交过于频繁，请稍后再试。', {
        windowSeconds: 60,
        limit: this.quota.submissionsPerMinute,
        used: submitted.usage.minuteUsed,
      });
    }
    if (submitted.outcome === 'daily_limit') {
      throw exportError('EXPORT_QUOTA_EXCEEDED', '今日导出次数已达上限。', {
        dailyLimit: this.quota.dailyLimit,
        used: submitted.usage.dailyUsed,
      });
    }
    if (submitted.outcome === 'active_limit') {
      throw exportError('EXPORT_QUOTA_EXCEEDED', '进行中的导出任务过多，请等待完成。', {
        maxActiveJobs: this.quota.maxActiveJobs,
        active: submitted.usage.activeJobs,
      });
    }
    if (submitted.outcome === 'duplicate') {
      // 并发同 commandId：唯一键 (project_id, command_id) 收敛，回到复用/冲突判定。
      const raced = submitted.job ?? (await this.repository.findJobByCommand(projectId, commandId));
      if (!raced) throw exportError('EXPORT_STORAGE_UNAVAILABLE', '任务写入失败且无法读回，请稍后重试。');
      return this.replayExisting(raced, specDigest, request);
    }

    const job = submitted.job;
    if (!job) throw exportError('EXPORT_STORAGE_UNAVAILABLE', '任务写入失败且无法读回，请稍后重试。');
    const requestId = typeof request.requestId === 'string' ? request.requestId : undefined;
    return { reusedJob: false, response: this.toResponse(job, null, requestId, String(store.storeId)) };
  }

  private async replayExisting(
    existing: CloudJobRecord,
    specDigest: string,
    request: Record_,
  ): Promise<SubmitOutcome> {
    if (existing.specDigest !== specDigest) {
      throw exportError('EXPORT_SPEC_CONFLICT', '同一 commandId 提交了不同的 specDigest。', {
        commandId: existing.commandId,
        existingSpecDigest: existing.specDigest,
        newSpecDigest: specDigest,
      });
    }
    const artifact = await this.repository.findArtifactByJob(existing.id);
    const requestId = typeof request.requestId === 'string' ? request.requestId : undefined;
    return {
      reusedJob: true,
      response: this.toResponse(existing, artifact, requestId, await this.storeIdForJob(existing, artifact?.storeId ?? null)),
    };
  }

  /** 规格层面的额外判定：CompositionPlan 摘要、门店绑定一致、媒体归属。 */
  private async assertSpecConsistency(project: CloudProjectRecord, request: Record_): Promise<void> {
    const template = asRecord(request.template);
    const plan = template.compositionPlan;
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
      throw exportError('EXPORT_INCOMPATIBLE', 'template.compositionPlan 缺失：Worker 无法在没有不可变 Plan 的情况下生成。', {
        field: 'template.compositionPlan',
      });
    }
    let actualPlanDigest: string;
    try {
      actualPlanDigest = compositionPlanDigest(plan);
    } catch (error) {
      throw exportError('EXPORT_INCOMPATIBLE', 'CompositionPlan 无法规范化（可能含浮点数或非法类型）。', {
        reason: String((error as Error)?.message ?? ''),
      });
    }
    if (actualPlanDigest !== template.compositionPlanDigest) {
      throw exportError('EXPORT_INCOMPATIBLE', 'compositionPlanDigest 与 CompositionPlan 内容不一致。', {
        expected: actualPlanDigest,
        actual: template.compositionPlanDigest ?? null,
      });
    }

    const store = asRecord(request.store);
    if (String(store.storeId) !== project.storeId) {
      throw exportError('EXPORT_PROJECT_STORE_MISMATCH', '快照门店与项目绑定的门店不一致。', {
        projectStoreId: project.storeId,
        specStoreId: String(store.storeId ?? ''),
      });
    }

    const media = asRecord(request.media);
    const posterAssetId = typeof media.posterAssetId === 'string' ? media.posterAssetId : '';
    if (posterAssetId && posterAssetId !== 'none') {
      const asset = await this.repository.findAsset(project.id, posterAssetId);
      if (!asset || asset.ownerId !== project.ownerId) {
        throw exportError('EXPORT_FORBIDDEN', '海报资产不属于该项目。', { posterAssetId });
      }
    }
  }

  /**
   * 配额与限流已下沉到 `CloudExportRepository.submitWithQuota()`：
   * 只有「锁行 → 重新计数 → 写入」在同一个事务里，配额才是可证明的硬约束。
   * 这里保留说明，避免后来者重新加回 check-then-write 版本。
   */

  // -------------------------------------------------------------------------
  // 查询 / 取消 / 重试 / 下载
  // -------------------------------------------------------------------------

  async getJob(user: AuthenticatedUser, jobId: string): Promise<Record<string, unknown>> {
    this.ensureEnabled();
    const job = await this.requireOwnedJob(user, jobId);
    const artifact = await this.repository.findArtifactByJob(job.id);
    return this.toResponse(job, artifact, undefined, await this.storeIdForJob(job, artifact?.storeId ?? null));
  }

  async cancelJob(user: AuthenticatedUser, jobId: string): Promise<Record<string, unknown>> {
    this.ensureEnabled();
    const job = await this.requireOwnedJob(user, jobId);
    if (!['queued', 'running', 'reconciling'].includes(job.state)) {
      throw exportError('EXPORT_JOB_STATE_INVALID', '当前任务状态不允许取消。', { state: job.state });
    }
    const cancelled = await this.repository.cancelJob(job.id, new Date(), user.id);
    if (!cancelled) {
      throw exportError('EXPORT_JOB_STATE_INVALID', '任务状态已被其他操作更新，请刷新后重试。');
    }
    const artifact = await this.repository.findArtifactByJob(cancelled.id);
    return this.toResponse(cancelled, artifact, undefined, await this.storeIdForJob(cancelled, artifact?.storeId ?? null));
  }

  async retryJob(user: AuthenticatedUser, jobId: string): Promise<Record<string, unknown>> {
    this.ensureEnabled();
    const job = await this.requireOwnedJob(user, jobId);
    if (!['failed', 'cancelled'].includes(job.state)) {
      throw exportError('EXPORT_JOB_STATE_INVALID', '只有失败或已取消的任务可以重试。', { state: job.state });
    }
    const requeued = await this.repository.requeueJob(job.id, new Date(), user.id);
    if (!requeued) {
      throw exportError('EXPORT_JOB_STATE_INVALID', '任务状态已被其他操作更新，请刷新后重试。');
    }
    return this.toResponse(requeued, null, undefined, await this.storeIdForJob(requeued, null));
  }

  /** 任务本身不冗余门店字段：门店绑定属于不可变快照，读的时候从快照/产物取。 */
  private async storeIdForJob(job: CloudJobRecord, known: string | null): Promise<string | null> {
    if (known) return known;
    try {
      const snapshot = await this.repository.findSnapshotById(job.snapshotId);
      return snapshot?.storeId ?? null;
    } catch {
      return null;
    }
  }

  async downloadArtifact(
    user: AuthenticatedUser,
    jobId: string,
  ): Promise<{ artifact: CloudArtifactRecord; buffer: Buffer; filename: string }> {
    this.ensureEnabled();
    const job = await this.requireOwnedJob(user, jobId);
    if (job.state !== 'succeeded') {
      throw exportError('EXPORT_ARTIFACT_NOT_FOUND', '任务尚未成功，暂无产物可下载。', { state: job.state });
    }
    const artifact = await this.repository.findArtifactByJob(job.id);
    if (!artifact || artifact.state !== 'active') {
      throw exportError('EXPORT_ARTIFACT_NOT_FOUND', '产物不存在或已撤销。');
    }
    let buffer: Buffer;
    try {
      buffer = await this.storage.read(artifact.storageKey);
    } catch (error) {
      this.logger.error('读取产物失败 jobId=' + job.id + ' error=' + String((error as Error)?.message ?? error));
      throw exportError('EXPORT_STORAGE_FAILED', '读取产物失败，请稍后重试。');
    }
    return { artifact, buffer, filename: `${job.id}.zip` };
  }

  /**
   * 独立复验：不信任 Worker 写入的摘要，从最终 ZIP 字节重新计算并逐项比对。
   *
   * 与 Worker 自检使用同一份 `artifact-verify.cjs`，但这里是**第二次、独立进程/独立目录**
   * 的复验；页面拿到 `ok=true` 才能说「产物可独立复验」，否则展示具体失败项。
   */
  async verifyJobArtifact(user: AuthenticatedUser, jobId: string): Promise<Record<string, unknown>> {
    this.ensureEnabled();
    const job = await this.requireOwnedJob(user, jobId);
    if (job.state !== 'succeeded') {
      throw exportError('EXPORT_ARTIFACT_NOT_FOUND', '任务尚未成功，暂无可复验产物。', { state: job.state });
    }
    const artifact = await this.repository.findArtifactByJob(job.id);
    if (!artifact || artifact.state !== 'active') {
      throw exportError('EXPORT_ARTIFACT_NOT_FOUND', '产物不存在或已撤销。');
    }
    let buffer: Buffer;
    try {
      buffer = await this.storage.read(artifact.storageKey);
    } catch {
      throw exportError('EXPORT_STORAGE_FAILED', '读取产物失败，请稍后重试。');
    }

    const verify = loadCjs<{
      verifyArtifact(options: Record<string, unknown>): {
        ok: boolean;
        code: string | null;
        message: string;
        zipSha256: string | null;
        treeSha256: string | null;
        fileCount: number;
        checks: Array<{ id: string; ok: boolean; detail: unknown }>;
      };
    }>(repoPath('scripts', 'composer', 'artifact-verify.cjs'));

    const workRoot = await mkdtemp(join(tmpdir(), 'cloud-export-verify-'));
    try {
      const result = verify.verifyArtifact({
        zipBuffer: buffer,
        expected: {
          jobId: job.id,
          artifactId: artifact.id,
          projectId: job.projectId,
          specDigest: job.specDigest,
          storeId: artifact.storeId,
          storeConfigVersion: artifact.storeConfigVersion,
          catalogVersion: artifact.catalogVersion,
          treeSha256: artifact.treeSha256,
          zipSha256: artifact.zipSha256,
        },
        workRoot,
      });
      const matches =
        result.ok &&
        result.zipSha256 === artifact.zipSha256 &&
        result.treeSha256 === artifact.treeSha256 &&
        result.fileCount === artifact.fileCount;
      return {
        ok: matches,
        code: matches ? null : result.code ?? 'EXPORT_ARTIFACT_VERIFY_FAILED',
        message: matches ? '独立复验通过：ZIP/文件树摘要与产物记录一致。' : result.message,
        zipSha256: result.zipSha256,
        expectedZipSha256: artifact.zipSha256,
        treeSha256: result.treeSha256,
        expectedTreeSha256: artifact.treeSha256,
        fileCount: result.fileCount,
        expectedFileCount: artifact.fileCount,
        bytes: buffer.length,
        checks: result.checks.map((check) => ({ id: check.id, ok: check.ok })),
        verifiedAt: new Date().toISOString(),
      };
    } finally {
      await rm(workRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------
  // 响应映射（字段严格来自合同 response.allowedKeys）
  // -------------------------------------------------------------------------

  toResponse(
    job: CloudJobRecord,
    artifact: CloudArtifactRecord | null,
    requestId?: string,
    storeId?: string | null,
  ): Record<string, unknown> {
    const response: Record<string, unknown> = {
      contractVersion: 'cloud-export.v1',
      commandId: job.commandId,
      jobId: job.id,
      projectId: job.projectId,
      state: job.state,
      specDigest: job.specDigest,
      createdAt: job.createdAt.toISOString(),
      updatedAt: job.updatedAt.toISOString(),
      progress: {
        stage: job.progressStage ?? job.state,
        percent: job.progressPercent ?? 0,
      },
    };
    if (requestId) response.requestId = requestId;
    if (storeId) response.storeId = storeId;
    if (artifact) {
      response.artifactId = artifact.id;
      response.treeSha256 = artifact.treeSha256;
      response.zipSha256 = artifact.zipSha256;
      response.bytes = artifact.bytes;
      response.fileCount = artifact.fileCount;
      response.artifactState = artifact.state;
      response.storageKind = artifact.storageKind;
    }
    if (job.errorCode) {
      response.error = {
        code: job.errorCode,
        message: job.errorMessage ?? job.errorCode,
        retryable: false,
      };
    } else {
      response.error = null;
    }
    return response;
  }

  // -------------------------------------------------------------------------
  // 开发登录（仅 local profile + 显式开关）
  // -------------------------------------------------------------------------

  async devLogin(displayName?: string): Promise<Record<string, unknown>> {
    const gate = this.ensureEnabled();
    if (!gate.localDev) {
      throw exportError('EXPORT_DEV_LOGIN_DISABLED', '云 profile 下不开放开发登录。');
    }
    return this.repository.createDevUserSession(displayName);
  }

  // -------------------------------------------------------------------------
  // 云演示登录（仅 cloud profile + CLOUD_DEMO_LOGIN_ENABLED=true + 访问码）
  //
  // 与 devLogin 的区别：这是给「公网评委」的固定演示身份，必须走配置里的访问码，
  // 且只在云 profile 生效。访问码比较用定长摘要 + timingSafeEqual，错误一律同一个
  // 401，不区分「没配置/码错」，避免变成配置探测接口。
  // -------------------------------------------------------------------------

  async demoLogin(accessCodeInput: unknown): Promise<Record<string, unknown>> {
    this.ensureEnabled();
    const gate = inspectCloudRuntimeConfig(process.env);
    if (gate.config.profile !== 'cloud' || !gate.config.demoLoginEnabled) {
      throw exportError('EXPORT_DEMO_LOGIN_DISABLED', '云端演示登录未开启。');
    }
    const expected = gate.config.demoAccessCode;
    const provided = typeof accessCodeInput === 'string' ? accessCodeInput : '';
    if (!expected || !safeCompare(provided, expected)) {
      throw exportError('EXPORT_DEMO_LOGIN_DENIED', '演示访问码不正确。');
    }
    return this.repository.createDemoUserSession('云端演示账号');
  }

  /** 公开元信息：只包含合同版本、构建号与能力开关，不含任何密钥/路径/连接串。 */
  getPublicMeta(): Record<string, unknown> {
    const gate = inspectCloudRuntimeConfig(process.env);
    return {
      contractVersion: 'cloud-export.v1',
      buildSha: gate.config.buildSha,
      profile: gate.config.profile,
      demoLoginEnabled: gate.config.demoLoginEnabled,
      generationMode: 'synthetic-template',
      generationNotice:
        '演示页生成的是固定边界模板工程的 ZIP 产物，用于验证云端任务链路；不代表已通过微信运行时验收，也不包含任何真实模型/生图调用。',
      storageKind: 'local-dev-disk',
      limits: {
        maxBodyBytes: 2 * 1024 * 1024,
        maxActiveJobs: this.quota.maxActiveJobs,
        dailyLimit: this.quota.dailyLimit,
        submissionsPerMinute: this.quota.submissionsPerMinute,
      },
      demoSpec: this.buildDemoSpec(gate.config.publicBaseUrl),
    };
  }

  /**
   * 固定边界的演示导出规格：门店/模板/运行时的值全部由服务端给定，
   * 页面只负责补 `projectId`/`commandId`/`requestId` 并计算 specDigest。
   * 这样演示不会变成「任意源码/任意 baseURL 生成器」。
   */
  private buildDemoSpec(publicBaseUrl: string | null): Record<string, unknown> {
    const plan = JSON.parse(
      readFileSync(repoPath('docs', '交付', 'evidence', 'p5b-composition-plan.json'), 'utf8'),
    ) as Record<string, unknown>;
    const httpsBase =
      publicBaseUrl && /^https:\/\//i.test(publicBaseUrl) && !/\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(publicBaseUrl)
        ? `${publicBaseUrl.replace(/\/+$/, '')}/api/v1`
        : 'https://api.cloud-demo.invalid/api/v1';
    return {
      contractVersion: 'cloud-export.v1',
      sourceKind: 'local-composer-plan',
      projectRevision: 1,
      store: {
        storeId: 'store-hz-c2p-001',
        storeConfigVersion: 3,
        catalogVersion: 7,
        environment: 'production',
        storeName: '云端演示门店（固定边界）',
      },
      template: {
        templateId: 'ordering-base',
        templateVersion: '1.0.0',
        recipeId: 'order-classic',
        recipeDigest: 'sha256:' + createHash('sha256').update('recipe:order-classic').digest('hex'),
        registryId: 'registry-default',
        registryDigest: 'sha256:' + createHash('sha256').update('registry:default').digest('hex'),
        compositionPlanDigest: compositionPlanDigest(plan),
        lockDigest: 'sha256:' + createHash('sha256').update('lock:cloud-demo-v1').digest('hex'),
        compositionPlan: plan,
      },
      media: { posterAssetId: 'none' },
      appid: { postProcess: 'none' },
      runtime: {
        apiBaseUrl: httpsBase,
        environment: 'production',
        mode: 'production',
      },
    };
  }

  /** 供 Worker 使用的只读依赖（避免 Worker 复用 HTTP 层）。 */
  get repositoryRef(): CloudExportRepository {
    return this.repository;
  }

  /** 让测试能捕获「存储不可用」时的明确失败，而不是看到被吞掉的异常。 */
  isStorageUnavailable(error: unknown): boolean {
    return error instanceof AppError && error.code === 'EXPORT_STORAGE_UNAVAILABLE';
  }
}
