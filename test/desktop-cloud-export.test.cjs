'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { Readable } = require('node:stream');
const { createCloudExport } = require('../desktop/cloud-export.cjs');
const { buildRequest, cloudOrigin } = require('../desktop/cloud-export-spec.cjs');
const { openProjectInDevtools } = require('../desktop/devtools-launch.cjs');
const { listTree, treeSha256 } = require('../scripts/composer/digest.cjs');
const { writeZip, readZip, sha256Hex, DEFAULT_LIMITS } = require('../scripts/composer/zip.cjs');
const { validateExportRequest } = require('../scripts/cloud-export-contract.cjs');
const { compose } = require('../scripts/composer/index.cjs');
const { BINDING_FILE } = require('../scripts/composer/artifact-verify.cjs');

const localA = 'p_locala01';
const localB = 'p_localb01';
const cloudA = { projectId: 'p_clouda01', name: 'Mock A', storeId: 'store-mock-a' };
const cloudB = { projectId: 'p_cloudb01', name: 'Mock B', storeId: 'store-mock-b' };
const appid = 'wx0123456789abcdef';
const passcode = 'mock-only-access-code';
const tokenA = 'synthetic_mock_session_a_000000';
const tokenB = 'synthetic_mock_session_b_000000';
const runtimeOrigin = 'https://mock.example.com';
const versions = { storeConfigVersion: 3, catalogVersion: 7 };
const plan = require('../docs/交付/evidence/p5b-composition-plan.json');

function gate() {
  let start;
  let release;
  return { started: new Promise((r) => { start = r; }), release: () => release(),
    wait: () => new Promise((r) => { release = r; start(); }) };
}

async function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-c3-')));
  const source = new Map();
  for (const projectId of [localA, localB]) {
    const dir = path.join(root, 'projects', projectId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'project.json');
    const bytes = JSON.stringify({ projectId, schemaVersion: 1, name: projectId, appid });
    fs.writeFileSync(file, bytes);
    source.set(file, bytes);
  }
  const jobs = new Map();
  let delayed = null;
  let delayedRoute = null;
  let artifactOverride = null;
  let wireFailure = false;
  let serverError;
  let expired = false;
  let submissions = 0;
  let lastRequest;
  const launched = [];
  const handler = async (req, res) => {
    const route = req.url.replace('/api/v1/cloud-export', '');
    const json = (code, data) => { if (!res.destroyed) res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data)); };
    let body;
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    }
    if (route === '/demo/login') {
      if (![passcode, 'mock-second-account'].includes(body.accessCode)) return json(401, { code: 'EXPORT_DEMO_LOGIN_DENIED', message: body.accessCode });
      expired = false;
      return json(200, { user: { id: body.accessCode === passcode ? 'mock-a' : 'mock-b' }, token: body.accessCode === passcode ? tokenA : tokenB });
    }
    if (expired || ![tokenA, tokenB].some((token) => req.headers.authorization === `Bearer ${token}`)) return json(401, {});
    if (wireFailure) return req.socket.destroy();
    if (route === '/projects') {
      if (req.method === 'POST') return json(201, { ...cloudB, name: body.name, storeId: body.storeId });
      return json(200, { projects: [cloudA, cloudB, { ...cloudB, projectId: 'p_redact001', name: tokenA }] });
    }
    if (route.startsWith('/projects/')) return json(200, [cloudA, cloudB].find((project) => route.endsWith(project.projectId)));
    if (route === '/jobs') {
      submissions += 1;
      lastRequest = body;
      const validated = validateExportRequest(body);
      assert.equal(validated.ok, true, JSON.stringify(validated));
      const existing = [...jobs.values()].find(({ commandId, projectId }) => commandId === body.commandId && projectId === body.projectId);
      if (existing && existing.specDigest !== body.specDigest) return json(409, { code: 'EXPORT_SPEC_CONFLICT' });
      const job = existing || { contractVersion: 'cloud-export.v1', jobId: `job_mock000${jobs.size + 1}`,
        projectId: body.projectId, storeId: body.store.storeId, state: 'queued', specDigest: body.specDigest, commandId: body.commandId };
      jobs.set(job.jobId, job);
      if (delayed && (!delayedRoute || delayedRoute === route)) { const pending = delayed; delayed = null; await pending.wait(); }
      return json(existing ? 200 : 201, { ...job, reusedJob: !!existing });
    }
    const [, , jobId, action] = route.split('/');
    const job = jobs.get(jobId);
    if (!job) return json(404, { code: 'EXPORT_JOB_NOT_FOUND' });
    if (delayed && (!delayedRoute || delayedRoute === route)) { const pending = delayed; delayed = null; await pending.wait(); }
    if (action === 'artifact') {
      const artifact = artifactOverride ? artifactOverride(job) : { buffer: job.buffer };
      const headers = { 'content-type': 'application/zip', 'content-length': job.bytes,
        'x-export-contract': 'cloud-export.v1', 'x-artifact-id': job.artifactId,
        'x-artifact-zip-sha256': job.zipSha256, 'x-artifact-tree-sha256': job.treeSha256, ...artifact.headers };
      if (!res.destroyed) res.writeHead(200, headers).end(artifact.buffer);
      return;
    }
    if (action === 'cancel') job.state = 'cancelled';
    if (action === 'retry') job.state = 'queued';
    const { buffer, ...view } = job;
    json(200, view);
  };
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => { serverError = error; res.destroy(); });
  });
  // The root suite runs CPU-heavy Composer tests concurrently. Keep mock sockets alive
  // long enough for the client's filesystem assertions between requests.
  server.keepAliveTimeout = 60000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  function makeService() {
    const service = createCloudExport({ userDataDir: root, testLoopback: true, testRuntimeOrigin: runtimeOrigin,
      env: { POCKET_CLOUD_EXPORT_ORIGIN: origin }, senderAllowed: (event) => event === 'trusted',
      runDevtools: async (payload, settings) => {
        launched.push({ payload, settings });
        assert.equal(JSON.parse(fs.readFileSync(path.join(payload.projectPath, 'project.config.json'))).appid, appid);
        return { ok: true };
      } });
    return (method, payload, sender = 'trusted') => service.invoke(sender, method, payload);
  }
  let call = makeService();
  async function ok(method, args) {
    const result = await call(method, args);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  }
  const scope = (localId = localA) => ok('scope', { localId });
  const login = (localId = localA, accessCode = passcode) => ok('login', { localId, accessCode });
  const select = (localId = localA, projectId = cloudA.projectId) => ok('select', { localId, projectId });
  const payload = (localId = localA, project = cloudA, override = {}) => ({ localId, projectId: project.projectId,
    plan, revision: 1, binding: { storeId: project.storeId, ...versions }, ...override });
  async function ready() { await scope(); await login(); await select(); }
  async function packageJob(jobId, spec, overrides = {}) {
    const job = jobs.get(jobId);
    const result = await compose({ plan: spec.template.compositionPlan, parentDir: root, projectName: `build-${jobId}`,
      mode: 'production', storeId: spec.store.storeId, backendVersions: { ...versions, configVersion: versions.storeConfigVersion },
      generatedAt: '2026-12-01T00:00:00Z' });
    assert.equal(result.ok, true, JSON.stringify(result));
    const output = result.outputPath;
    const entries = listTree(output).map((name) => ({ path: name, data: fs.readFileSync(path.join(output, name)) }));
    const treeHash = treeSha256(output).slice(7);
    const artifactId = 'art_' + jobId.slice(4);
    const binding = { schemaVersion: 'cloud-export.binding.v1', jobId, artifactId,
      projectId: job.projectId, specDigest: job.specDigest, store: spec.store, runtime: spec.runtime,
      composer: { mode: 'production', specPlanDigest: spec.template.compositionPlanDigest, fileCount: entries.length, treeSha256: treeHash }, ...overrides };
    const treeFiles = entries.length;
    function makeZip(bindingOverride = {}) {
      return writeZip([...entries, { path: BINDING_FILE, data: JSON.stringify({ ...binding, ...bindingOverride }) }]).buffer;
    }
    const buffer = makeZip();
    Object.assign(job, { artifactId, treeSha256: treeHash, zipSha256: sha256Hex(buffer), fileCount: treeFiles, bytes: buffer.length,
      state: 'succeeded', artifactState: 'active', buffer });
    return { job, makeZip };
  }
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    try {
      if (serverError) throw serverError;
      for (const [file, bytes] of source) assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return { root, call: (...args) => call(...args), ok, ready, scope, login, select, payload, packageJob, jobs,
    launched, origin, newService: () => { call = makeService(); }, pending: (route = null) => { delayedRoute = route; delayed = gate(); return delayed; },
    setWireFailure: (value) => { wireFailure = value; }, setExpired: () => { expired = true; },
    overrideArtifact: (value) => { artifactOverride = value; },
    get lastRequest() { return lastRequest; }, get submissions() { return submissions; } };
}

function jobArgs(job, localId = localA) { return { localId, projectId: job.projectId, jobId: job.jobId }; }

async function code(f, expected, method, payload, sender) {
  const result = await f.call(method, payload, sender);
  assert.deepEqual(result, { ok: false, code: expected });
}

test('mock HTTP: login, project list/create, one concurrent submit, cold restore, real Composer ZIP, local verification/import and fixed CLI handoff', async (t) => {
  const f = await fixture(t);
  await f.scope();
  await code(f, 'EXPORT_DEMO_LOGIN_DENIED', 'login', { localId: localA, accessCode: 'mock-invalid' });
  const auth = await f.login();
  assert.equal(auth.signedIn, true);
  assert.doesNotMatch(JSON.stringify(auth), /synthetic_mock_session|mock-only-access-code/);
  const projects = await f.ok('projects', { localId: localA });
  assert.equal(projects.length, 3);
  assert.doesNotMatch(JSON.stringify(projects), /synthetic_mock_session/);
  assert.equal((await f.ok('create', { localId: localA, name: 'Mock created', storeId: cloudB.storeId })).name, 'Mock created');
  await f.select();
  const pair = await Promise.all([f.ok('submit', f.payload()), f.ok('submit', f.payload())]);
  assert.deepEqual(pair[0], pair[1]);
  assert.equal(f.submissions, 1);
  const job = pair[0];
  assert.equal((await f.ok('submit', f.payload())).reusedJob, true);
  assert.equal((await f.ok('job', jobArgs(job))).state, 'queued');
  assert.equal((await f.ok('action', { ...jobArgs(job), action: 'cancel' })).state, 'cancelled');
  assert.equal((await f.ok('action', { ...jobArgs(job), action: 'retry' })).state, 'queued');
  await code(f, 'CLOUD_ARTIFACT_NOT_READY', 'open', jobArgs(job));
  const submitted = structuredClone(f.lastRequest);
  const { job: complete } = await f.packageJob(job.jobId, submitted);
  f.newService();
  await f.ready();
  assert.equal((await f.ok('job', jobArgs(job))).state, 'succeeded');
  await code(f, 'CLOUD_ARTIFACT_NOT_IMPORTED', 'open', jobArgs(job));
  assert.equal(f.launched.length, 0);
  const imported = await f.ok('download', jobArgs(job));
  const provenance = fs.readFileSync(path.join(path.dirname(imported.importedPath), 'source.json'), 'utf8');
  assert.doesNotMatch(provenance, /synthetic_mock_session|mock-only-access-code/);
  assert.equal(treeSha256(imported.importedPath), `sha256:${complete.treeSha256}`);
  assert.equal(JSON.parse(provenance).specDigest, submitted.specDigest);
  assert.equal((await f.ok('download', jobArgs(job))).importedPath, imported.importedPath);
  const opened = await f.ok('open', jobArgs(job));
  assert.equal(f.launched.length, 1);
  assert.equal(opened.status, 'devtools-open-requested');
  assert.equal(f.launched[0].settings.awaitCli, true);
  assert.equal(path.dirname(path.dirname(opened.projectPath)), path.dirname(imported.importedPath));
  assert.equal(treeSha256(imported.importedPath), `sha256:${complete.treeSha256}`);
  fs.appendFileSync(path.join(imported.importedPath, 'app.js'), '\n// changed after verification\n');
  await code(f, 'CLOUD_LOCAL_TREE_CHANGED', 'open', jobArgs(job));
  f.setExpired();
  await code(f, 'CLOUD_AUTH_EXPIRED', 'job', jobArgs(job));
  assert.equal((await f.ok('status')).signedIn, false);
});

test('scope fences for local project, cloud project, account and capped methods; failures preserve the remote task', async (t) => {
  const f = await fixture(t);
  await f.ready();
  const jobA = await f.ok('submit', f.payload());
  f.setWireFailure(true);
  await code(f, 'CLOUD_NETWORK_ERROR', 'job', jobArgs(jobA));
  f.setWireFailure(false);
  f.jobs.get(jobA.jobId).state = 'failed';
  f.jobs.get(jobA.jobId).error = { code: 'EXPORT_COMPOSE_FAILED', message: tokenA };
  const failed = await f.ok('job', jobArgs(jobA));
  assert.equal(failed.errorCode, 'EXPORT_COMPOSE_FAILED');
  assert.doesNotMatch(JSON.stringify(failed), /synthetic_mock_session/);
  for (const change of [async () => f.scope(localB), async () => f.select(localA, cloudB.projectId),
    async () => f.login(localA, 'mock-second-account')]) {
    await f.ready();
    const blocked = f.pending();
    const request = f.call('job', jobArgs(jobA));
    await blocked.started;
    await change();
    blocked.release();
    assert.deepEqual(await request, { ok: false, code: 'CLOUD_SCOPE_CHANGED' });
  }
  await f.select();
  await code(f, 'CLOUD_TASK_NOT_LOCAL', 'job', jobArgs(jobA));
});

test('two projects and business versions stay isolated; strict renderer IPC and origin settings', async (t) => {
  const f = await fixture(t);
  await f.ready();
  const jobA = await f.ok('submit', f.payload());
  const specA = f.lastRequest;
  await code(f, 'CLOUD_IPC_DENIED', 'status', undefined, 'iframe');
  await code(f, 'CLOUD_IPC_DENIED', 'exec', {});
  await code(f, 'CLOUD_INPUT_INVALID', 'open', { ...jobArgs(jobA), projectPath: 'C:\\not-allowed', command: 'no' });
  await code(f, 'CLOUD_INPUT_INVALID', 'job', { ...jobArgs(jobA), jobId: '../../arbitrary' });
  await code(f, 'CLOUD_INPUT_INVALID', 'login', { localId: localA, accessCode: passcode, url: 'https://other.example.com' });
  await code(f, 'EXPORT_STORE_BINDING_MISSING', 'submit', f.payload(localA, cloudA, { binding: { ...versions, storeId: 'store-demo-001' } }));
  await code(f, 'EXPORT_PROJECT_STORE_MISMATCH', 'submit', f.payload(localA, cloudA, { binding: { ...versions, storeId: cloudB.storeId } }));
  await f.scope(localB);
  await f.select(localB, cloudB.projectId);
  const jobB = await f.ok('submit', f.payload(localB, cloudB, { binding: { storeId: cloudB.storeId, storeConfigVersion: 4, catalogVersion: 8 } }));
  assert.notEqual(jobA.jobId, jobB.jobId);
  assert.notEqual(specA.commandId, f.lastRequest.commandId);
  assert.equal(jobB.storeId, cloudB.storeId);
  assert.equal(jobB.catalogVersion, 8);
  await code(f, 'CLOUD_TASK_NOT_LOCAL', 'download', { ...jobArgs(jobB, localB), jobId: jobA.jobId });
  assert.throws(() => cloudOrigin('http://127.0.0.1:1234'), { code: 'CLOUD_ORIGIN_INVALID' });
  for (const url of ['https://localhost./', 'https://127.1/', 'https://[::1]/', 'https://a:b@safe.example.com', 'https://safe.example.com/redirect']) {
    assert.throws(() => cloudOrigin(url), { code: 'CLOUD_ORIGIN_INVALID' });
  }
  const deterministic = buildRequest({ localId: localA, projectId: cloudA.projectId, revision: 1, plan,
    binding: { storeId: cloudA.storeId, ...versions }, runtimeOrigin });
  assert.equal(deterministic.commandId, specA.commandId);
  const conflict = { ...deterministic, projectRevision: 2 };
  const { loadContract, computeSpecDigest } = require('../scripts/cloud-export-contract.cjs');
  conflict.specDigest = computeSpecDigest(loadContract(), conflict);
  const response = await fetch(`${f.origin}/api/v1/cloud-export/jobs`, { method: 'POST',
    headers: { authorization: `Bearer ${tokenA}` }, body: JSON.stringify(conflict) });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'EXPORT_SPEC_CONFLICT');
});

test('HTTP artifact byte/hash and immutable identity mismatches leave no imported instance', async (t) => {
  const f = await fixture(t);
  await f.ready();
  const submitted = await f.ok('submit', f.payload());
  const { job, makeZip } = await f.packageJob(submitted.jobId, f.lastRequest);
  const original = { ...job };
  const args = jobArgs(job);
  f.overrideArtifact((record) => ({ buffer: record.buffer, headers: { 'content-length': record.bytes + 1 } }));
  await code(f, 'CLOUD_ARTIFACT_BYTES_MISMATCH', 'download', args);
  f.overrideArtifact((record) => ({ buffer: record.buffer.subarray(0, record.bytes - 1), headers: { connection: 'close' } }));
  await code(f, 'CLOUD_ARTIFACT_BYTES_MISMATCH', 'download', args);
  f.overrideArtifact((record) => ({ buffer: record.buffer, headers: { 'x-artifact-id': 'art_bad00001' } }));
  await code(f, 'CLOUD_ARTIFACT_METADATA_MISMATCH', 'download', args);
  f.overrideArtifact(null);
  job.zipSha256 = 'b'.repeat(64);
  await code(f, 'ARTIFACT_ZIP_DIGEST_MISMATCH', 'download', args);
  Object.assign(job, original, { treeSha256: 'c'.repeat(64) });
  await code(f, 'ARTIFACT_TREE_DIGEST_MISMATCH', 'download', args);
  for (const override of [ { jobId: 'job_other001' }, { artifactId: 'art_other001' }, { projectId: cloudB.projectId },
    { specDigest: `sha256:${'f'.repeat(64)}` }, { store: { ...f.lastRequest.store, storeId: cloudB.storeId } },
    { store: { ...f.lastRequest.store, catalogVersion: 99 } }, { runtime: { ...f.lastRequest.runtime, apiBaseUrl: 'https://wrong.example.com' } } ]) {
    const buffer = makeZip(override);
    Object.assign(job, original, { buffer, zipSha256: sha256Hex(buffer), bytes: buffer.length });
    await code(f, 'ARTIFACT_IDENTITY_MISMATCH', 'download', args);
  }
  Object.assign(job, original);
  const blocked = f.pending(`/jobs/${job.jobId}/artifact`);
  const delayedDownload = f.call('download', args);
  await blocked.started;
  await f.select(localA, cloudB.projectId);
  blocked.release();
  assert.deepEqual(await delayedDownload, { ok: false, code: 'CLOUD_SCOPE_CHANGED' });
  const directory = path.join(f.root, 'cloud-exports');
  const [partition] = fs.readdirSync(directory);
  assert.deepEqual(fs.readdirSync(path.join(directory, partition, job.jobId)), ['task.json']);
});

test('ZIP rules reject unsafe cross-platform paths, duplicate names, links and limits on read', () => {
  for (const name of ['../a', '/abs', 'C:/x', 'a\\b', 'dir/.. /x', 'dir/AUX.txt', 'file:stream', 'dir/x.']) {
    assert.throws(() => writeZip([{ path: name, data: 'x' }]), /ZIP/);
  }
  assert.throws(() => writeZip([{ path: 'file', data: 'x' }, { path: 'FILE', data: 'y' }]), { code: 'ZIP_PATH_DUPLICATE' });
  const raw = writeZip([{ path: 'aaa', data: 'x' }]).buffer;
  const central = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const link = Buffer.from(raw);
  link.writeUInt32LE(0xa0000000, central + 38);
  assert.throws(() => readZip(link), { code: 'ZIP_SYMLINK_ENTRY' });
  const large = Buffer.from(raw);
  large.writeUInt32LE(DEFAULT_LIMITS.maxEntryBytes + 1, central + 24);
  assert.throws(() => readZip(large), { code: 'ZIP_ENTRY_TOO_LARGE' });
  const misplaced = Buffer.from(raw);
  Buffer.from('../').copy(misplaced, 30);
  assert.throws(() => readZip(misplaced), { code: 'ZIP_CORRUPT' });
});

test('production Composer preflight and fixed WeChat CLI distinguish missing path, port disabled and spawn failure', async (t) => {
  const f = await fixture(t);
  await f.ready();
  const submitted = await f.ok('submit', f.payload());
  await f.packageJob(submitted.jobId, f.lastRequest);
  await f.ok('download', jobArgs(submitted));
  const { projectPath } = await f.ok('open', jobArgs(submitted));
  const wxPath = path.join(f.root, 'cli.bat');
  const base = { mode: 'production', awaitCli: true, platform: 'win32', env: { WX_CLI_PATH: wxPath } };
  assert.equal((await openProjectInDevtools({ projectPath }, { ...base, existsSync: () => false })).code, 'DEVTOOLS_NOT_FOUND');
  const invoke = (launcher) => openProjectInDevtools({ projectPath }, { ...base, existsSync: (file) => file === wxPath, launcher });
  assert.equal((await invoke(() => { throw new Error('mock spawn failure'); })).code, 'DEVTOOLS_LAUNCH_FAILED');
  const closed = await invoke((file, args, opts) => {
    assert.equal(path.basename(file), 'cmd.exe');
    assert.deepEqual(args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
    assert.ok(args[4].includes(`"open" "--project" "${projectPath}"`));
    assert.equal(opts.shell, false);
    const child = new EventEmitter();
    child.stderr = Readable.from(['service port disabled']);
    child.stderr.once('end', () => child.emit('close', 1));
    return child;
  });
  assert.equal(closed.code, 'SERVICE_PORT_DISABLED');
});
