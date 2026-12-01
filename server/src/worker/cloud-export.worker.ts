/**
 * 云端导出 Worker 循环。
 *
 * 单进程、按 jobId 领取：每轮只做一件事——找出一个可领取的 jobId 并执行它。
 * 任务来源是数据库（`cloud_export_jobs.state = queued` 或租约已过期的 running），
 * 没有第二套内存队列，也没有「页面直接触发执行」的后门。
 */

import { runJobById, type JobRunnerDeps, type JobRunOutcome } from './job-runner';

export interface WorkerLoopOptions {
  /** 只处理一个任务就返回。 */
  once?: boolean;
  /** 最多处理多少个任务（避免测试里无界循环）。 */
  maxJobs?: number;
  /** 空闲时的轮询间隔（毫秒）。 */
  pollIntervalMs?: number;
  /** 外部停止信号。 */
  shouldStop?: () => boolean;
  /** 每处理完一个任务回调一次，便于 CLI 打印与测试断言。 */
  onOutcome?: (outcome: JobRunOutcome) => void;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 领取并执行一个任务；没有可领取任务时返回 null。 */
export async function runOnce(deps: JobRunnerDeps): Promise<JobRunOutcome | null> {
  const jobId = await deps.repository.findNextClaimableJobId(new Date());
  if (!jobId) return null;
  return runJobById(deps, jobId);
}

/** 执行指定 jobId（API/测试/运维显式指定任务时使用）。 */
export async function runJob(deps: JobRunnerDeps, jobId: string): Promise<JobRunOutcome> {
  return runJobById(deps, jobId);
}

/** 轮询循环。空转时只 sleep，不打印噪音。 */
export async function runWorkerLoop(
  deps: JobRunnerDeps,
  options: WorkerLoopOptions = {},
): Promise<JobRunOutcome[]> {
  const sleep = options.sleep ?? defaultSleep;
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const maxJobs = options.maxJobs ?? (options.once ? 1 : Number.POSITIVE_INFINITY);
  const outcomes: JobRunOutcome[] = [];
  let idle = 0;

  while (outcomes.length < maxJobs) {
    if (options.shouldStop && options.shouldStop()) break;
    const outcome = await runOnce(deps);
    if (!outcome) {
      idle += 1;
      if (options.once || (options.shouldStop && options.shouldStop())) break;
      if (options.maxJobs !== undefined && idle >= 1 && outcomes.length > 0) break;
      await sleep(pollIntervalMs);
      continue;
    }
    idle = 0;
    outcomes.push(outcome);
    if (options.onOutcome) options.onOutcome(outcome);
  }
  return outcomes;
}
