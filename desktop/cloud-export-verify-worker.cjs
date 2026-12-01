'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { verifyArtifact } = require('../scripts/composer/artifact-verify.cjs');

function verify({ zipPath, workRoot, expected }) {
  const result = verifyArtifact({ zipPath, workRoot, expected });
  if (!result.ok) return { ok: false, code: result.code };
  const { binding, extractDir } = result;
  if (result.fileCount !== expected.fileCount || binding.schemaVersion !== 'cloud-export.binding.v1'
      || binding.runtime?.apiBaseUrl !== expected.runtimeApiBaseUrl || binding.runtime?.environment !== 'production'
      || binding.runtime?.mode !== 'production' || binding.store?.environment !== 'production'
      || binding.composer?.mode !== 'production' || binding.composer?.fileCount !== expected.fileCount
      || binding.composer?.specPlanDigest !== expected.specPlanDigest) {
    return { ok: false, code: 'ARTIFACT_IDENTITY_MISMATCH' };
  }
  // Composer emits a JSON literal inside a module wrapper. Inspect it as data, never import ZIP code.
  let config;
  try {
    const raw = fs.readFileSync(path.join(extractDir, 'config', 'store.generated.js'), 'utf8');
    const match = /^\/\/[^\n]*\r?\nmodule\.exports = (\{[\s\S]*\});\s*$/.exec(raw);
    config = match ? JSON.parse(match[1]) : null;
  } catch {
    return { ok: false, code: 'ARTIFACT_CONFIG_MISMATCH' };
  }
  if (config?.store?.id !== expected.storeId || config.api?.baseUrl !== expected.runtimeApiBaseUrl
      || config.meta?.storeConfigVersion !== expected.storeConfigVersion
      || config.meta?.catalogVersion !== expected.catalogVersion || config.meta?.mode !== 'production') {
    return { ok: false, code: 'ARTIFACT_CONFIG_MISMATCH' };
  }
  return { ok: true, extractDir, zipSha256: result.zipSha256, treeSha256: result.treeSha256 };
}

try {
  parentPort.postMessage(verify(workerData));
} catch {
  parentPort.postMessage({ ok: false, code: 'ARTIFACT_VERIFY_FAILED' });
}
