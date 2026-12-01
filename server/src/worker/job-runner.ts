/**
 * 云端导出任务执行体（按 jobId 执行）。
 *
 * 流程：领取（带租约 + attempt）→ 读不可变快照 → Composer **生产模式**生成 → 安全 ZIP
 * （含绑定清单）→ 本地产物存储 → Worker 端自检复验 → 带 attempt 围栏回写产物。
 *
 * 刻意遵守的边界：
 * - 只按 jobId 执行，不监听「任意请求」；不写回本地 project.json（请求即快照，产物只落到存储）；
 * - 每个任务用 `workRoot/<jobId>/attempt-<n>` 隔离的临时目录，结束即清理；
 * - baseUrl / storeId / 业务版本一律用服务端值覆盖后写入产物，客户端提交的 runtime 值只做校验；
 * - 失败即写 `failed` + 稳定错误码，任务可查询，绝不静默停在 running。
 */

import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

import type { ArtifactStorage } from '../cloud-export/artifact-storage';
import { loadCjs } from '../cloud-export/cjs-loader';
import { compositionPlanDigest, repoPath } from '../cloud-export/cloud-export.contract';
import type { CloudExportRepository } from '../cloud-export/cloud-export.repository';
import { createCloudId } from '../cloud-export/ids';
import type { CloudArtifactRecord } from '../cloud-export/cloud-export.types';

/** Worker 侧稳定错误码（与合同错误码同族，含义见 contracts/cloud-export.v1.json）。 */
export const WORKER_ERROR_CODES = Object.freeze([
  'EXPORT_COMPOSE_FAILED',
  'EXPORT_ZIP_FAILED',
  'EXPORT_ARTIFACT_VERIFY_FAILED',
  'EXPORT_STORAGE_FAILED',
  'EXPORT_INCOMPATIBLE',
] as const);

export class WorkerJobError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkerJobError';
    this.code = code;
  }
}

interface ComposerLike {
  compose(options: Record<string, unknown>): Promise<{
    ok: boolean;
    code?: string;
    message?: string;
    outputPath?: string;
    projectName?: string;
    lockDigest?: string;
  }>;
}

interface ZipLike {
  writeZip(
    input: Array<{ path: string; data: Buffer }>,
  ): { buffer: Buffer; zipSha256: string; bytes: number; entries: Array<{ path: string; bytes: number }> };
}

interface VerifyLike {
  BINDING_FILE: string;
  verifyArtifact(options: Record<string, unknown>): {
    ok: boolean;
    code: string | null;
    message: string;
    zipSha256: string | null;
    treeSha256: string | null;
    fileCount: number;
  };
}

interface DigestLike {
  treeSha256(dir: string): string;
  planDigest(plan: unknown): string;
}

export interface JobRunnerDeps {
  repository: CloudExportRepository;
  storage: ArtifactStorage;
  workRoot: string;
  leaseOwner: string;
  leaseTtlMs: number;
}

export type JobRunOutcome =
  | {
      status: 'succeeded';
      jobId: string;
      artifactId: string;
      zipSha256: string;
      treeSha256: string;
      fileCount: number;
      bytes: number;
    }
  | { status: 'failed'; jobId: string; code: string; message: string }
  | { status: 'skipped'; jobId: string; reason: string };

function composerModule(): ComposerLike {
  return loadCjs<ComposerLike>(repoPath('scripts', 'composer', 'index.cjs'));
}

function zipModule(): ZipLike {
  return loadCjs<ZipLike>(repoPath('scripts', 'composer', 'zip.cjs'));
}

function verifyModule(): VerifyLike {
  return loadCjs<VerifyLike>(repoPath('scripts', 'composer', 'artifact-verify.cjs'));
}

function digestModule(): DigestLike {
  return loadCjs<DigestLike>(repoPath('scripts', 'composer', 'digest.cjs'));
}

/** `sha256:...` → `...`（合同里 tree/zip 摘要是纯 hex）。 */
export function stripShaPrefix(value: string): string {
  return value.startsWith('sha256:') ? value.slice('sha256:'.length) : value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 递归收集目录内文件，返回 POSIX 相对路径 + 内容（已排序，保证 ZIP 可复现）。 */
async function collectFiles(root: string): Promise<Array<{ path: string; data: Buffer }>> {
  const out: Array<{ path: string; data: Buffer }> = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) {
        throw new WorkerJobError('EXPORT_ZIP_FAILED', '导出目录出现非普通文件（符号链接/设备文件），拒绝打包。');
      }
      const relativePath = relative(root, absolute).split(sep).join('/');
      out.push({ path: relativePath, data: await readFile(absolute) });
    }
  };
  await walk(root);
  out.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return out;
}

function assertInside(parent: string, target: string): string {
  const parentResolved = resolve(parent);
  const targetResolved = resolve(target);
  if (targetResolved !== parentResolved && !targetResolved.startsWith(parentResolved + sep)) {
    throw new WorkerJobError('EXPORT_COMPOSE_FAILED', 'Composer 输出目录逃出了任务临时目录，拒绝继续。');
  }
  return targetResolved;
}

/**
 * 按 jobId 执行一次任务。
 *
 * `claimJob` 是唯一的入口闸门：拿不到租约（已成功/已取消/被别的 Worker 持有未过期租约）
 * 就返回 skipped，不会重复生成。
 */
export async function runJobById(deps: JobRunnerDeps, jobId: string): Promise<JobRunOutcome> {
  const claim = await deps.repository.claimJob(jobId, deps.leaseOwner, deps.leaseTtlMs, new Date());
  if (!claim) return { status: 'skipped', jobId, reason: 'job-not-claimable' };
  const attempt = claim.attempt;
  const jobDir = join(deps.workRoot, jobId);
  const attemptDir = join(jobDir, `attempt-${attempt}`);
  try {
    await mkdir(attemptDir, { recursive: true });
    return await executeClaimedJob(deps, claim, attemptDir);
  } catch (error) {
    const code = error instanceof WorkerJobError ? error.code : 'EXPORT_COMPOSE_FAILED';
    const message = String((error as Error)?.message ?? error).slice(0, 240);
    try {
      await deps.repository.failJob(jobId, attempt, deps.leaseOwner, code, message, new Date());
    } catch (failError) {
      // 回写被拒（迟到/租约过期）时只记录，不改任务状态：数据库里的状态才是真相。
      process.stderr.write(
        `[cloud-export-worker] 失败回写被拒 jobId=${jobId} attempt=${attempt} code=${code} reason=${String(
          (failError as Error)?.message ?? failError,
        )}\n`,
      );
    }
    return { status: 'failed', jobId, code, message };
  } finally {
    await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function executeClaimedJob(
  deps: JobRunnerDeps,
  claim: { job: { id: string; projectId: string; ownerId: string; specDigest: string; snapshotId: string }; attempt: number },
  attemptDir: string,
): Promise<JobRunOutcome> {
  const job = claim.job;
  const attempt = claim.attempt;
  const snapshot = await deps.repository.findSnapshotById(job.snapshotId);
  if (!snapshot) {
    throw new WorkerJobError('EXPORT_COMPOSE_FAILED', '任务快照缺失：不可变快照必须存在才能执行。');
  }
  const spec = asRecord(snapshot.payload);
  const template = asRecord(spec.template);
  const plan = template.compositionPlan;
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new WorkerJobError('EXPORT_INCOMPATIBLE', '快照缺少 compositionPlan，无法生成。');
  }
  const planDigestOfSpec = compositionPlanDigest(plan);
  if (planDigestOfSpec !== template.compositionPlanDigest) {
    throw new WorkerJobError('EXPORT_INCOMPATIBLE', '快照内 CompositionPlan 摘要不匹配，拒绝生成。');
  }
  const store = asRecord(spec.store);
  const runtime = asRecord(spec.runtime);
  const apiBaseUrl = String(runtime.apiBaseUrl ?? '');
  if (!apiBaseUrl.startsWith('https://')) {
    throw new WorkerJobError('EXPORT_INCOMPATIBLE', 'runtime.apiBaseUrl 不是 HTTPS，拒绝生成生产产物。');
  }
  const storeId = String(store.storeId ?? '');
  const storeConfigVersion = Number(store.storeConfigVersion);
  const catalogVersion = Number(store.catalogVersion);
  if (!storeId || !Number.isInteger(storeConfigVersion) || !Number.isInteger(catalogVersion)) {
    throw new WorkerJobError('EXPORT_INCOMPATIBLE', '门店绑定或业务数据版本缺失，拒绝生成。');
  }

  // 服务端覆盖：baseUrl 与门店绑定以服务端值为准（客户端提交值只用于校验）。
  const effectivePlan = {
    ...(plan as Record<string, unknown>),
    apiBinding: { ...asRecord((plan as Record<string, unknown>).apiBinding), baseUrl: apiBaseUrl },
  };

  await deps.repository.updateProgress(job.id, attempt, deps.leaseOwner, 'compose', 10, new Date());
  const composeResult = await composerModule().compose({
    plan: effectivePlan,
    parentDir: attemptDir,
    projectName: `cloud-export-${job.id}`,
    mode: 'production',
    storeId,
    backendVersions: { storeConfigVersion, configVersion: storeConfigVersion, catalogVersion },
    onProgress: (progress: { step?: number; total?: number }) => {
      const step = Number(progress?.step);
      if (!Number.isFinite(step)) return;
      const percent = Math.max(10, Math.min(60, 10 + Math.round((step / 9) * 50)));
      void deps.repository
        .updateProgress(job.id, attempt, deps.leaseOwner, 'compose', percent, new Date())
        .catch(() => undefined);
    },
  });
  if (!composeResult.ok || !composeResult.outputPath) {
    throw new WorkerJobError(
      'EXPORT_COMPOSE_FAILED',
      `Composer 生成失败：${String(composeResult.code ?? 'UNKNOWN')} ${String(composeResult.message ?? '')}`.slice(0, 240),
    );
  }
  const outputPath = assertInside(attemptDir, composeResult.outputPath);

  const files = await collectFiles(outputPath);
  if (files.length === 0) {
    throw new WorkerJobError('EXPORT_COMPOSE_FAILED', 'Composer 输出目录为空，拒绝生成空产物。');
  }
  await deps.repository.updateProgress(job.id, attempt, deps.leaseOwner, 'package', 70, new Date());

  const digest = digestModule();
  const treeSha256 = stripShaPrefix(digest.treeSha256(outputPath));
  const artifactId = createCloudId('art');
  const generatedAt = new Date().toISOString();
  const binding = {
    schemaVersion: 'cloud-export.binding.v1',
    jobId: job.id,
    artifactId,
    projectId: job.projectId,
    specDigest: job.specDigest,
    store: {
      storeId,
      storeConfigVersion,
      catalogVersion,
      environment: String(store.environment ?? ''),
    },
    runtime: {
      apiBaseUrl,
      environment: String(runtime.environment ?? ''),
      mode: String(runtime.mode ?? ''),
    },
    composer: {
      mode: 'production',
      specPlanDigest: template.compositionPlanDigest,
      effectivePlanDigest: digest.planDigest(effectivePlan),
      lockDigest: composeResult.lockDigest ?? null,
      treeSha256,
      fileCount: files.length,
    },
    generatedAt,
    worker: { leaseOwner: deps.leaseOwner, attempt },
  };

  const verify = verifyModule();
  const entries = [
    ...files,
    { path: verify.BINDING_FILE, data: Buffer.from(JSON.stringify(binding, null, 2) + '\n', 'utf8') },
  ];
  const zip = zipModule().writeZip(entries);
  await deps.repository.updateProgress(job.id, attempt, deps.leaseOwner, 'store', 85, new Date());

  const storageKey = `${job.id}/${artifactId}.zip`;
  try {
    await deps.storage.save(storageKey, zip.buffer);
  } catch (error) {
    throw new WorkerJobError('EXPORT_STORAGE_FAILED', `产物写盘失败：${String((error as Error)?.message ?? error)}`);
  }

  await deps.repository.updateProgress(job.id, attempt, deps.leaseOwner, 'verify', 92, new Date());
  // 自检解包目录放在本次 attempt 的临时目录内：随任务目录一起清理，不留残骸。
  const verifyRoot = join(attemptDir, 'verify');
  await mkdir(verifyRoot, { recursive: true });
  const selfCheck = verify.verifyArtifact({
    zipBuffer: zip.buffer,
    expected: {
      jobId: job.id,
      artifactId,
      projectId: job.projectId,
      specDigest: job.specDigest,
      storeId,
      storeConfigVersion,
      catalogVersion,
      treeSha256,
      zipSha256: zip.zipSha256,
    },
    workRoot: verifyRoot,
  });
  if (!selfCheck.ok) {
    await deps.storage.remove(storageKey).catch(() => undefined);
    throw new WorkerJobError(
      'EXPORT_ARTIFACT_VERIFY_FAILED',
      `产物自检失败：${String(selfCheck.code)} ${String(selfCheck.message)}`.slice(0, 240),
    );
  }

  const artifact: CloudArtifactRecord = {
    id: artifactId,
    jobId: job.id,
    projectId: job.projectId,
    ownerId: job.ownerId,
    specDigest: job.specDigest,
    storeId,
    storeConfigVersion,
    catalogVersion,
    treeSha256,
    zipSha256: zip.zipSha256,
    bytes: zip.buffer.length,
    fileCount: files.length,
    storageKind: deps.storage.kind,
    storageKey,
    state: 'active',
    createdAt: new Date(),
  };

  // 回写：attempt 围栏 + job_id 唯一键。重复完成/迟到回写会被仓储拒绝。
  await deps.repository.completeJob({ artifact, attempt, leaseOwner: deps.leaseOwner });

  return {
    status: 'succeeded',
    jobId: job.id,
    artifactId,
    zipSha256: zip.zipSha256,
    treeSha256,
    fileCount: files.length,
    bytes: zip.buffer.length,
  };
}
