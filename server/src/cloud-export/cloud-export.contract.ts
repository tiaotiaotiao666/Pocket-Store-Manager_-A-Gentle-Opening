/**
 * cloud-export.v1 合同绑定层。
 *
 * 事实源只有一个：`contracts/cloud-export.v1.json`（机器可读）+ `scripts/cloud-export-contract.cjs`
 * （纯函数校验器）。服务端不复制第二份同义常量：错误码状态、状态机、id 正则、规范化
 * specDigest 全部从这里读，所以 C0 冻结合同与 C1 实现不会各写一套。
 *
 * 唯一允许的运行时兜底：仓库根目录定位失败时抛错（而不是猜一个路径继续跑）。
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AppError } from '../common/http/app-error';
import { loadCjs } from './cjs-loader';

export const CLOUD_EXPORT_CONTRACT_VERSION = 'cloud-export.v1';

export interface ExportErrorSpec {
  status: number;
  meaning?: string;
  retryable?: boolean;
}

export interface CloudExportContract {
  contractVersion: string;
  endpoints: Record<string, { method: string; path: string }>;
  ids: Record<string, { pattern: string }>;
  request: {
    requiredKeys: string[];
    allowedKeys: string[];
    sourceKinds: string[];
    limits: Record<string, number>;
  };
  store: {
    requiredKeys: string[];
    allowedKeys: string[];
    environment: string[];
    demoStoreIds: string[];
    previewStorePrefix: string;
  };
  template: { requiredKeys: string[]; allowedKeys: string[]; digestPattern: string };
  media: { requiredKeys: string[]; allowedKeys: string[] };
  appid: { requiredKeys: string[]; allowedKeys: string[]; allowedValues: string[] };
  runtime: { requiredKeys: string[]; allowedKeys: string[]; environment: string[]; mode: string[] };
  digests: { specDigestCovers: string[]; canonicalization: string };
  response: { states: string[]; terminalStates: string[]; retryableStates: string[] };
  errorCodes: Record<string, ExportErrorSpec>;
  forbidden: { fields: string[] };
  artifact: { requiredKeys: string[]; allowedKeys: string[] };
}

interface ContractModule {
  loadContract(filePath?: string): CloudExportContract;
  canonicalJson(value: unknown): string;
  sha256Hex(text: string): string;
  computeSpecDigest(contract: CloudExportContract, request: unknown): string;
  inspectApiBaseUrl(
    rawUrl: unknown,
  ): { ok: true; host: string } | { ok: false; code: string; message: string };
  validateExportRequest(
    request: unknown,
    options?: Record<string, unknown>,
  ):
    | { ok: true; specDigest: string; jobKey: string }
    | { ok: false; code: string; message: string; details: Record<string, unknown> | null };
  resolveIdempotency(
    existing: unknown,
    request: unknown,
    contract?: CloudExportContract,
  ): { ok: boolean; action?: string; specDigest?: string; code?: string; message?: string };
}

let cachedRepoRoot: string | null = null;
let cachedContract: CloudExportContract | null = null;
let cachedModule: ContractModule | null = null;

/**
 * 仓库根目录：优先 `CLOUD_EXPORT_REPO_ROOT`，否则从当前文件/工作目录向上找
 * `contracts/cloud-export.v1.json`。找不到就抛错——静默用内置默认值等于把合同事实源又复制一份。
 */
export function resolveRepoRoot(startDir?: string): string {
  if (cachedRepoRoot) return cachedRepoRoot;
  const fromEnv = process.env.CLOUD_EXPORT_REPO_ROOT;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    const candidate = resolve(fromEnv.trim());
    if (existsSync(join(candidate, 'contracts', 'cloud-export.v1.json'))) {
      cachedRepoRoot = candidate;
      return candidate;
    }
    throw new Error('CLOUD_EXPORT_REPO_ROOT 指向的目录缺少 contracts/cloud-export.v1.json');
  }
  const starts: string[] = [];
  // 编译产物里 __dirname 存在；测试（ESM 语义）里不存在，退化为工作目录。
  if (typeof __dirname === 'string' && __dirname) starts.push(__dirname);
  starts.push(startDir ?? process.cwd());
  starts.push(process.cwd());
  for (const start of starts) {
    let current = resolve(start);
    for (let depth = 0; depth < 12; depth += 1) {
      if (existsSync(join(current, 'contracts', 'cloud-export.v1.json'))) {
        cachedRepoRoot = current;
        return current;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  throw new Error('无法定位仓库根目录（缺少 contracts/cloud-export.v1.json）');
}

export function repoPath(...segments: string[]): string {
  return join(resolveRepoRoot(), ...segments);
}

function contractModule(): ContractModule {
  if (cachedModule) return cachedModule;
  const loaded = loadCjs<ContractModule>(repoPath('scripts', 'cloud-export-contract.cjs'));
  cachedModule = loaded;
  return loaded;
}

export function loadCloudExportContract(): CloudExportContract {
  if (cachedContract) return cachedContract;
  cachedContract = contractModule().loadContract();
  return cachedContract;
}

/** 仅测试使用：改过合同或改了 CLOUD_EXPORT_REPO_ROOT 后重置缓存。 */
export function resetCloudExportContractCache(): void {
  cachedRepoRoot = null;
  cachedContract = null;
  cachedModule = null;
}

export function exportErrorSpec(code: string): ExportErrorSpec {
  const contract = loadCloudExportContract();
  const spec = contract.errorCodes[code];
  if (spec && Number.isInteger(spec.status)) return spec;
  return { status: 500, meaning: '未登记错误码', retryable: false };
}

/**
 * 统一构造合同错误：HTTP 状态与错误码来自合同，消息可覆盖。
 * 未登记的错误码按 500 处理，避免「随便编一个码就当成 4xx」。
 */
export function exportError(
  code: string,
  message?: string,
  details?: Record<string, unknown>,
): AppError {
  const spec = exportErrorSpec(code);
  return new AppError(spec.status, code, message || spec.meaning || '云端导出请求失败。', details);
}

export function computeSpecDigest(request: unknown): string {
  return contractModule().computeSpecDigest(loadCloudExportContract(), request);
}

export function canonicalJson(value: unknown): string {
  return contractModule().canonicalJson(value);
}

export function inspectApiBaseUrl(
  rawUrl: unknown,
): { ok: true; host: string } | { ok: false; code: string; message: string } {
  return contractModule().inspectApiBaseUrl(rawUrl);
}

export function validateExportRequest(
  request: unknown,
  options?: Record<string, unknown>,
): { ok: true; specDigest: string; jobKey: string } | {
  ok: false;
  code: string;
  message: string;
  details: Record<string, unknown> | null;
} {
  return contractModule().validateExportRequest(request, options);
}

/** Composer 的 Plan 摘要（与本地导出同一个函数，不另写一套）。 */
export function compositionPlanDigest(plan: unknown): string {
  const digest = loadCjs<{ planDigest(plan: unknown): string }>(repoPath('scripts', 'composer', 'digest.cjs'));
  return digest.planDigest(plan);
}

export function isTerminalState(state: string): boolean {
  return loadCloudExportContract().response.terminalStates.includes(state);
}

export function jobStates(): string[] {
  return loadCloudExportContract().response.states;
}
