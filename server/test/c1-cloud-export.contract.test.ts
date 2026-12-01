/**
 * C1 合同层测试（不需要数据库）。
 *
 * 目标：证明「合同是唯一事实源」这句话在实现里成立——校验、错误码状态、id 形状、
 * specDigest 覆盖范围都直接来自 contracts/cloud-export.v1.json 与 scripts/cloud-export-contract.cjs。
 */

import { describe, expect, it } from 'vitest';

import {
  computeSpecDigest,
  exportError,
  exportErrorSpec,
  loadCloudExportContract,
  validateExportRequest,
} from '../src/cloud-export/cloud-export.contract';
import { createCloudId } from '../src/cloud-export/ids';
import { loadCjs } from '../src/cloud-export/cjs-loader';
import { REPO_ROOT, buildExportRequest, loadCompositionPlan } from './helpers/c1-cloud-export';
import { resolve } from 'node:path';

interface ContractChecker {
  checkContract(contract: unknown): { ok: boolean; problems: string[] };
}

const checker = loadCjs<ContractChecker>(resolve(REPO_ROOT, 'scripts', 'cloud-export-contract.cjs'));
const contract = loadCloudExportContract();

describe('cloud-export.v1 合同自洽性', () => {
  it('合同文件自检通过', () => {
    const result = checker.checkContract(contract);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('每个错误码都登记了整数 HTTP 状态', () => {
    const entries = Object.entries(contract.errorCodes);
    expect(entries.length).toBeGreaterThan(10);
    for (const [code, spec] of entries) {
      expect(Number.isInteger(spec.status), `${code} 缺少整数 status`).toBe(true);
      expect(spec.status).toBeGreaterThanOrEqual(400);
    }
  });

  it('C1 新增错误码与实现映射一致', () => {
    expect(exportErrorSpec('EXPORT_STORAGE_UNAVAILABLE').status).toBe(503);
    expect(exportErrorSpec('EXPORT_STALE_ATTEMPT').status).toBe(409);
    expect(exportErrorSpec('EXPORT_COMPLETION_CONFLICT').status).toBe(409);
    expect(exportErrorSpec('EXPORT_JOB_STATE_INVALID').status).toBe(409);
    expect(exportErrorSpec('EXPORT_ARTIFACT_NOT_FOUND').status).toBe(404);
    expect(exportErrorSpec('EXPORT_PROJECT_NOT_FOUND').status).toBe(404);
    expect(exportErrorSpec('EXPORT_RATE_LIMITED').status).toBe(429);
    expect(exportErrorSpec('EXPORT_PROFILE_REQUIRED').status).toBe(403);
    expect(exportErrorSpec('EXPORT_ARTIFACT_VERIFY_FAILED').status).toBe(500);
    expect(exportErrorSpec('EXPORT_ZIP_FAILED').status).toBe(502);
  });

  it('exportError() 的 status 来自合同而不是硬编码', () => {
    const error = exportError('EXPORT_QUOTA_EXCEEDED');
    expect(error.status).toBe(429);
    expect(error.code).toBe('EXPORT_QUOTA_EXCEEDED');
    // 未登记错误码一律 500，避免“随便编个码就当 4xx”。
    expect(exportError('EXPORT_NOT_A_REGISTERED_CODE').status).toBe(500);
  });

  it('id 生成满足合同正则', () => {
    for (const [prefix, pattern] of [
      ['p', contract.ids.projectId.pattern],
      ['job', contract.ids.jobId.pattern],
      ['art', contract.ids.artifactId.pattern],
    ] as const) {
      for (let index = 0; index < 20; index += 1) {
        expect(new RegExp(pattern).test(createCloudId(prefix))).toBe(true);
      }
    }
  });
});

describe('请求校验与 specDigest', () => {
  const projectId = 'p_abcdefgh1234';
  const storeId = 'store-c1-test-a';

  it('合规请求通过校验，specDigest 与内容一一对应', () => {
    const request = buildExportRequest({ projectId, commandId: 'cmd-aaaaaaaa', storeId });
    const result = validateExportRequest(request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.specDigest).toBe(request.specDigest);
    // 同一内容重复计算必须稳定
    expect(computeSpecDigest(request)).toBe(request.specDigest);
  });

  it('CompositionPlan 参与 specDigest：改 Plan 即换摘要', () => {
    const plan = loadCompositionPlan();
    const base = buildExportRequest({ projectId, commandId: 'cmd-bbbbbbbb', storeId, plan });
    const changedPlan = { ...plan, planVersion: '9.9.9' };
    const changed = buildExportRequest({ projectId, commandId: 'cmd-bbbbbbbb', storeId, plan: changedPlan });
    expect(changed.specDigest).not.toBe(base.specDigest);
    // 摘要变了但请求里填的还是旧摘要 → 合同判为过期
    const stale = { ...changed, specDigest: base.specDigest };
    const result = validateExportRequest(stale);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('EXPORT_SPEC_EXPIRED');
  });

  it('compositionPlan 被合同放行（不被当成未登记字段）', () => {
    const request = buildExportRequest({ projectId, commandId: 'cmd-cccccccc', storeId });
    const template = request.template as Record<string, unknown>;
    expect(template.compositionPlan).toBeTruthy();
    const result = validateExportRequest(request);
    expect(result.ok).toBe(true);
  });

  it('合同禁止的字段被拒绝：上游 baseUrl 覆盖 / 服务器路径 / 命令', () => {
    for (const forbiddenField of ['apiBaseUrlOverride', 'serverPath', 'command', 'workerScript']) {
      const request = buildExportRequest({ projectId, commandId: 'cmd-dddddddd', storeId });
      const tampered = { ...request, [forbiddenField]: 'x' };
      const result = validateExportRequest(tampered);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.code).toBe('EXPORT_NOT_ALLOWED_SOURCE');
    }
  });

  it('runtime 内出现未登记字段同样被拒绝（例如 worker 参数）', () => {
    const request = buildExportRequest({ projectId, commandId: 'cmd-eeeeeeee', storeId });
    const runtime = { ...(request.runtime as Record<string, unknown>), workerParams: { concurrency: 8 } };
    const result = validateExportRequest({ ...request, runtime });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('EXPORT_NOT_ALLOWED_SOURCE');
  });

  it('生产门店禁止绑定共享演示店', () => {
    const request = buildExportRequest({ projectId, commandId: 'cmd-ffffffff', storeId: 'store-demo-001' });
    const result = validateExportRequest(request);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // 合同里演示店禁令的稳定错误码
    expect(['EXPORT_STORE_BINDING_MISSING', 'EXPORT_INCOMPATIBLE', 'EXPORT_NOT_ALLOWED_SOURCE']).toContain(result.code);
  });

  it('回环 / 明文 HTTP 的 apiBaseUrl 被拒绝', () => {
    for (const url of ['http://127.0.0.1:3000/api/v1', 'http://api.c1-store.test/api/v1', 'https://localhost/api/v1']) {
      const request = buildExportRequest({ projectId, commandId: 'cmd-gggggggg', storeId, apiBaseUrl: url });
      const result = validateExportRequest(request);
      expect(result.ok, `应拒绝 ${url}`).toBe(false);
    }
  });
});
