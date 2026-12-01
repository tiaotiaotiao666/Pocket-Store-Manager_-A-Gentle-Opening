'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { app } = require('electron');
const cloudExport = require('../../desktop/cloud-export.cjs');
const { createBlankDocument } = require('../../desktop/project-store.cjs');
const { treeSha256 } = require('../../scripts/composer/digest.cjs');
const { fixture, jobArgs, localA, localB, cloudA, appid, passcode, tokenA, tokenB, runtimeOrigin } = require('./c3-cloud-export.cjs');

const dist = path.resolve(__dirname, '../../dist');
const names = { [localA]: 'C3 Smoke A', [localB]: 'C3 Smoke B' };
const secretPattern = new RegExp([passcode, tokenA, tokenB, 'mock-invalid'].join('|'));
const protect = (text) => String(text).replaceAll(new RegExp(secretPattern.source, 'g'), '[redacted]');
const emit = (event, data = {}) => process.stdout.write(`${protect(JSON.stringify({ event, ...data }))}\n`);
const mediaTypes = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

async function find(predicate, label) {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const value = await predicate();
    if (value) return value;
    await delay(60);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function smoke(cleanups) {
  assert.equal(app.commandLine.hasSwitch('no-sandbox'), false);
  const mock = await fixture({ after: (fn) => cleanups.push(fn) }, {
    initialDocument(projectId) {
      const document = createBlankDocument({ projectId, name: names[projectId], appid });
      const plan = require('../../docs/交付/evidence/p5b-composition-plan.json');
      return {
        ...document,
        phase: 'deploy',
        agentDraft: { ...document.agentDraft, businessHours: '10:00–20:00' },
        build: { ...document.build, compositionPlan: plan },
      };
    },
    verifySource: false,
  });
  assert.ok(path.isAbsolute(mock.root));
  const sessionData = path.join(mock.root, 'session');
  await fs.mkdir(sessionData);
  app.setPath('userData', mock.root);
  app.setPath('sessionData', sessionData);
  process.env.SMARTSTORE_EXPORT_DIR = path.join(mock.root, 'local-exports');

  const staticServer = createServer(async (req, res) => {
    const file = req.url === '/' ? '/index.html' : req.url;
    if (!/^\/(?:assets\/[a-z\d_.-]+|[a-z\d_.-]+)$/i.test(file)) return res.writeHead(404).end();
    try {
      const bytes = await fs.readFile(path.join(dist, file));
      return res.writeHead(200, { 'content-type': mediaTypes[path.extname(file)] || 'application/octet-stream' }).end(bytes);
    } catch {
      return res.writeHead(404).end();
    }
  });
  staticServer.listen(5173, '127.0.0.1');
  await once(staticServer, 'listening');
  cleanups.push(() => new Promise((resolve) => { staticServer.closeAllConnections(); staticServer.close(resolve); }));

  let launchCount = 0;
  // Register the real handlers with the real production sender guard, using the service's existing test transport seam.
  const register = cloudExport.registerCloudExport;
  let validatedSender = false;
  cloudExport.registerCloudExport = (ipcMain, options) => {
    return register(ipcMain, {
      ...options,
      testLoopback: true,
      testRuntimeOrigin: runtimeOrigin,
      env: { POCKET_CLOUD_EXPORT_ORIGIN: mock.origin },
      senderAllowed(event) {
        const allowed = options.senderAllowed(event);
        validatedSender ||= allowed;
        return allowed;
      },
      runDevtools: async () => { launchCount += 1; return { ok: true }; },
    });
  };
  const rendererLogs = [];
  const created = once(app, 'browser-window-created');
  try { require('../../desktop/main.cjs'); }
  finally { cloudExport.registerCloudExport = register; }
  const [, window] = await created;
  const wc = window.webContents;
  wc.on('console-message', (_event, level, message) => {
    rendererLogs.push(message);
    if (level >= 2) emit('renderer-console', { level, message });
  });
  wc.on('render-process-gone', (_event, info) => {
    emit('renderer-process-gone', info);
    app.exit(1);
  });
  await once(wc, 'did-finish-load');
  const run = (fn, ...args) => wc.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const cloud = (method, payload) => run((method, payload) => window.smartStore.cloudExport[method](payload), method, payload);
  const panel = 'details.cloud-export';
  const click = async (selector, text) => {
    const found = await run((selector, text) => {
      const element = [...document.querySelectorAll(selector)].find((node) => !text || node.textContent.trim() === text);
      if (!element || element.disabled) return false;
      element.click();
      return true;
    }, selector, text);
    assert.equal(found, true, `Cannot click ${selector} ${text ?? ''}`);
  };
  const button = (text, root = panel) => click(`${root} button`, text);
  const waitText = (selector, text) => find(() => run((selector, text) => {
    const node = document.querySelector(selector);
    return node?.textContent.includes(text);
  }, selector, text), text);
  const setInput = (selector, value) => run((selector, value) => {
    const node = document.querySelector(selector);
    if (!node) throw new Error(`Missing ${selector}`);
    const prototype = node.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value);
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  }, selector, value);
  const code = async (method, payload, expected) => assert.deepEqual(await cloud(method, payload), { ok: false, code: expected });
  const select = async (name) => {
    const selector = `button[aria-label="打开项目：${name}"]`;
    if (!(await run((selector) => Boolean(document.querySelector(selector)), selector))) {
      await button('我的项目', 'body');
    }
    await waitText(selector, name);
    await click(selector);
    await waitText(`${panel} summary`, '云端生成 · 模板演示');
    await waitText(`${panel} .cloud-export-content`, name);
    await click(`${panel} > summary`);
  };
  const buttonPresent = (text) => run((root, text) => [...document.querySelectorAll(`${root} button`)]
    .some((node) => node.textContent.trim() === text && !node.disabled), panel, text);
  await find(() => run(() => Boolean(document.querySelector('#root')?.childElementCount)), 'React root');
  assert.equal(window.isVisible(), true);
  assert.match(window.getTitle(), /口袋店长/u);
  assert.deepEqual(await run(() => [typeof require, typeof process, typeof smartStore.cloudExport.status]), ['undefined', 'undefined', 'function']);
  emit('electron-renderer', { electron: process.versions.electron, platform: process.platform, sandbox: wc.getLastWebPreferences().sandbox });
  assert.equal(wc.getLastWebPreferences().sandbox, true);
  assert.equal(wc.getLastWebPreferences().contextIsolation, true);
  assert.equal(wc.getLastWebPreferences().nodeIntegration, false);
  await select(names[localA]);
  await waitText(`${panel} code`, mock.origin);
  assert.equal(await run((panel) => document.querySelector(`${panel} input[type=password]`).getAttribute('autocomplete'), panel), 'off');
  await code('scope', { localId: '../outside' }, 'CLOUD_INPUT_INVALID');
  await code('login', { localId: localA, accessCode: '', url: 'https://example.invalid' }, 'CLOUD_INPUT_INVALID');
  await code('projects', { localId: localA, url: 'https://example.invalid' }, 'CLOUD_INPUT_INVALID');
  await code('open', { path: '/invalid' }, 'CLOUD_INPUT_INVALID');
  assert.equal(validatedSender, true);
  emit('project-cloud-entry-and-ipc-validation');

  await setInput(`${panel} input[type=password]`, 'mock-invalid');
  await button('登录');
  await waitText(`${panel} [role=alert]`, 'EXPORT_DEMO_LOGIN_DENIED');
  await setInput(`${panel} input[type=password]`, passcode);
  await button('登录');
  await waitText(`${panel} select`, cloudA.name);
  await setInput(`${panel} select`, cloudA.projectId);
  await find(async () => (await cloud('status')).data?.project?.projectId === cloudA.projectId, 'cloud project selection');
  const payload = mock.payload();
  const submitted = await cloud('submit', payload);
  assert.equal(submitted.ok, true, submitted.code);
  const args = jobArgs(submitted.data);
  const replay = await cloud('submit', payload);
  assert.equal(replay.data.jobId, args.jobId);
  assert.equal(replay.data.reusedJob, true);
  assert.equal(mock.jobs.size, 1);
  const query = async () => {
    await setInput(`${panel} input[maxlength="36"]`, args.jobId);
    await button('查询 / 恢复');
  };
  await query();
  await waitText(`${panel} .cloud-export-result`, '排队中');
  assert.equal(await buttonPresent('下载、复验并导入'), false);
  assert.equal(await buttonPresent('打开微信开发者工具'), false);
  await code('download', args, 'CLOUD_ARTIFACT_NOT_READY');
  mock.setWireFailure(true);
  await query();
  await waitText(`${panel} [role=alert]`, 'CLOUD_NETWORK_ERROR');
  await waitText(`${panel} .cloud-export-result`, '排队中');
  mock.setWireFailure(false);
  const stored = mock.jobs.get(args.jobId);
  stored.state = 'failed';
  stored.error = { code: 'EXPORT_COMPOSE_FAILED', message: tokenA };
  await query();
  await waitText(`${panel} .cloud-export-result`, '云端任务失败');
  await waitText(`${panel} .cloud-export-result`, 'EXPORT_COMPOSE_FAILED');
  assert.equal(await buttonPresent('下载、复验并导入'), false);
  delete stored.error;
  emit('cloud-login-project-task-ipc-and-failure-states');

  const pending = mock.pending();
  const querying = cloud('job', args);
  await pending.started;
  try {
    await select(names[localB]);
    await find(async () => (await cloud('projects', { localId: localB })).ok, 'new project scope');
    assert.doesNotMatch(await run((panel) => document.querySelector(panel).textContent, panel), new RegExp(args.jobId));
  } finally { pending.release(); }
  assert.deepEqual(await querying, { ok: false, code: 'CLOUD_SCOPE_CHANGED' });
  await select(names[localA]);
  await waitText(`${panel} select`, cloudA.name);
  await setInput(`${panel} select`, cloudA.projectId);
  await find(async () => (await cloud('status')).data?.project?.projectId === cloudA.projectId, 'restored cloud project selection');
  emit('late-response-isolated');

  stored.state = 'running';
  await query();
  await waitText(`${panel} .cloud-export-result`, '运行中');
  assert.equal(await buttonPresent('下载、复验并导入'), false);
  assert.equal(await buttonPresent('打开微信开发者工具'), false);
  await mock.packageJob(args.jobId, mock.lastRequest);
  await query();
  await waitText(`${panel} .cloud-export-result`, '云端任务成功');
  assert.equal(await buttonPresent('下载、复验并导入'), true);
  assert.equal(await buttonPresent('打开微信开发者工具'), false);
  await code('open', args, 'CLOUD_ARTIFACT_NOT_IMPORTED');
  const badZip = Buffer.from(stored.buffer);
  badZip[20] ^= 1;
  mock.overrideArtifact(() => ({ buffer: badZip }));
  await button('下载、复验并导入');
  await waitText(`${panel} [role=alert]`, 'ARTIFACT_ZIP_DIGEST_MISMATCH');
  assert.equal(launchCount, 0);
  await code('open', args, 'CLOUD_ARTIFACT_NOT_IMPORTED');
  const exportRoot = path.join(mock.root, 'cloud-exports');
  const [partition] = await fs.readdir(exportRoot);
  assert.deepEqual(await fs.readdir(path.join(exportRoot, partition, args.jobId)), ['task.json']);
  mock.overrideArtifact(null);
  await button('下载、复验并导入');
  await waitText(`${panel} .cloud-export-checks`, '本地目录树复验通过');
  assert.equal(await buttonPresent('下载、复验并导入'), false);
  assert.equal(await buttonPresent('打开微信开发者工具'), true);
  const imported = await run((panel) => document.querySelector(`${panel} .cloud-export-path code`).textContent, panel);
  assert.equal(treeSha256(imported), `sha256:${stored.treeSha256}`);
  const source = JSON.parse(await fs.readFile(path.resolve(imported, '../source.json'), 'utf8'));
  assert.equal(source.jobId, args.jobId);
  assert.equal(source.artifactId, stored.artifactId);
  assert.equal(source.specDigest, stored.specDigest);
  assert.equal(source.zipSha256, stored.zipSha256);
  assert.equal(source.treeSha256, stored.treeSha256);
  assert.equal(source.storeId, stored.storeId);
  assert.equal(source.storeConfigVersion, payload.binding.storeConfigVersion);
  assert.equal(source.catalogVersion, payload.binding.catalogVersion);
  assert.doesNotMatch(JSON.stringify(source), secretPattern);
  await button('打开微信开发者工具');
  await waitText(`${panel} .cloud-export-result`, '微信 CLI 已接受打开请求');
  assert.equal(launchCount, 1);
  emit('artifact-verified-and-imported', { ...source, fileCount: stored.fileCount, path: path.relative(mock.root, imported) });

  const prior = await run(async (projectId) => {
    const result = await smartStore.projectLoad({ projectId });
    if (!result.ok) return result;
    const { doc } = result.data;
    doc.store.notes = 'saved through C3 smoke';
    return smartStore.projectSave({ projectId, doc });
  }, localB);
  assert.equal(prior.ok, true, prior.code);
  const edited = await run((projectId) => smartStore.projectLoad({ projectId }), localB);
  assert.equal(edited.data.doc.store.notes, 'saved through C3 smoke');
  const exported = await run(async (projectId, payload) => {
    const target = await smartStore.defaultExportDirectory();
    return smartStore.composerExport({ projectId, plan: payload.plan, parentDir: target.token,
      storeId: payload.binding.storeId, projectName: 'c3-original-local-export', appid: '' });
  }, localB, payload);
  assert.equal(exported.ok, true, exported.code);
  const rendererState = await run(() => ({ local: { ...localStorage }, session: { ...sessionStorage },
    html: document.body.innerText }));
  for (const project of [localA, localB]) {
    const file = path.join(mock.root, 'projects', project, 'project.json');
    assert.doesNotMatch(await fs.readFile(file, 'utf8'), secretPattern);
  }
  assert.doesNotMatch(JSON.stringify(rendererState), secretPattern);
  assert.doesNotMatch(rendererLogs.join('\n'), secretPattern);
  emit('existing-local-save-export-and-secret-check');
  const screenshot = process.env.POCKET_C3_SMOKE_SCREENSHOT;
  if (screenshot) {
    await run((panel) => {
      document.querySelector(`${panel} .cloud-export-result`).scrollIntoView({ block: 'center', behavior: 'instant' });
    }, panel);
    await delay(250);
    await fs.writeFile(screenshot, (await wc.capturePage()).toPNG());
  }
}

const cleanups = [];
const watchdog = setTimeout(() => {
  emit('smoke-timeout');
  app.exit(1);
}, 90000);
smoke(cleanups).then(() => 0, (error) => {
  emit('smoke-failure', { stack: error.stack });
  return 1;
}).then(async (result) => {
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); }
    catch (error) { emit('cleanup-failure', { message: error.message }); result = 1; }
  }
  clearTimeout(watchdog);
  emit('smoke-result', { result });
  app.exit(result);
});
