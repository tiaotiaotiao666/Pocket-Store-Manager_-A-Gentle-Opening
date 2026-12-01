/**
 * 构建身份（C2-P）。
 *
 * 健康页要能回答「现在跑的是哪个 commit」，但生产环境不允许运行时去读 .git
 * （构建机可能没装 git，运行用户也可能没有仓库读权限）。因此 SHA 只有两个来源：
 * 1. 启动环境变量 `BUILD_COMMIT_SHA`（部署脚本注入）；
 * 2. 构建产物旁的 `build-info.json`（`deploy/scripts/build.sh` 写入）。
 *
 * 两者都没有时返回 `unknown`，绝不猜一个值冒充真实构建号。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface BuildInfo {
  sha: string;
  builtAt: string | null;
  source: 'env' | 'file' | 'unknown';
}

export const UNKNOWN_BUILD_SHA = 'unknown';

function normalizeSha(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(value) ? value : null;
}

function readBuildInfoFile(filePath: string): { sha: string; builtAt: string | null } | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { commitSha?: unknown; builtAt?: unknown };
    const sha = normalizeSha(parsed.commitSha);
    if (!sha) return null;
    const builtAt = typeof parsed.builtAt === 'string' && parsed.builtAt.trim() ? parsed.builtAt.trim() : null;
    return { sha, builtAt };
  } catch {
    return null;
  }
}

/**
 * 依次查找：环境变量 → `<cwd>/build-info.json` → `<dist>/../build-info.json`。
 *
 * `startDir` 默认取当前模块目录，便于编译后定位 `server/build-info.json`；
 * 测试可显式传入一个临时目录。
 */
export function resolveBuildInfo(
  env: NodeJS.ProcessEnv = process.env,
  startDir?: string,
): BuildInfo {
  const fromEnv = normalizeSha(env.BUILD_COMMIT_SHA);
  if (fromEnv) return { sha: fromEnv, builtAt: null, source: 'env' };

  const candidates: string[] = [];
  const base = startDir ? resolve(startDir) : typeof __dirname === 'string' ? __dirname : process.cwd();
  // 编译产物位于 server/dist/...，build-info.json 由构建脚本写在 server/build-info.json。
  candidates.push(join(base, 'build-info.json'));
  candidates.push(join(base, '..', 'build-info.json'));
  candidates.push(join(base, '..', '..', 'build-info.json'));
  candidates.push(join(base, '..', '..', '..', 'build-info.json'));
  candidates.push(join(process.cwd(), 'build-info.json'));
  candidates.push(join(dirname(process.cwd()), 'build-info.json'));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const absolute = resolve(candidate);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    const parsed = readBuildInfoFile(absolute);
    if (parsed) return { sha: parsed.sha, builtAt: parsed.builtAt, source: 'file' };
  }
  return { sha: UNKNOWN_BUILD_SHA, builtAt: null, source: 'unknown' };
}
