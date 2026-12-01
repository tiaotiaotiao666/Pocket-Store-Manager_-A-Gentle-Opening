'use strict';

const { createHash } = require('node:crypto');
const { isIP } = require('node:net');
const { loadContract, computeSpecDigest, validateExportRequest } = require('../scripts/cloud-export-contract.cjs');
const { planDigest } = require('../scripts/composer/digest.cjs');
const { loadRegistryForCompose, validateComposition } = require('../scripts/composer/index.cjs');
const { resolvePlan } = require('../scripts/composer/resolve.cjs');
const { buildLock } = require('../scripts/composer/lock.cjs');

const contract = loadContract();
const PREVIEW_ORIGIN = 'https://kirnefp4-3000.devbridge-s2.hwtunnel.com';

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function pick(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !allowed.includes(key))) fail('CLOUD_INPUT_INVALID');
  return input;
}

function id(kind, value) {
  return typeof value === 'string' && new RegExp(contract.ids[kind].pattern).test(value);
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function cloudOrigin(raw, testLoopback = false) {
  let url;
  try { url = new URL(raw); } catch { fail('CLOUD_ORIGIN_INVALID'); }
  const host = url.hostname.replace(/\.$/, '');
  const test = testLoopback && host === '127.0.0.1' && url.protocol === 'http:';
  if ((!test && (url.protocol !== 'https:' || isIP(host.replace(/^\[|\]$/g, ''))
      || !host.includes('.') || /(?:^|\.)localhost$/.test(host))) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) fail('CLOUD_ORIGIN_INVALID');
  return url.origin;
}

function storeBinding(input) {
  const { storeId, storeConfigVersion, catalogVersion } = pick(input, ['storeId', 'storeConfigVersion', 'catalogVersion']);
  if (!id('storeId', storeId) || contract.store.demoStoreIds.includes(storeId)
      || storeId.startsWith(contract.store.previewStorePrefix)
      || ![storeConfigVersion, catalogVersion].every((version) => Number.isSafeInteger(version) && version >= 0)) {
    fail('EXPORT_STORE_BINDING_MISSING');
  }
  return { storeId, storeConfigVersion, catalogVersion, environment: 'production' };
}

function buildRequest({ localId, projectId, revision, plan, binding, runtimeOrigin }) {
  if (!plan || typeof plan !== 'object' || plan.frontendPack || plan.recipeFallback) fail('CLOUD_PLAN_UNSUPPORTED');
  if (Buffer.byteLength(JSON.stringify(plan)) > contract.request.limits.maxBodyBytes / 2) fail('CLOUD_INPUT_INVALID');
  const store = storeBinding(binding);
  const apiBaseUrl = `${runtimeOrigin}/api/v1`;
  const compositionPlan = { ...plan, apiBinding: { contract: 'storefront.v1', baseUrl: apiBaseUrl } };
  const loaded = loadRegistryForCompose({});
  if (!loaded.ok) fail('CLOUD_PLAN_INVALID');
  const checked = validateComposition(compositionPlan, { loaded });
  if (!checked.ok) fail('CLOUD_PLAN_INVALID');
  const recipe = loaded.assets.find((asset) => asset.kind === 'recipe'
    && asset.id === compositionPlan.planId && asset.version === compositionPlan.planVersion);
  const graph = resolvePlan(compositionPlan, loaded, { onlineRecipe: recipe?.stage === 'direct' });
  if (!recipe || !graph.ok) fail('CLOUD_PLAN_INVALID');
  const lock = buildLock(graph, { loaded, planDigest: checked.planDigest,
    registryDigest: loaded.registryDigest, backendVersions: {
      storeConfigVersion: store.storeConfigVersion, configVersion: store.storeConfigVersion, catalogVersion: store.catalogVersion,
    } });
  if (!lock.ok) fail('CLOUD_PLAN_INVALID');
  const request = {
    contractVersion: contract.contractVersion,
    projectId,
    projectRevision: revision,
    sourceKind: 'local-composer-plan',
    store,
    template: {
      templateId: compositionPlan.baseTemplate.id,
      templateVersion: compositionPlan.baseTemplate.version,
      recipeId: recipe.id,
      recipeDigest: recipe.integrity,
      registryId: loaded.registry.registryId || 'registry-default',
      registryDigest: loaded.registryDigest,
      compositionPlanDigest: planDigest(compositionPlan),
      lockDigest: lock.lockDigest,
      compositionPlan,
    },
    media: { posterAssetId: 'none' },
    appid: { postProcess: 'none' },
    runtime: { apiBaseUrl, environment: 'production', mode: 'production' },
    client: { surface: 'desktop' },
  };
  request.specDigest = computeSpecDigest(contract, request);
  request.commandId = `desktop-${digest(`${localId}:${request.specDigest}`)}`;
  request.requestId = request.commandId;
  const validation = validateExportRequest(request, { contract });
  if (!validation.ok) fail(validation.code);
  return request;
}

module.exports = { contract, PREVIEW_ORIGIN, fail, pick, id, digest, cloudOrigin, storeBinding, buildRequest };
