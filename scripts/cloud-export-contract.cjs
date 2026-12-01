#!/usr/bin/env node
'use strict';

/**
 * cloud-export.v1 合同校验器（纯函数，零依赖，不联网、不写文件）。
 *
 * 事实源唯一：contracts/cloud-export.v1.json。
 * 本脚本只回答两件事：
 *   1. 合同文件自身是否自洽（`--check`）；
 *   2. 一个导出请求是否符合合同（`validateExportRequest`），并算出规范化 specDigest。
 *
 * 本阶段不实现 Worker / ZIP 上传 / 云导出 UI；这里只冻结合同与判定规则，
 * 让后续实现只能照着这份规则写，避免各写一份同义常量。
 */

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CONTRACT_PATH = path.join(__dirname, '..', 'contracts', 'cloud-export.v1.json');

function loadContract(filePath) {
  const target = filePath || CONTRACT_PATH;
  const raw = fs.readFileSync(target, 'utf8');
  return JSON.parse(raw);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 稳定序列化：键按字典序，去掉空白，保证同一内容不同顺序算出同一个摘要。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 只保留 specDigestCovers 列出的字段（其余字段不参与摘要）。 */
function pickSpecSubset(contract, request) {
  const covers = contract.digests.specDigestCovers;
  const source = isPlainObject(request) ? request : {};
  const subset = {};
  for (const key of covers) {
    if (source[key] !== undefined) subset[key] = source[key];
  }
  return subset;
}

function computeSpecDigest(contract, request) {
  return `sha256:${sha256Hex(canonicalJson(pickSpecSubset(contract, request)))}`;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const PRIVATE_IP = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

function inspectApiBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, code: 'EXPORT_INCOMPATIBLE', message: 'runtime.apiBaseUrl 必须是非空字符串' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: 'EXPORT_INCOMPATIBLE', message: 'runtime.apiBaseUrl 不是合法 URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'EXPORT_INCOMPATIBLE', message: 'runtime.apiBaseUrl 必须是 HTTPS' };
  }
  const host = parsed.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) {
    return { ok: false, code: 'EXPORT_INCOMPATIBLE', message: 'runtime.apiBaseUrl 不能指向回环地址' };
  }
  if (PRIVATE_IP.test(host)) {
    return { ok: false, code: 'EXPORT_INCOMPATIBLE', message: 'runtime.apiBaseUrl 不能指向内网地址' };
  }
  return { ok: true, host };
}

function missingKeys(object, keys) {
  const source = isPlainObject(object) ? object : {};
  return keys.filter((key) => source[key] === undefined || source[key] === null || source[key] === '');
}

function unknownKeys(object, allowed) {
  const source = isPlainObject(object) ? object : {};
  return Object.keys(source).filter((key) => !allowed.includes(key));
}

function fail(code, message, details) {
  return { ok: false, code, message, details: details || null };
}

function matchesPattern(value, spec) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return new RegExp(spec.pattern).test(value.trim());
}

/**
 * 校验一个导出请求。
 *
 * @param {object} request 待校验请求
 * @param {{contract?: object, expectedContractVersion?: string, expectedSpecDigest?: string}} [options]
 * @returns {{ok: true, specDigest: string, jobKey: string} | {ok: false, code: string, message: string, details: object|null}}
 */
function validateExportRequest(request, options) {
  const opts = options || {};
  const contract = opts.contract || loadContract();
  if (!isPlainObject(request)) return fail('EXPORT_NOT_ALLOWED_SOURCE', '请求必须是 JSON 对象');

  // 1. 合同禁止的字段优先判定：出现即拒绝，绝不「忽略掉继续」。
  const forbiddenHit = contract.forbidden.fields.filter((key) => request[key] !== undefined);
  if (forbiddenHit.length) {
    return fail('EXPORT_NOT_ALLOWED_SOURCE', '请求包含合同禁止的字段', { fields: forbiddenHit });
  }

  // 2. 契约版本：只接受当前版本，避免新旧客户端各按自己的语义提交。
  const expectedVersion = opts.expectedContractVersion || contract.contractVersion;
  if (request.contractVersion !== expectedVersion) {
    return fail('EXPORT_VERSION_CONFLICT', `contractVersion 必须是 ${expectedVersion}`, {
      expected: expectedVersion,
      actual: request.contractVersion ?? null,
    });
  }

  const extraKeys = unknownKeys(request, contract.request.allowedKeys);
  if (extraKeys.length) {
    return fail('EXPORT_NOT_ALLOWED_SOURCE', '请求包含未登记字段', { fields: extraKeys });
  }

  // 门店绑定先判：它有独立错误码（禁止静默回退共享演示店），
  // 不能被通用「缺少必填字段」吞成 EXPORT_INCOMPATIBLE。
  const store = request.store;
  const storeMissing = missingKeys(store, contract.store.requiredKeys);
  if (storeMissing.length) {
    return fail('EXPORT_STORE_BINDING_MISSING', '缺少显式门店绑定，禁止回退共享演示店', { fields: storeMissing });
  }
  const storeExtra = unknownKeys(store, contract.store.allowedKeys);
  if (storeExtra.length) return fail('EXPORT_NOT_ALLOWED_SOURCE', 'store 含未登记字段', { fields: storeExtra });
  if (!matchesPattern(store.storeId, contract.ids.storeId)) {
    return fail('EXPORT_STORE_BINDING_MISSING', 'storeId 格式不合法', { field: 'storeId' });
  }
  if (!contract.store.environment.includes(store.environment)) {
    return fail('EXPORT_INCOMPATIBLE', 'store.environment 只能是 preview / production', { field: 'store.environment' });
  }
  if (store.environment === 'production') {
    if (contract.store.forbidsSharedDemoStoreInProduction && contract.store.demoStoreIds.includes(store.storeId)) {
      return fail('EXPORT_STORE_BINDING_MISSING', '生产导出禁止使用共享演示店', { field: 'storeId' });
    }
    if (contract.store.forbidsPreviewStoreInProduction && store.storeId.startsWith(contract.store.previewStorePrefix)) {
      return fail('EXPORT_STORE_BINDING_MISSING', '生产导出禁止使用预览店', { field: 'storeId' });
    }
  }

  const missing = missingKeys(request, contract.request.requiredKeys);
  if (missing.length) {
    return fail('EXPORT_INCOMPATIBLE', '请求缺少必填字段', { fields: missing });
  }

  // 3. 幂等与身份 id。
  for (const key of ['requestId', 'commandId', 'projectId']) {
    if (!matchesPattern(request[key], contract.ids[key])) {
      return fail('EXPORT_INCOMPATIBLE', `${key} 格式不合法`, { field: key });
    }
  }
  if (!contract.request.sourceKinds.includes(request.sourceKind)) {
    return fail('EXPORT_INCOMPATIBLE', 'sourceKind 不受支持', { field: 'sourceKind' });
  }
  const revision = request.projectRevision;
  const revisionSpec = contract.snapshot.projectRevision;
  if (!Number.isInteger(revision) || revision < revisionSpec.minimum) {
    return fail('EXPORT_INCOMPATIBLE', 'projectRevision 必须是非负整数', { field: 'projectRevision' });
  }

  // 4. 模板 / Recipe / Registry / CompositionPlan-Lock 身份与摘要。
  const template = request.template;
  const templateMissing = missingKeys(template, contract.template.requiredKeys);
  if (templateMissing.length) {
    return fail('EXPORT_INCOMPATIBLE', '模板/Recipe/Registry/Plan-Lock 身份不完整', { fields: templateMissing });
  }
  const templateExtra = unknownKeys(template, contract.template.allowedKeys);
  if (templateExtra.length) return fail('EXPORT_NOT_ALLOWED_SOURCE', 'template 含未登记字段', { fields: templateExtra });
  for (const key of ['recipeDigest', 'registryDigest', 'compositionPlanDigest', 'lockDigest']) {
    if (!matchesPattern(template[key], { pattern: contract.template.digestPattern })) {
      return fail('EXPORT_INCOMPATIBLE', `${key} 必须是 sha256 摘要`, { field: key });
    }
  }

  // 6. 海报资产与媒体摘要。
  const media = request.media;
  const mediaMissing = missingKeys(media, contract.media.requiredKeys);
  if (mediaMissing.length) return fail('EXPORT_INCOMPATIBLE', '缺少海报资产绑定', { fields: mediaMissing });
  const mediaExtra = unknownKeys(media, contract.media.allowedKeys);
  if (mediaExtra.length) return fail('EXPORT_NOT_ALLOWED_SOURCE', 'media 含未登记字段', { fields: mediaExtra });
  if (!matchesPattern(media.posterAssetId, contract.ids.posterAssetId)) {
    return fail('EXPORT_INCOMPATIBLE', 'posterAssetId 格式不合法', { field: 'posterAssetId' });
  }
  if (media.posterSha256 !== undefined && !matchesPattern(media.posterSha256, { pattern: contract.media.digestPattern })) {
    return fail('EXPORT_INCOMPATIBLE', 'posterSha256 必须是 sha256 摘要', { field: 'posterSha256' });
  }
  if (media.mimeType !== undefined && !contract.media.allowedMimeTypes.includes(media.mimeType)) {
    return fail('EXPORT_INCOMPATIBLE', 'media.mimeType 不受支持', { field: 'mimeType' });
  }

  // 7. AppID 后处理参数。
  const appid = request.appid;
  const appidMissing = missingKeys(appid, contract.appid.requiredKeys);
  if (appidMissing.length) return fail('EXPORT_INCOMPATIBLE', '缺少 AppID 后处理参数', { fields: appidMissing });
  const appidExtra = unknownKeys(appid, contract.appid.allowedKeys);
  if (appidExtra.length) return fail('EXPORT_NOT_ALLOWED_SOURCE', 'appid 含未登记字段', { fields: appidExtra });
  if (!contract.appid.allowedValues.includes(appid.postProcess)) {
    return fail('EXPORT_INCOMPATIBLE', 'appid.postProcess 取值不受支持', { field: 'postProcess' });
  }

  // 8. 运行环境：apiBaseUrl 只能 HTTPS 非回环；生产必须 production。
  const runtime = request.runtime;
  const runtimeMissing = missingKeys(runtime, contract.runtime.requiredKeys);
  if (runtimeMissing.length) return fail('EXPORT_INCOMPATIBLE', '缺少运行环境信息', { fields: runtimeMissing });
  const runtimeExtra = unknownKeys(runtime, contract.runtime.allowedKeys);
  if (runtimeExtra.length) return fail('EXPORT_NOT_ALLOWED_SOURCE', 'runtime 含未登记字段', { fields: runtimeExtra });
  if (!contract.runtime.environment.includes(runtime.environment)) {
    return fail('EXPORT_INCOMPATIBLE', 'runtime.environment 只能是 development / production', { field: 'environment' });
  }
  if (!contract.runtime.mode.includes(runtime.mode)) {
    return fail('EXPORT_INCOMPATIBLE', 'runtime.mode 只能是 development / production', { field: 'mode' });
  }
  const urlCheck = inspectApiBaseUrl(runtime.apiBaseUrl);
  if (!urlCheck.ok) return fail(urlCheck.code, urlCheck.message, { field: 'apiBaseUrl' });
  if (contract.runtime.productionRequiresProductionMode) {
    if (runtime.environment === 'production' && runtime.mode !== 'production') {
      return fail('EXPORT_INCOMPATIBLE', '生产环境必须使用 production 模式', { field: 'mode' });
    }
    if (store.environment === 'production' && runtime.environment !== 'production') {
      return fail('EXPORT_INCOMPATIBLE', '门店环境为生产时，runtime.environment 也必须是 production', {
        field: 'environment',
      });
    }
  }

  // 9. specDigest 必须与规范化内容一致：内容变了摘要就变，旧摘要即过期。
  const specDigest = computeSpecDigest(contract, request);
  if (request.specDigest !== specDigest) {
    return fail('EXPORT_SPEC_EXPIRED', 'specDigest 与请求内容不一致：本地文档在生成快照后被修改', {
      expected: specDigest,
      actual: request.specDigest ?? null,
    });
  }
  if (opts.expectedSpecDigest && opts.expectedSpecDigest !== specDigest) {
    return fail('EXPORT_SPEC_EXPIRED', '提交的 specDigest 已不是最新快照', { expected: opts.expectedSpecDigest });
  }

  return { ok: true, specDigest, jobKey: `${request.commandId}::${specDigest}` };
}

/**
 * 幂等判定：同一 commandId 同一 specDigest 复用同一 job；同一 commandId 不同摘要即冲突。
 */
function resolveIdempotency(existing, request, contract) {
  const digest = computeSpecDigest(contract || loadContract(), request);
  if (!existing) return { ok: true, action: 'create', specDigest: digest };
  if (existing.specDigest === digest) {
    return { ok: true, action: 'reuse', specDigest: digest, jobId: existing.jobId || null, artifactId: existing.artifactId || null };
  }
  return fail('EXPORT_SPEC_CONFLICT', '同一 commandId 提交了不同的 specDigest', {
    commandId: request.commandId,
    existingSpecDigest: existing.specDigest,
    newSpecDigest: digest,
  });
}

/** 合同文件自洽性检查（`--check`）。 */
function checkContract(contract) {
  const problems = [];
  const c = contract || {};
  if (c.contractVersion !== 'cloud-export.v1') problems.push('contractVersion 必须是 cloud-export.v1');
  const states = c.response && c.response.states;
  for (const required of ['queued', 'running', 'succeeded', 'failed', 'reconciling', 'cancelled']) {
    if (!Array.isArray(states) || !states.includes(required)) problems.push(`response.states 缺少 ${required}`);
  }
  const terminal = (c.response && c.response.terminalStates) || [];
  for (const state of terminal) {
    if (!states.includes(state)) problems.push(`terminalStates 含未知状态 ${state}`);
  }
  const requiredErrors = [
    'EXPORT_SPEC_EXPIRED',
    'EXPORT_SPEC_CONFLICT',
    'EXPORT_VERSION_CONFLICT',
    'EXPORT_FORBIDDEN',
    'EXPORT_INCOMPATIBLE',
    'EXPORT_STORE_BINDING_MISSING',
    'EXPORT_QUOTA_EXCEEDED',
    'EXPORT_UPSTREAM_FAILED',
  ];
  for (const code of requiredErrors) {
    if (!c.errorCodes || !c.errorCodes[code]) problems.push(`errorCodes 缺少 ${code}`);
    else if (!Number.isInteger(c.errorCodes[code].status)) problems.push(`errorCodes.${code}.status 必须是整数`);
  }
  const covers = (c.digests && c.digests.specDigestCovers) || [];
  for (const key of c.request ? c.request.requiredKeys : []) {
    if (!covers.includes(key) && key !== 'contractVersion' && key !== 'requestId' && key !== 'commandId' && key !== 'specDigest') {
      problems.push(`specDigestCovers 缺少必填字段 ${key}`);
    }
  }
  if (c.authority && c.authority.autoWriteBack !== false) problems.push('authority.autoWriteBack 必须为 false');
  if (c.authority && c.authority.editSourceOfTruth !== 'local-project-json') {
    problems.push('authority.editSourceOfTruth 必须是 local-project-json');
  }
  if (c.media && c.media.referenceImageCandidatesAllowed !== false) {
    problems.push('media.referenceImageCandidatesAllowed 必须为 false');
  }
  if (c.runtime && c.runtime.userSuppliedBaseUrlAllowed !== false) {
    problems.push('runtime.userSuppliedBaseUrlAllowed 必须为 false');
  }
  return { ok: problems.length === 0, problems };
}

function main(argv) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--check')) {
    const result = checkContract(loadContract());
    if (!result.ok) {
      console.error('cloud-export.v1 合同自洽性检查失败：');
      for (const problem of result.problems) console.error(`- ${problem}`);
      return 1;
    }
    console.log('cloud-export.v1 合同自洽性检查通过');
    return 0;
  }
  console.log('用法：node scripts/cloud-export-contract.cjs --check');
  return 0;
}

module.exports = {
  CONTRACT_PATH,
  canonicalJson,
  checkContract,
  computeSpecDigest,
  inspectApiBaseUrl,
  loadContract,
  resolveIdempotency,
  sha256Hex,
  validateExportRequest,
};

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}
