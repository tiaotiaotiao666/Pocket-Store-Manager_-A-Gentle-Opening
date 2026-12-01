/**
 * 云端导出 Worker 进程入口（与 API 进程分离的第二个进程）。
 *
 *   node dist/worker/main.js            # 常驻轮询
 *   node dist/worker/main.js --once     # 只处理一个任务后退出（测试/巡检）
 *   node dist/worker/main.js --job job_xxx
 *   node dist/worker/main.js --drain --interval 500
 *
 * 缺 `SERVER_PROFILE=cloud` 时**直接拒绝启动**（退出码 78），不会退化成本地模式运行。
 */

import { createArtifactStorage } from '../cloud-export/artifact-storage';
import { CloudExportRepository } from '../cloud-export/cloud-export.repository';
import { PrismaService } from '../database/prisma.service';
import { runJob, runWorkerLoop } from './cloud-export.worker';
import type { JobRunnerDeps } from './job-runner';
import { assertWorkerEnvironment, WORKER_PROFILE_EXIT_CODE, WorkerProfileError } from './worker-profile';

interface WorkerArgs {
  once: boolean;
  drain: boolean;
  jobId: string | null;
  intervalMs: number | null;
}

function parseArgs(argv: string[]): WorkerArgs {
  const args: WorkerArgs = { once: false, drain: false, jobId: null, intervalMs: null };
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (current === '--once') args.once = true;
    else if (current === '--drain') args.drain = true;
    else if (current === '--job') {
      args.jobId = argv[index + 1] ?? null;
      index += 1;
    } else if (current === '--interval') {
      const parsed = Number(argv[index + 1]);
      args.intervalMs = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
      index += 1;
    }
  }
  return args;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  let workRoot: string;
  let leaseOwner: string;
  let leaseTtlMs: number;
  let pollIntervalMs: number;
  try {
    const config = assertWorkerEnvironment(process.env);
    workRoot = config.workRoot;
    leaseOwner = config.leaseOwner;
    leaseTtlMs = config.leaseTtlMs;
    pollIntervalMs = args.intervalMs ?? config.pollIntervalMs;
  } catch (error) {
    if (error instanceof WorkerProfileError) {
      process.stderr.write(`[cloud-export-worker] 拒绝启动：${error.message}\n`);
      return WORKER_PROFILE_EXIT_CODE;
    }
    throw error;
  }

  const prisma = new PrismaService();
  const repository = new CloudExportRepository(prisma);
  const deps: JobRunnerDeps = {
    repository,
    storage: createArtifactStorage(process.env),
    workRoot,
    leaseOwner,
    leaseTtlMs,
  };

  let stopping = false;
  const stop = (): void => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    await prisma.$connect();
    await repository.ping();
    process.stdout.write(
      `[cloud-export-worker] 启动 profile=cloud worker=${leaseOwner} workRoot=${workRoot} storage=${deps.storage.kind}\n`,
    );

    if (args.jobId) {
      const outcome = await runJob(deps, args.jobId);
      process.stdout.write(`[cloud-export-worker] ${JSON.stringify(outcome)}\n`);
      return outcome.status === 'failed' ? 1 : 0;
    }

    const outcomes = await runWorkerLoop(deps, {
      once: args.once,
      maxJobs: args.drain ? 1000 : args.once ? 1 : undefined,
      pollIntervalMs,
      shouldStop: () => stopping,
      onOutcome: (outcome) => {
        process.stdout.write(`[cloud-export-worker] ${JSON.stringify(outcome)}\n`);
      },
    });
    if (args.once && outcomes.length === 0) {
      process.stdout.write('[cloud-export-worker] 没有可领取任务\n');
    }
    return outcomes.some((outcome) => outcome.status === 'failed') ? 1 : 0;
  } catch (error) {
    process.stderr.write(
      `[cloud-export-worker] 运行失败：${String((error as Error)?.message ?? error).split('\n')[0]}\n`,
    );
    return 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}
