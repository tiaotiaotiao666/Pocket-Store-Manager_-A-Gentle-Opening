'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { contract, PREVIEW_ORIGIN, fail, pick, id, digest, cloudOrigin, storeBinding, buildRequest } = require('./cloud-export-spec.cjs');
const { Worker } = require('node:worker_threads');
const { DEFAULT_LIMITS } = require('../scripts/composer/zip.cjs');
const { treeSha256 } = require('../scripts/composer/digest.cjs');
const { applyAppid, APPID_RE } = require('./appid-postprocess.cjs');
const { openProjectInDevtools } = require('./devtools-launch.cjs');
const { alignCopyReportPath } = require('../scripts/wechat-devtools-run.cjs');

const ZIP_LIMIT = DEFAULT_LIMITS.maxTotalBytes + 16 * 1024 * 1024;
const BODY_LIMIT = contract.request.limits.maxBodyBytes;
const stageNames = new Set(['queued', 'running', 'compose', 'package', 'store', 'verifying', 'verify', 'succeeded', 'failed', 'reconciling', 'cancelled']);
const launchCodes = new Set(['DEVTOOLS_NOT_FOUND', 'DEVTOOLS_PORT_DISABLED', 'DEVTOOLS_LAUNCH_FAILED',
  'NOT_LOGGED_IN', 'SERVICE_PORT_DISABLED', 'APPID_INVALID', 'APPID_NOT_APPLIED', 'OUTPUT_VERIFY_FAILED',
  'APPID_VERIFY_FAILED', 'APPID_WRITE_FAILED', 'APPID_TARGET_MISSING', 'APPID_PATH_INVALID']);

function ownDir(parent, name, create = false) {
  const target = path.join(parent, name);
  if (create) {
    try { fs.mkdirSync(target, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(target) !== target) fail('CLOUD_LOCAL_PATH_INVALID');
  return target;
}

function readLocalJson(file, maxBytes = BODY_LIMIT) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) fail('CLOUD_LOCAL_PATH_INVALID');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function checkTree(dir) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, item.name);
    if (item.isDirectory()) checkTree(ownDir(dir, item.name));
    else if (!item.isFile() || fs.lstatSync(target).isSymbolicLink()) fail('CLOUD_LOCAL_TREE_CHANGED');
  }
}

function same(left, right) {
  return Object.keys(right).every((key) => left?.[key] === right[key]);
}

function projectView(value, token) {
  if (!id('projectId', value?.projectId) || !id('storeId', value?.storeId)) fail('CLOUD_RESPONSE_INVALID');
  const name = typeof value.name === 'string' && !value.name.includes(token) ? value.name.slice(0, 64) : value.projectId;
  return { projectId: value.projectId, storeId: value.storeId, name };
}

function jobView(raw, project, expected) {
  if (raw?.contractVersion !== contract.contractVersion || !id('jobId', raw.jobId)
      || !id('commandId', raw.commandId) || !id('specDigest', raw.specDigest)
      || !contract.response.states.includes(raw.state)
      || raw.projectId !== project.projectId || raw.storeId !== project.storeId
      || !same(raw, expected)) fail('CLOUD_JOB_IDENTITY_MISMATCH');
  const job = { jobId: raw.jobId, projectId: raw.projectId, storeId: raw.storeId, state: raw.state,
    specDigest: raw.specDigest, commandId: raw.commandId, reusedJob: raw.reusedJob === true,
    stage: stageNames.has(raw.progress?.stage) ? raw.progress.stage : raw.state,
    errorCode: raw.error ? (Object.hasOwn(contract.errorCodes, raw.error.code) ? raw.error.code : 'CLOUD_JOB_FAILED') : null };
  if (raw.state === 'succeeded') {
    if (!id('artifactId', raw.artifactId) || !id('zipSha256', raw.zipSha256) || !id('treeSha256', raw.treeSha256)
        || !Number.isSafeInteger(raw.bytes) || raw.bytes <= 0 || raw.bytes > ZIP_LIMIT
        || raw.artifactState !== 'active'
        || !Number.isSafeInteger(raw.fileCount) || raw.fileCount <= 0 || raw.fileCount >= DEFAULT_LIMITS.maxEntries) {
      fail('CLOUD_ARTIFACT_METADATA_INVALID');
    }
    Object.assign(job, { artifactId: raw.artifactId, zipSha256: raw.zipSha256, treeSha256: raw.treeSha256,
      bytes: raw.bytes, fileCount: raw.fileCount });
  }
  return job;
}

async function verifyInWorker(data, signal) {
  if (signal.aborted) fail('CLOUD_SCOPE_CHANGED');
  const worker = new Worker(path.join(__dirname, 'cloud-export-verify-worker.cjs'), { workerData: data });
  const abort = () => { void worker.terminate(); };
  signal.addEventListener('abort', abort, { once: true });
  let result;
  try {
    await new Promise((resolve, reject) => {
      worker.once('message', (message) => { result = message; });
      worker.once('error', reject);
      worker.once('exit', resolve);
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
  if (signal.aborted) fail('CLOUD_SCOPE_CHANGED');
  return result || { ok: false, code: 'ARTIFACT_VERIFY_FAILED' };
}

function createCloudExport(options) {
  const { userDataDir, testLoopback = false, senderAllowed = () => false } = options;
  const env = options.env || process.env;
  const fetchCloud = options.fetchCloud || globalThis.fetch;
  const runDevtools = options.runDevtools || openProjectInDevtools;
  let origin = null;
  try { origin = cloudOrigin(env.POCKET_CLOUD_EXPORT_ORIGIN ?? PREVIEW_ORIGIN, testLoopback); } catch (error) {
    if (testLoopback) throw error;
  }
  const runtimeOrigin = testLoopback ? cloudOrigin(options.testRuntimeOrigin) : origin;
  const submissions = new Map();
  const imports = new Map();
  let session = null;
  let scope = { localId: null, project: null, controller: new AbortController() };

  function switchScope(localId, project = null) {
    scope.controller.abort();
    scope = { localId, project, controller: new AbortController() };
    return scope;
  }

  function assertActive(captured) {
    if (scope !== captured) fail('CLOUD_SCOPE_CHANGED');
  }

  function localProject(localId) {
    const parent = ownDir(fs.realpathSync(userDataDir), 'projects');
    const doc = readLocalJson(path.join(ownDir(parent, localId), 'project.json'), 8 * BODY_LIMIT);
    if (doc.projectId !== localId || doc.schemaVersion !== 1) fail('CLOUD_LOCAL_PROJECT_MISSING');
    return doc;
  }

  function current(payload, keys, needProject = true) {
    const input = pick(payload, needProject ? ['localId', 'projectId', ...keys] : ['localId', ...keys]);
    if (!scope.localId || input.localId !== scope.localId || (needProject && input.projectId !== scope.project?.projectId)) {
      fail('CLOUD_SCOPE_CHANGED');
    }
    if (!session) fail('CLOUD_AUTH_REQUIRED');
    return input;
  }

  async function request(captured, endpoint, { method = 'GET', body, download = false } = {}) {
    if (!origin) fail('CLOUD_ORIGIN_INVALID');
    const auth = session;
    const headers = { Accept: download ? 'application/zip' : 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (auth) headers.Authorization = `Bearer ${auth.token}`;
    const signal = AbortSignal.any([captured.controller.signal, AbortSignal.timeout(download ? 120000 : 15000)]);
    let response;
    try {
      response = await fetchCloud(`${origin}/api/v1/cloud-export${endpoint}`, {
        method, headers, signal, redirect: 'error', ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      assertActive(captured);
      fail('CLOUD_NETWORK_ERROR');
    }
    assertActive(captured);
    if (response.ok && download) return response;
    let raw;
    try {
      const chunks = [];
      let size = 0;
      for await (const bytes of response.body || []) {
        size += bytes.byteLength;
        if (size > BODY_LIMIT) fail('CLOUD_RESPONSE_INVALID');
        chunks.push(bytes);
      }
      raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      assertActive(captured);
      if (response.ok) fail(error instanceof SyntaxError || error.code === 'CLOUD_RESPONSE_INVALID'
        ? 'CLOUD_RESPONSE_INVALID' : 'CLOUD_NETWORK_ERROR');
    }
    assertActive(captured);
    if (!response.ok) {
      if (response.status === 401 && auth) {
        session = null;
        switchScope(captured.localId);
        fail('CLOUD_AUTH_EXPIRED');
      }
      fail(Object.hasOwn(contract.errorCodes, raw?.code) ? raw.code : `CLOUD_HTTP_${response.status}`);
    }
    return raw;
  }

  function jobRoot(captured, jobId, create) {
    const localRoot = ownDir(fs.realpathSync(userDataDir), 'cloud-exports', create);
    const partition = digest(JSON.stringify([origin, session.ownerId, captured.localId, captured.project.projectId]));
    return ownDir(ownDir(localRoot, partition, create), jobId, create);
  }

  function receipt(captured, jobId) {
    if (!id('jobId', jobId)) fail('CLOUD_INPUT_INVALID');
    let saved;
    try { saved = readLocalJson(path.join(jobRoot(captured, jobId, false), 'task.json'), 4096); } catch { fail('CLOUD_TASK_NOT_LOCAL'); }
    if (!same(saved, { jobId, projectId: captured.project.projectId, storeId: captured.project.storeId })
        || !id('specDigest', saved.specDigest) || !id('commandId', saved.commandId) || !id('specDigest', saved.specPlanDigest)
        || saved.runtimeApiBaseUrl !== runtimeOrigin + '/api/v1'
        || ![saved.storeConfigVersion, saved.catalogVersion].every((version) => Number.isSafeInteger(version) && version >= 0)) fail('CLOUD_TASK_NOT_LOCAL');
    return saved;
  }

  function saveReceipt(captured, spec, job) {
    const saved = { jobId: job.jobId, projectId: job.projectId, storeId: job.storeId, specDigest: job.specDigest,
      commandId: job.commandId, storeConfigVersion: spec.store.storeConfigVersion, catalogVersion: spec.store.catalogVersion,
      runtimeApiBaseUrl: spec.runtime.apiBaseUrl, specPlanDigest: spec.template.compositionPlanDigest };
    const target = path.join(jobRoot(captured, job.jobId, true), 'task.json');
    try { fs.writeFileSync(target, JSON.stringify(saved), { flag: 'wx', mode: 0o600 }); } catch (error) {
      if (error.code !== 'EEXIST' || !same(receipt(captured, job.jobId), saved)) fail('CLOUD_JOB_IDENTITY_MISMATCH');
    }
    return saved;
  }

  async function readJob(captured, jobId, action) {
    const saved = receipt(captured, jobId);
    const raw = await request(captured, `/jobs/${jobId}${action ? `/${action}` : ''}`, { method: action ? 'POST' : 'GET' });
    return { ...jobView(raw, captured.project, { jobId, commandId: saved.commandId, specDigest: saved.specDigest }),
      storeConfigVersion: saved.storeConfigVersion, catalogVersion: saved.catalogVersion };
  }

  function imported(captured, job) {
    if (!job.artifactId) fail('CLOUD_ARTIFACT_NOT_READY');
    let instance;
    try { instance = ownDir(jobRoot(captured, job.jobId, false), job.artifactId); } catch (error) {
      if (error.code === 'ENOENT') fail('CLOUD_ARTIFACT_NOT_IMPORTED');
      throw error;
    }
    const provenance = readLocalJson(path.join(instance, 'source.json'), 4096);
    if (!same(provenance, { environment: origin, projectId: job.projectId, jobId: job.jobId,
      artifactId: job.artifactId, specDigest: job.specDigest, zipSha256: job.zipSha256, treeSha256: job.treeSha256,
      storeId: job.storeId, storeConfigVersion: job.storeConfigVersion, catalogVersion: job.catalogVersion })) {
      fail('CLOUD_LOCAL_TREE_CHANGED');
    }
    const projectPath = ownDir(instance, 'project');
    checkTree(projectPath);
    if (treeSha256(projectPath) !== `sha256:${job.treeSha256}`) fail('CLOUD_LOCAL_TREE_CHANGED');
    return { projectPath, instance };
  }

  async function downloadAndImport(captured, jobId) {
    const job = await readJob(captured, jobId);
    if (!job.artifactId) fail('CLOUD_ARTIFACT_NOT_READY');
    const saved = receipt(captured, jobId);
    const parent = jobRoot(captured, jobId, false);
    const destination = path.join(parent, job.artifactId);
    if (fs.existsSync(destination)) return { ...job, importedPath: imported(captured, job).projectPath };
    const response = await request(captured, `/jobs/${jobId}/artifact`, { download: true });
    assertActive(captured);
    const headers = response.headers;
    if (headers.get('x-export-contract') !== contract.contractVersion || headers.get('x-artifact-id') !== job.artifactId
        || headers.get('x-artifact-zip-sha256') !== job.zipSha256 || headers.get('x-artifact-tree-sha256') !== job.treeSha256
        || !/^application\/zip(?:;|$)/i.test(headers.get('content-type') || '')) {
      await response.body?.cancel();
      fail('CLOUD_ARTIFACT_METADATA_MISMATCH');
    }
    if (headers.get('content-length') !== String(job.bytes) || !response.body) {
      await response.body?.cancel();
      fail('CLOUD_ARTIFACT_BYTES_MISMATCH');
    }
    const staging = fs.mkdtempSync(path.join(parent, '.download-'));
    const zipPath = path.join(staging, `${job.artifactId}.zip`);
    let bytes = 0;
    try {
      const file = await fsp.open(zipPath, 'wx', 0o600);
      try {
        for await (const chunk of response.body) {
          assertActive(captured);
          bytes += chunk.byteLength;
          if (bytes > job.bytes) fail('CLOUD_ARTIFACT_BYTES_MISMATCH');
          await file.writeFile(chunk);
        }
      } catch (error) {
        assertActive(captured);
        if (error.code === 'CLOUD_ARTIFACT_BYTES_MISMATCH' || bytes !== job.bytes) fail('CLOUD_ARTIFACT_BYTES_MISMATCH');
        fail('CLOUD_NETWORK_ERROR');
      } finally { await file.close(); }
      assertActive(captured);
      if (bytes !== job.bytes) fail('CLOUD_ARTIFACT_BYTES_MISMATCH');
      const verified = await verifyInWorker({ zipPath, workRoot: staging, expected: { ...job,
        runtimeApiBaseUrl: saved.runtimeApiBaseUrl, specPlanDigest: saved.specPlanDigest } }, captured.controller.signal);
      assertActive(captured);
      if (!verified.ok) fail(verified.code);
      const bundle = ownDir(staging, 'verified', true);
      fs.renameSync(verified.extractDir, path.join(bundle, 'project'));
      const source = { environment: origin, projectId: job.projectId, jobId, artifactId: job.artifactId,
        specDigest: job.specDigest, zipSha256: verified.zipSha256, treeSha256: verified.treeSha256,
        storeId: job.storeId, storeConfigVersion: job.storeConfigVersion, catalogVersion: job.catalogVersion,
        importedAt: new Date().toISOString() };
      fs.writeFileSync(path.join(bundle, 'source.json'), JSON.stringify(source, null, 2), { flag: 'wx', mode: 0o600 });
      assertActive(captured);
      localProject(captured.localId);
      if (fs.existsSync(destination)) fail('CLOUD_IMPORT_EXISTS');
      fs.renameSync(bundle, destination);
      return { ...job, importedPath: path.join(destination, 'project') };
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }

  function singleFlight(map, key, run) {
    if (map.has(key)) return map.get(key);
    const pending = run().finally(() => map.delete(key));
    map.set(key, pending);
    return pending;
  }

  const methods = {
    scope(payload) {
      const { localId } = pick(payload, ['localId']);
      if (localId !== null && !id('projectId', localId)) fail('CLOUD_INPUT_INVALID');
      if (scope.localId !== localId) switchScope(localId);
      return methods.status();
    },
    status() { return { environment: origin, signedIn: !!session, project: scope.project }; },
    async login(payload) {
      const { localId, accessCode } = pick(payload, ['localId', 'accessCode']);
      if (localId !== scope.localId || !localId || typeof accessCode !== 'string' || !accessCode.trim() || accessCode.length > 512) {
        fail('CLOUD_INPUT_INVALID');
      }
      session = null;
      const captured = switchScope(scope.localId);
      const data = await request(captured, '/demo/login', { method: 'POST', body: { accessCode } });
      if (!/^[A-Za-z0-9_-]{20,256}$/.test(data?.token || '') || !/^[A-Za-z0-9_-]{1,128}$/.test(data?.user?.id || '')) {
        fail('CLOUD_RESPONSE_INVALID');
      }
      session = { token: data.token, ownerId: data.user.id };
      return methods.status();
    },
    logout(payload) {
      const { localId } = pick(payload, ['localId']);
      if (localId !== scope.localId) fail('CLOUD_SCOPE_CHANGED');
      session = null;
      switchScope(scope.localId);
      return methods.status();
    },
    async projects(payload) {
      current(payload, [], false);
      const data = await request(scope, '/projects');
      if (!Array.isArray(data?.projects)) fail('CLOUD_RESPONSE_INVALID');
      return data.projects.map((project) => projectView(project, session.token));
    },
    async create(payload) {
      const { name, storeId } = current(payload, ['name', 'storeId'], false);
      storeBinding({ storeId, storeConfigVersion: 0, catalogVersion: 0 });
      if (typeof name !== 'string' || !name.trim() || name.length > 64) fail('CLOUD_INPUT_INVALID');
      const data = await request(scope, '/projects', { method: 'POST', body: { name: name.trim(), storeId } });
      return projectView(data, session.token);
    },
    async select(payload) {
      const { projectId } = current(payload, ['projectId'], false);
      if (projectId !== null && !id('projectId', projectId)) fail('CLOUD_INPUT_INVALID');
      const captured = switchScope(scope.localId);
      if (projectId === null) return methods.status();
      const project = projectView(await request(captured, `/projects/${projectId}`), session.token);
      if (project.projectId !== projectId) fail('CLOUD_JOB_IDENTITY_MISMATCH');
      captured.project = project;
      return methods.status();
    },
    async submit(payload) {
      const { revision, plan, binding } = current(payload, ['revision', 'plan', 'binding']);
      const captured = scope;
      localProject(captured.localId);
      const spec = buildRequest({ localId: captured.localId, projectId: captured.project.projectId, revision, plan, binding, runtimeOrigin });
      if (spec.store.storeId !== captured.project.storeId) fail('EXPORT_PROJECT_STORE_MISMATCH');
      const key = spec.commandId;
      if (!submissions.has(captured)) submissions.set(captured, new Map());
      const running = submissions.get(captured);
      try {
        return await singleFlight(running, key, async () => {
          const raw = await request(captured, '/jobs', { method: 'POST', body: spec });
          const job = jobView(raw, captured.project, { commandId: spec.commandId, specDigest: spec.specDigest });
          const saved = saveReceipt(captured, spec, job);
          return { ...job, storeConfigVersion: saved.storeConfigVersion, catalogVersion: saved.catalogVersion };
        });
      } finally { if (!running.size) submissions.delete(captured); }
    },
    job(payload) { return readJob(scope, current(payload, ['jobId']).jobId); },
    async action(payload) {
      const { jobId, action } = current(payload, ['jobId', 'action']);
      if (action !== 'cancel' && action !== 'retry') fail('CLOUD_INPUT_INVALID');
      return readJob(scope, jobId, action);
    },
    async download(payload) {
      const { jobId } = current(payload, ['jobId']);
      const captured = scope;
      localProject(captured.localId);
      if (!imports.has(captured)) imports.set(captured, new Map());
      const running = imports.get(captured);
      try { return await singleFlight(running, jobId, () => downloadAndImport(captured, jobId)); }
      finally { if (!running.size) imports.delete(captured); }
    },
    async open(payload) {
      const { jobId } = current(payload, ['jobId']);
      const captured = scope;
      const job = await readJob(captured, jobId);
      const { projectPath, instance } = imported(captured, job);
      const appid = localProject(captured.localId).appid;
      if (typeof appid !== 'string' || !APPID_RE.test(appid)) fail('APPID_NOT_APPLIED');
      // Keep the cloud-verified directory intact. The shared AppID transaction builds a separate runtime copy.
      const runtimeRoot = fs.mkdtempSync(path.join(instance, 'wechat-'));
      const runtimePath = path.join(runtimeRoot, 'project');
      let launchStarted = false;
      try {
        fs.cpSync(projectPath, runtimePath, { recursive: true, force: false, errorOnExist: true });
        if (!alignCopyReportPath(runtimePath).aligned) fail('APPID_VERIFY_FAILED');
        applyAppid({ outputPath: runtimePath, appid });
        assertActive(captured);
        launchStarted = true;
        const result = await runDevtools({ projectPath: runtimePath }, { mode: 'production', awaitCli: true });
        assertActive(captured);
        if (!result.ok) {
          if (['DEVTOOLS_NOT_FOUND', 'OUTPUT_VERIFY_FAILED', 'SERVICE_PORT_DISABLED', 'NOT_LOGGED_IN'].includes(result.code)) {
            launchStarted = false;
          }
          fail(launchCodes.has(result.code) ? result.code : 'DEVTOOLS_LAUNCH_FAILED');
        }
        return { projectPath: runtimePath, status: 'devtools-open-requested' };
      } catch (error) {
        // A CLI may already be using this copy. Only remove copies before a launch can have started.
        if (!launchStarted) {
          fs.rmSync(runtimeRoot, { recursive: true, force: true });
        }
        throw error;
      }
    },
  };

  async function invoke(event, method, payload) {
    if (!senderAllowed(event) || !Object.hasOwn(methods, method)) return { ok: false, code: 'CLOUD_IPC_DENIED' };
    try { return { ok: true, data: await methods[method](payload) }; }
    catch (error) {
      const code = error?.code;
      const safe = typeof code === 'string' && (Object.hasOwn(contract.errorCodes, code)
        || launchCodes.has(code) || /^(?:CLOUD|ARTIFACT|ZIP)_[A-Z_0-9]+$/.test(code));
      return { ok: false, code: safe ? code : 'CLOUD_LOCAL_OPERATION_FAILED' };
    }
  }

  /**
   * C5-A2：主进程内部的模型代理会话出口（**不在 `channels` 里**，渲染进程无法通过 IPC 取到 Token）。
   *
   * 复用同一套云 URL 与同一套 Bearer Session，避免维护两套互相矛盾的云配置；
   * 不依赖 CloudIDE Cookie。
   */
  const modelProxy = {
    session() {
      if (!origin) return { ok: false, code: 'CLOUD_ORIGIN_INVALID' };
      if (!session) return { ok: false, code: 'CLOUD_AUTH_REQUIRED' };
      return { ok: true, origin, authorization: `Bearer ${session.token}` };
    },
    invalidate() {
      session = null;
      switchScope(scope.localId);
      return { signedIn: false };
    },
    status() { return { environment: origin, signedIn: Boolean(session) }; },
  };

  return { invoke, channels: Object.keys(methods), modelProxy };
}

function registerCloudExport(ipcMain, options) {
  const service = createCloudExport(options);
  for (const method of service.channels) ipcMain.handle(`cloud-export:${method}`, (event, payload) => service.invoke(event, method, payload));
  return service;
}

module.exports = { createCloudExport, registerCloudExport };
