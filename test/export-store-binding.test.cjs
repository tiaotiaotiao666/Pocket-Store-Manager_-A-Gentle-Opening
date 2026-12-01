const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const { createComposerIpc } = require(path.join(REPO, 'desktop', 'composer-ipc.cjs'));

/**
 * C0-B：正式导出的门店归属。
 *
 * 以前正式导出既不传 storeId 也不传 backendVersions，Composer 只好回退共享演示店
 * store-demo-001 —— 两个门店的数据就会串。现在缺绑定必须明确失败，不许静默回退。
 */

function buildIpc(targetDir) {
  const composeCalls = [];
  const ipc = createComposerIpc({
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [targetDir] }) },
    shell: {},
    compose: async (options) => {
      composeCalls.push(options);
      return { ok: true, outputPath: path.join(targetDir, 'out'), lockDigest: `sha256:${'a'.repeat(64)}` };
    },
    composeInNode: async () => ({ ok: true, outputPath: path.join(targetDir, 'fallback-out') }),
    commitRetryDelays: [0],
    validateComposition: () => ({ ok: true }),
    removePreviewOutput: () => {},
    previewParentDir: path.join(os.tmpdir(), 'c0b-preview-projects'),
    resolveMedia: async () => ({ ok: true, media: null, poster: { included: false } }),
  });
  return { ipc, composeCalls };
}

const event = () => ({ senderFrame: { url: 'http://127.0.0.1:5173/' }, sender: { send() {} } });

function payload(extra = {}) {
  return {
    plan: { schemaVersion: 'plan.v1' },
    projectName: '云栖小馆',
    mode: 'development',
    projectId: 'p_aaaaaaaa1111',
    ...extra,
  };
}

async function approvedTarget() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c0b-export-'));
  return dir;
}

test('正式导出缺少门店绑定：明确失败，且一次 Composer 都不调用', async () => {
  const dir = await approvedTarget();
  const { ipc, composeCalls } = buildIpc(dir);
  const chosen = await ipc.handlers['composer:choose-directory'](event(), {});
  assert.equal(chosen.cancelled, false);

  const result = await ipc.handlers['composer:export'](event(), payload({ parentDir: chosen.path }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STORE_BINDING_MISSING');
  assert.match(result.message, /门店绑定/);
  assert.equal(composeCalls.length, 0, '缺绑定必须在上游写盘前就被拦下');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('正式导出带上门店绑定：storeId 与业务数据版本原样交给 Composer', async () => {
  const dir = await approvedTarget();
  const { ipc, composeCalls } = buildIpc(dir);
  const chosen = await ipc.handlers['composer:choose-directory'](event(), {});
  const backendVersions = { storeConfigVersion: 12, catalogVersion: 34 };

  const result = await ipc.handlers['composer:export'](event(), payload({
    parentDir: chosen.path,
    storeId: 'store-preview-9f2c1a',
    backendVersions,
  }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(composeCalls.length, 1);
  assert.equal(composeCalls[0].storeId, 'store-preview-9f2c1a', '导出的门店必须是显式绑定的那个');
  assert.deepEqual(composeCalls[0].backendVersions, backendVersions);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('两门店连续正式导出：门店 ID、业务版本和环境分别透传，不串店', async () => {
  const dir = await approvedTarget();
  const { ipc, composeCalls } = buildIpc(dir);
  const chosen = await ipc.handlers['composer:choose-directory'](event(), {});
  const bindings = [
    {
      projectId: 'p_storeaaaa0001',
      projectName: 'store-a',
      storeId: 'store-preview-aaaa01',
      backendVersions: { storeConfigVersion: 7, catalogVersion: 70 },
      mode: 'development',
    },
    {
      projectId: 'p_storebbbb0002',
      projectName: 'store-b',
      storeId: 'store-preview-bbbb02',
      backendVersions: { storeConfigVersion: 11, catalogVersion: 120 },
      mode: 'production',
    },
  ];

  for (const binding of bindings) {
    const result = await ipc.handlers['composer:export'](event(), payload({
      parentDir: chosen.path,
      ...binding,
    }));
    assert.equal(result.ok, true, JSON.stringify(result));
  }

  assert.equal(composeCalls.length, 2);
  for (let index = 0; index < bindings.length; index += 1) {
    assert.equal(composeCalls[index].storeId, bindings[index].storeId);
    assert.deepEqual(composeCalls[index].backendVersions, bindings[index].backendVersions);
    assert.equal(composeCalls[index].mode, bindings[index].mode);
    assert.notEqual(composeCalls[index].storeId, 'store-demo-001');
  }
  assert.notEqual(composeCalls[0].storeId, composeCalls[1].storeId);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('空的 storeId 等同于没绑定：仍然拒绝，不落成演示店', async () => {
  const dir = await approvedTarget();
  const { ipc, composeCalls } = buildIpc(dir);
  const chosen = await ipc.handlers['composer:choose-directory'](event(), {});

  const result = await ipc.handlers['composer:export'](event(), payload({ parentDir: chosen.path, storeId: '   ' }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STORE_BINDING_MISSING');
  assert.equal(composeCalls.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
