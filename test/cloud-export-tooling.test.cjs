'use strict';

/**
 * C1 独立工具链测试（不需要数据库、不启动服务）。
 *
 * 这里验的是「复验器本身可信」：给一个正常产物能判过，改一个字节/改一个身份/塞一条穿越路径就判不过。
 * ZIP 与复验器都刻意不依赖 Worker 的运行时状态，任何人拿到 ZIP 都能跑。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const zipLib = require(path.join(REPO, 'scripts', 'composer', 'zip.cjs'));
const digestLib = require(path.join(REPO, 'scripts', 'composer', 'digest.cjs'));
const verifyLib = require(path.join(REPO, 'scripts', 'composer', 'artifact-verify.cjs'));

const BINDING_FILE = 'cloud-export.binding.json';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 组一份结构合法的合成产物（不跑 Composer），用于verifier 的正/负例。 */
function buildSyntheticArtifact(options = {}) {
  const jobId = options.jobId || 'job_synthetic000001';
  const artifactId = options.artifactId || 'art_synthetic000001';
  const projectId = options.projectId || 'p_synthetic0001';
  const specDigest = options.specDigest || 'sha256:' + 'a'.repeat(64);
  const storeId = options.storeId || 'store-c1-test-a';
  const apiBaseUrl = options.apiBaseUrl || 'https://api.c1.test/api/v1';

  const files = options.files || [
    { path: 'app.json', data: Buffer.from('{\n  "pages": ["pages/index/index"]\n}\n', 'utf8') },
    { path: 'pages/index/index.js', data: Buffer.from("Page({ data: { hello: 'world' } });\n", 'utf8') },
  ];

  const dir = tempDir('c1-synth-tree-');
  for (const file of files) {
    const target = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.data);
  }
  const treeSha256 = digestLib.treeSha256(dir).replace(/^sha256:/, '');

  const binding = {
    schemaVersion: 'cloud-export.binding.v1',
    jobId,
    artifactId,
    projectId,
    specDigest,
    store: { storeId, storeConfigVersion: 3, catalogVersion: 7, environment: 'production' },
    runtime: { apiBaseUrl, environment: 'production', mode: 'production' },
    composer: { mode: 'production', treeSha256, fileCount: files.length },
    generatedAt: '2026-12-01T00:00:00.000Z',
  };

  const zip = zipLib.writeZip([
    ...files,
    { path: BINDING_FILE, data: Buffer.from(JSON.stringify(binding, null, 2), 'utf8') },
  ]);

  const expected = { jobId, artifactId, projectId, specDigest, storeId };
  return { binding, zip, files, treeSha256, expected };
}

function writeTempArtifact(prefix, buffer) {
  const dir = tempDir(prefix);
  const file = path.join(dir, 'artifact.zip');
  fs.writeFileSync(file, buffer);
  return file;
}

function writeTempExpected(prefix, expected) {
  const dir = tempDir(prefix);
  const file = path.join(dir, 'expected.json');
  fs.writeFileSync(file, JSON.stringify(expected), 'utf8');
  return file;
}

function runVerifyCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(REPO, 'scripts', 'cloud-export-verify.cjs'), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.status === undefined ? 1 : error.status, stdout: String(error.stdout || '') };
  }
}

test('合同自检 CLI 通过', () => {
  const stdout = execFileSync(process.execPath, [path.join(REPO, 'scripts', 'cloud-export-contract.cjs'), '--check'], {
    encoding: 'utf8',
  });
  assert.match(stdout, /通过/);
});

test('ZIP 往返一致：条目、摘要与内容保持稳定', () => {
  const written = zipLib.writeZip([
    { path: 'a.txt', data: Buffer.from('alpha', 'utf8') },
    { path: 'dir/b.txt', data: Buffer.from('beta', 'utf8') },
  ]);
  const read = zipLib.readZip(written.buffer);
  assert.deepEqual(read.order, ['a.txt', 'dir/b.txt']);
  assert.equal(read.entries.get('a.txt').toString(), 'alpha');
  assert.equal(read.zipSha256, sha256(written.buffer));
});

test('ZIP 拒绝穿越、绝对路径与重复条目', () => {
  const data = Buffer.from('x');
  for (const [entries, pattern] of [
    [[{ path: '../evil', data }], /TRAVERSAL|PATH/],
    [[{ path: '/abs/evil', data }], /ABSOLUTE|PATH/],
    [
      [
        { path: 'dup.txt', data },
        { path: 'dup.txt', data },
      ],
      /DUPLICATE/,
    ],
  ]) {
    assert.throws(
      () => zipLib.writeZip(entries),
      (error) => pattern.test(String(error.code || error.message)),
    );
  }
});

test('ZIP 条目上限生效（超限即拒绝，不做截断）', () => {
  const entries = Array.from({ length: 12 }, (_item, index) => ({
    path: `f${index}.txt`,
    data: Buffer.from('x'),
  }));
  assert.throws(
    () => zipLib.writeZip(entries, { limits: { maxEntries: 10 } }),
    (error) => /LIMIT|ENTRIES/.test(String(error.code || error.message)),
  );
});

test('复验器对正常产物判过，并回报两类摘要', async () => {
  const synthetic = buildSyntheticArtifact();
  const result = await verifyLib.verifyArtifact({
    zipBuffer: synthetic.zip.buffer,
    expected: synthetic.expected,
    workRoot: tempDir('c1-verify-ok-'),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.zipSha256, synthetic.zip.zipSha256);
  assert.equal(result.treeSha256, synthetic.treeSha256);
  assert.equal(result.fileCount, synthetic.files.length);
  assert.equal(result.binding.jobId, synthetic.binding.jobId);
});

test('复验器拒绝身份不符（拿别人的产物冒充）', async () => {
  const synthetic = buildSyntheticArtifact();
  const result = await verifyLib.verifyArtifact({
    zipBuffer: synthetic.zip.buffer,
    expected: { ...synthetic.expected, jobId: 'job_other0000000001' },
    workRoot: tempDir('c1-verify-wrongjob-'),
  });
  assert.equal(result.ok, false);
  assert.match(String(result.code), /BINDING|IDENTITY|MISMATCH/);
});

test('复验器拒绝被篡改的 ZIP', async () => {
  const synthetic = buildSyntheticArtifact();
  const tampered = Buffer.from(synthetic.zip.buffer);
  tampered[Math.floor(tampered.length / 2)] ^= 0xff;
  const result = await verifyLib.verifyArtifact({
    zipBuffer: tampered,
    expected: synthetic.expected,
    workRoot: tempDir('c1-verify-tamper-'),
  });
  assert.equal(result.ok, false);
  assert.match(String(result.code), /ZIP|DIGEST/);
});

test('复验器拒绝运行时绑定到明文 HTTP 回环的产物', async () => {
  const synthetic = buildSyntheticArtifact({ apiBaseUrl: 'http://127.0.0.1:3000/api/v1' });
  const result = await verifyLib.verifyArtifact({
    zipBuffer: synthetic.zip.buffer,
    expected: synthetic.expected,
    workRoot: tempDir('c1-verify-loopback-'),
  });
  assert.equal(result.ok, false);
  assert.match(String(result.code), /IDENTITY|LOOPBACK|HTTPS|BINDING/);
});

test('复验器拒绝产物文件里残留回环地址 / 演示店（即使摘要自洽）', async () => {
  // 关键点：这份产物的 treeSha256 与自身内容一致，唯一的问题就是内容违规。
  const synthetic = buildSyntheticArtifact({
    files: [
      { path: 'app.json', data: Buffer.from('{"api":"http://127.0.0.1:3000/api/v1"}', 'utf8') },
      { path: 'pages/index/index.js', data: Buffer.from("var s='store-demo-001';\n", 'utf8') },
    ],
  });
  const result = await verifyLib.verifyArtifact({
    zipBuffer: synthetic.zip.buffer,
    expected: synthetic.expected,
    workRoot: tempDir('c1-verify-dirty-'),
  });
  assert.equal(result.ok, false);
  assert.match(String(result.code), /LOOPBACK|HTTP|DEMO/);
});

test('独立 CLI：正常产物退出码 0，身份不符退出码 1', () => {
  const synthetic = buildSyntheticArtifact();
  const artifactPath = writeTempArtifact('c1-cli-ok-', synthetic.zip.buffer);
  const expectedPath = writeTempExpected('c1-cli-expected-', synthetic.expected);

  const ok = runVerifyCli(['--artifact', artifactPath, '--expected', expectedPath, '--json']);
  assert.equal(ok.code, 0, ok.stdout);
  assert.match(ok.stdout, /"ok":\s*true/);

  const wrongPath = writeTempExpected('c1-cli-expected-bad-', { ...synthetic.expected, artifactId: 'art_someoneelse01' });
  const bad = runVerifyCli(['--artifact', artifactPath, '--expected', wrongPath, '--json']);
  assert.equal(bad.code, 1, bad.stdout);
  assert.match(bad.stdout, /"ok":\s*false/);
});
