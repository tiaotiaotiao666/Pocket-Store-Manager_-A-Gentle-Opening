'use strict';

/**
 * C0-C：cloud-export.v1 合同回归。
 *
 * 覆盖派工单要求的五类用例：合法、非法、边界、幂等、版本冲突。
 * 只读合同 JSON + 纯函数校验器，不联网、不写文件、不创建云资源。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  checkContract,
  computeSpecDigest,
  loadContract,
  resolveIdempotency,
  validateExportRequest,
} = require('../scripts/cloud-export-contract.cjs');

const contract = loadContract();

/** 构造一份完全合法的导出请求；单测再按需破坏某个字段。 */
function validRequest(overrides = {}) {
  const base = {
    contractVersion: contract.contractVersion,
    requestId: 'req_00000001',
    commandId: 'cmd_00000001',
    projectId: 'p_abcdefgh1234',
    projectRevision: 7,
    sourceKind: 'local-project-json',
    store: {
      storeId: 'store-preview-9f2c1a',
      storeConfigVersion: 12,
      catalogVersion: 34,
      environment: 'preview',
    },
    template: {
      templateId: 'ordering-base',
      templateVersion: '1.0.0',
      recipeId: 'recipe-default',
      recipeDigest: `sha256:${'1'.repeat(64)}`,
      registryId: 'registry-local',
      registryDigest: `sha256:${'2'.repeat(64)}`,
      compositionPlanDigest: `sha256:${'3'.repeat(64)}`,
      lockDigest: `sha256:${'4'.repeat(64)}`,
    },
    media: {
      posterAssetId: 'asset-poster-01',
      posterSha256: '5'.repeat(64),
      mimeType: 'image/png',
    },
    appid: { postProcess: 'project.json' },
    runtime: {
      apiBaseUrl: 'https://api.example.com',
      environment: 'development',
      mode: 'development',
    },
  };
  const merged = { ...base, ...overrides };
  merged.specDigest = computeSpecDigest(contract, merged);
  return merged;
}

test('合同文件自洽：状态、错误码、摘要覆盖与禁止项一致', () => {
  const result = checkContract(contract);
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.equal(contract.authority.editSourceOfTruth, 'local-project-json');
  assert.equal(contract.authority.autoWriteBack, false);
  assert.equal(contract.authority.realtimeDualWrite, false);
  assert.equal(contract.media.referenceImageCandidatesAllowed, false);
  assert.equal(contract.runtime.userSuppliedBaseUrlAllowed, false);
  assert.deepEqual(contract.response.states.slice().sort(), [
    'cancelled',
    'failed',
    'queued',
    'reconciling',
    'running',
    'succeeded',
  ]);
});

test('合法请求通过，且 specDigest 与内容一致', () => {
  const request = validRequest();
  const result = validateExportRequest(request, { contract });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.specDigest, request.specDigest);
  assert.equal(result.jobKey, `${request.commandId}::${request.specDigest}`);
});

test('非法请求：命中禁止字段、未登记字段与缺失绑定', () => {
  const forbidden = validateExportRequest(validRequest({ command: 'rm -rf /' }), { contract });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.code, 'EXPORT_NOT_ALLOWED_SOURCE');
  assert.deepEqual(forbidden.details.fields, ['command']);

  const baseUrlOverride = validateExportRequest(validRequest({ apiBaseUrlOverride: 'http://127.0.0.1:3000' }), { contract });
  assert.equal(baseUrlOverride.code, 'EXPORT_NOT_ALLOWED_SOURCE');

  const noStore = validRequest();
  delete noStore.store;
  const storeResult = validateExportRequest(noStore, { contract });
  assert.equal(storeResult.ok, false);
  assert.equal(storeResult.code, 'EXPORT_STORE_BINDING_MISSING');

  const noTemplateDigest = validRequest({
    template: { ...validRequest().template, lockDigest: undefined },
  });
  const templateResult = validateExportRequest(noTemplateDigest, { contract });
  assert.equal(templateResult.ok, false);
  assert.equal(templateResult.code, 'EXPORT_INCOMPATIBLE');
  assert.ok(templateResult.details.fields.includes('lockDigest'));
});

test('边界：生产店禁止演示店/预览店；HTTPS 与非回环强制；生产必须 production 模式', () => {
  const demo = validRequest({
    store: { storeId: 'store-demo-001', storeConfigVersion: 1, catalogVersion: 1, environment: 'production' },
    runtime: { apiBaseUrl: 'https://api.example.com', environment: 'production', mode: 'production' },
  });
  assert.equal(validateExportRequest(demo, { contract }).code, 'EXPORT_STORE_BINDING_MISSING');

  const previewInProduction = validRequest({
    store: { storeId: 'store-preview-9f2c1a', storeConfigVersion: 1, catalogVersion: 1, environment: 'production' },
    runtime: { apiBaseUrl: 'https://api.example.com', environment: 'production', mode: 'production' },
  });
  assert.equal(validateExportRequest(previewInProduction, { contract }).code, 'EXPORT_STORE_BINDING_MISSING');

  const httpUrl = validRequest({
    runtime: { apiBaseUrl: 'http://api.example.com', environment: 'development', mode: 'development' },
  });
  assert.equal(validateExportRequest(httpUrl, { contract }).code, 'EXPORT_INCOMPATIBLE');

  const loopback = validRequest({
    runtime: { apiBaseUrl: 'https://127.0.0.1:3000', environment: 'development', mode: 'development' },
  });
  assert.equal(validateExportRequest(loopback, { contract }).code, 'EXPORT_INCOMPATIBLE');

  const privateIp = validRequest({
    runtime: { apiBaseUrl: 'https://192.168.1.9', environment: 'development', mode: 'development' },
  });
  assert.equal(validateExportRequest(privateIp, { contract }).code, 'EXPORT_INCOMPATIBLE');

  const productionWithDevMode = validRequest({
    store: { storeId: 'store-real-77', storeConfigVersion: 3, catalogVersion: 4, environment: 'production' },
    runtime: { apiBaseUrl: 'https://api.example.com', environment: 'production', mode: 'development' },
  });
  assert.equal(validateExportRequest(productionWithDevMode, { contract }).code, 'EXPORT_INCOMPATIBLE');

  const realProduction = validRequest({
    store: { storeId: 'store-real-77', storeConfigVersion: 3, catalogVersion: 4, environment: 'production' },
    runtime: { apiBaseUrl: 'https://api.example.com', environment: 'production', mode: 'production' },
  });
  assert.equal(validateExportRequest(realProduction, { contract }).ok, true);

  const negativeRevision = validRequest({ projectRevision: -1 });
  assert.equal(validateExportRequest(negativeRevision, { contract }).ok, false);
});

test('幂等：同 commandId 同摘要复用同一 job；摘要不同即冲突', () => {
  const request = validRequest();
  const created = resolveIdempotency(null, request, contract);
  assert.equal(created.ok, true);
  assert.equal(created.action, 'create');

  const existing = { commandId: request.commandId, specDigest: request.specDigest, jobId: 'job_abcdef12', artifactId: 'art_abcdef12' };
  const reused = resolveIdempotency(existing, request, contract);
  assert.equal(reused.ok, true);
  assert.equal(reused.action, 'reuse');
  assert.equal(reused.jobId, 'job_abcdef12');

  // 内容变了（projectRevision +1），摘要随之变化 → 同一 commandId 冲突。
  const changed = validRequest({ projectRevision: 8 });
  const conflict = resolveIdempotency(existing, changed, contract);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'EXPORT_SPEC_CONFLICT');
});

test('版本冲突与过期：contractVersion 不匹配、specDigest 与内容不一致', () => {
  const wrongVersion = validRequest({ contractVersion: 'cloud-export.v2' });
  const versionResult = validateExportRequest(wrongVersion, { contract });
  assert.equal(versionResult.ok, false);
  assert.equal(versionResult.code, 'EXPORT_VERSION_CONFLICT');

  const tampered = validRequest();
  tampered.store = { ...tampered.store, catalogVersion: 99 };
  const expired = validateExportRequest(tampered, { contract });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'EXPORT_SPEC_EXPIRED');
  assert.notEqual(expired.details.actual, expired.details.expected);

  const stale = validateExportRequest(validRequest(), {
    contract,
    expectedSpecDigest: `sha256:${'f'.repeat(64)}`,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'EXPORT_SPEC_EXPIRED');
});

test('同一内容的字段顺序不影响 specDigest（规范化）', () => {
  const first = validRequest();
  const second = JSON.parse(JSON.stringify(first));
  const reordered = {
    runtime: second.runtime,
    media: second.media,
    template: second.template,
    store: second.store,
    specDigest: second.specDigest,
    sourceKind: second.sourceKind,
    projectRevision: second.projectRevision,
    projectId: second.projectId,
    commandId: second.commandId,
    requestId: second.requestId,
    appid: second.appid,
    contractVersion: second.contractVersion,
  };
  assert.equal(computeSpecDigest(contract, first), computeSpecDigest(contract, reordered));
});
