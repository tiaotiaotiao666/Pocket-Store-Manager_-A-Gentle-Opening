#!/usr/bin/env node
'use strict';

/**
 * 云导出产物独立复验（C1 §六）。
 *
 * 设计原则：**不相信生成进程写入的任何哈希**。这里从最终 ZIP 字节重新开始：
 * 1. 重新计算 zipSha256，与任务记录的 zipSha256 比对；
 * 2. 用 zip.cjs 的安全规则解压，落到一个全新临时目录（不复用 Worker 的工作目录）；
 * 3. 重新遍历规范化文件树计算 treeSha256，与任务记录的 treeSha256 比对；
 * 4. 读取 ZIP 内的 `cloud-export.binding.json`，核对 jobId / artifactId / specDigest /
 *    门店绑定 / 运行时绑定与「产物身份」是否和任务一致；
 * 5. 扫描产物文本，确认没有回环地址、明文 HTTP 业务地址或共享演示店回退。
 *
 * 任何一步失败都返回稳定错误码，不抛「看起来成功」的结果。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readZip, sha256Hex, ArtifactZipError } = require('./zip.cjs');
const { treeSha256, listTree } = require('./digest.cjs');

const BINDING_FILE = 'cloud-export.binding.json';

const LOOPBACK_PATTERN = /(?:^|[^0-9A-Za-z._-])(127\.0\.0\.1|localhost|0\.0\.0\.0)(?:[^0-9A-Za-z._-]|$)/i;
const PLAINTEXT_HTTP_PATTERN = /(?:^|[^A-Za-z0-9+.-])http:\/\//i;
const DEMO_STORE_PATTERN = /store-demo-001/;
const TEXT_EXTENSION = /\.(js|json|wxml|wxss|wxs|txt|md|css|html)$/i;

function check(id, ok, detail) {
  return { id, ok: Boolean(ok), detail: detail === undefined ? null : detail };
}

function stripShaPrefix(value) {
  if (typeof value !== 'string') return '';
  return value.startsWith('sha256:') ? value.slice('sha256:'.length) : value;
}

function safeWriteFile(rootDir, relativePath, data) {
  const target = path.resolve(rootDir, relativePath);
  const normalizedRoot = path.resolve(rootDir);
  if (target !== normalizedRoot && !target.startsWith(normalizedRoot + path.sep)) {
    const error = new ArtifactZipError('ZIP_PATH_TRAVERSAL', '解压路径逃出目标目录', { path: relativePath });
    throw error;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // 0o600 + wx：不覆盖已存在文件，避免同名重复写入互相掩护。
  fs.writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
  return target;
}

function scanArtifactText(dir) {
  const findings = [];
  for (const relativePath of listTree(dir)) {
    if (!TEXT_EXTENSION.test(relativePath)) continue;
    if (relativePath === BINDING_FILE) continue;
    const text = fs.readFileSync(path.join(dir, relativePath), 'utf8');
    if (LOOPBACK_PATTERN.test(text)) findings.push({ kind: 'loopback', path: relativePath });
    if (DEMO_STORE_PATTERN.test(text)) findings.push({ kind: 'demo-store', path: relativePath });
    if (PLAINTEXT_HTTP_PATTERN.test(text)) findings.push({ kind: 'plaintext-http', path: relativePath });
  }
  return findings;
}

function validateBinding(binding, expected) {
  const problems = [];
  if (!binding || typeof binding !== 'object') return ['binding 不是 JSON 对象'];
  const bindingExpectations = [
    ['jobId', expected.jobId],
    ['artifactId', expected.artifactId],
    ['specDigest', expected.specDigest],
    ['projectId', expected.projectId],
  ];
  for (const [key, wanted] of bindingExpectations) {
    if (wanted === undefined || wanted === null) continue;
    if (binding[key] !== wanted) problems.push(`${key} 不一致：产物 ${String(binding[key])} / 任务 ${String(wanted)}`);
  }
  const store = binding.store || {};
  if (expected.storeId !== undefined && store.storeId !== expected.storeId) {
    problems.push(`store.storeId 不一致：产物 ${String(store.storeId)} / 任务 ${String(expected.storeId)}`);
  }
  if (expected.storeConfigVersion !== undefined && store.storeConfigVersion !== expected.storeConfigVersion) {
    problems.push('store.storeConfigVersion 与任务不一致');
  }
  if (expected.catalogVersion !== undefined && store.catalogVersion !== expected.catalogVersion) {
    problems.push('store.catalogVersion 与任务不一致');
  }
  if (store.environment === 'production' && store.storeId === 'store-demo-001') {
    problems.push('生产产物绑定了共享演示店 store-demo-001');
  }
  const runtime = binding.runtime || {};
  if (typeof runtime.apiBaseUrl !== 'string' || !runtime.apiBaseUrl.startsWith('https://')) {
    problems.push('runtime.apiBaseUrl 不是 HTTPS');
  }
  if (binding.composer && binding.composer.mode !== 'production') {
    problems.push('产物不是以 production 模式生成');
  }
  return problems;
}

/**
 * 复验一个产物 ZIP。
 *
 * @param {{zipBuffer?: Buffer, zipPath?: string, expected?: object, workRoot?: string}} options
 * @returns {{ok: boolean, code: string|null, message: string, zipSha256: string|null,
 *   treeSha256: string|null, fileCount: number, checks: Array<{id: string, ok: boolean, detail: unknown}>,
 *   binding: object|null, extractDir: string|null}}
 */
function verifyArtifact(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const expected = opts.expected && typeof opts.expected === 'object' ? opts.expected : {};
  const checks = [];
  let extractDir = null;

  const result = (ok, code, message, extra) => ({
    ok,
    code: ok ? null : code,
    message,
    zipSha256: null,
    treeSha256: null,
    fileCount: 0,
    checks,
    binding: null,
    extractDir,
    ...extra,
  });

  let buffer = opts.zipBuffer;
  if (!Buffer.isBuffer(buffer)) {
    if (typeof opts.zipPath !== 'string' || !opts.zipPath) {
      return result(false, 'ARTIFACT_INPUT_MISSING', '缺少待复验的 ZIP（zipBuffer 或 zipPath）');
    }
    try {
      buffer = fs.readFileSync(opts.zipPath);
    } catch (error) {
      return result(false, 'ARTIFACT_INPUT_MISSING', '读取产物 ZIP 失败：' + String(error && error.message));
    }
  }

  // 1. zipSha256：从最终字节重新计算，不接受调用方传入。
  const zipSha256 = sha256Hex(buffer);
  const expectedZip = stripShaPrefix(expected.zipSha256);
  if (expectedZip) {
    checks.push(check('zip-sha256', zipSha256 === expectedZip, { expected: expectedZip, actual: zipSha256 }));
    if (zipSha256 !== expectedZip) {
      return result(false, 'ARTIFACT_ZIP_DIGEST_MISMATCH', '重新计算的 zipSha256 与产物记录不一致', {
        zipSha256,
      });
    }
  } else {
    checks.push(check('zip-sha256', true, { actual: zipSha256, note: '调用方未提供期望值，仅记录实算值' }));
  }

  // 2. 安全解压到全新临时目录。
  let archive;
  try {
    archive = readZip(buffer);
  } catch (error) {
    const code = error instanceof ArtifactZipError ? error.code : 'ZIP_CORRUPT';
    checks.push(check('zip-safety', false, { code, message: String(error && error.message) }));
    return result(false, code, 'ZIP 安全校验失败：' + String(error && error.message), { zipSha256 });
  }
  checks.push(check('zip-safety', true, { entries: archive.entries.size, bytes: archive.totalBytes }));

  const workRoot = opts.workRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-export-verify-'));
  extractDir = fs.mkdtempSync(path.join(workRoot, 'extract-'));
  try {
    // 逐条再校验一次路径（读取侧已校验，这里防「校验与落盘之间」的语义漂移）。
    for (const relativePath of archive.order) {
      if (relativePath === BINDING_FILE) continue;
      safeWriteFile(extractDir, relativePath, archive.entries.get(relativePath));
    }
    checks.push(check('zip-extract', true, { files: archive.order.length }));
  } catch (error) {
    const code = error instanceof ArtifactZipError ? error.code : 'ZIP_EXTRACT_FAILED';
    checks.push(check('zip-extract', false, { code, message: String(error && error.message) }));
    return result(false, code, '安全解压失败：' + String(error && error.message), { zipSha256 });
  }

  const bindingBuffer = archive.entries.get(BINDING_FILE);
  if (!bindingBuffer) {
    checks.push(check('binding-present', false, { path: BINDING_FILE }));
    return result(false, 'ARTIFACT_BINDING_MISSING', '产物 ZIP 缺少 ' + BINDING_FILE, { zipSha256 });
  }
  let binding = null;
  try {
    binding = JSON.parse(bindingBuffer.toString('utf8'));
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) throw new Error('invalid binding');
  } catch {
    checks.push(check('binding-present', false, { reason: 'not-json' }));
    return result(false, 'ARTIFACT_BINDING_INVALID', '产物绑定清单不是合法 JSON', { zipSha256 });
  }
  checks.push(check('binding-present', true, { jobId: binding.jobId || null }));

  // 3. treeSha256：从解压后的规范化树重新计算（不含绑定清单本身）。
  const treeDigest = treeSha256(extractDir);
  const treeSha256Hex = stripShaPrefix(treeDigest);
  const expectedTree = stripShaPrefix(expected.treeSha256);
  const files = listTree(extractDir);
  checks.push(check('tree-file-count', true, { count: files.length }));
  if (binding.composer && typeof binding.composer.treeSha256 === 'string') {
    const boundTree = stripShaPrefix(binding.composer.treeSha256);
    checks.push(check('tree-sha256-vs-binding', boundTree === treeSha256Hex, { binding: boundTree, actual: treeSha256Hex }));
    if (boundTree !== treeSha256Hex) {
      return result(false, 'ARTIFACT_TREE_DIGEST_MISMATCH', '产物树摘要与绑定清单不一致（ZIP 被篡改或生成记录错误）', {
        zipSha256,
        treeSha256: treeSha256Hex,
      });
    }
  }
  if (expectedTree) {
    checks.push(check('tree-sha256', treeSha256Hex === expectedTree, { expected: expectedTree, actual: treeSha256Hex }));
    if (treeSha256Hex !== expectedTree) {
      return result(false, 'ARTIFACT_TREE_DIGEST_MISMATCH', '重新计算的 treeSha256 与产物记录不一致', {
        zipSha256,
        treeSha256: treeSha256Hex,
      });
    }
  } else {
    checks.push(check('tree-sha256', true, { actual: treeSha256Hex }));
  }

  // 4. 产物身份与任务一致。
  const identityProblems = validateBinding(binding, expected);
  checks.push(check('binding-identity', identityProblems.length === 0, identityProblems));
  if (identityProblems.length > 0) {
    return result(false, 'ARTIFACT_IDENTITY_MISMATCH', '产物身份与任务记录不一致：' + identityProblems.join('；'), {
      zipSha256,
      treeSha256: treeSha256Hex,
      binding,
    });
  }

  // 5. 生产产物不得含回环 / 明文 HTTP / 共享演示店回退。
  const findings = scanArtifactText(extractDir);
  checks.push(check('no-loopback-or-http', findings.length === 0, findings));
  if (findings.length > 0) {
    const code = findings.some((item) => item.kind === 'demo-store')
      ? 'ARTIFACT_DEMO_STORE_BINDING'
      : findings.some((item) => item.kind === 'plaintext-http')
        ? 'ARTIFACT_PLAINTEXT_HTTP'
        : 'ARTIFACT_LOOPBACK_REFERENCE';
    return result(false, code, '产物包含禁止的回环/明文 HTTP/演示店引用', {
      zipSha256,
      treeSha256: treeSha256Hex,
      binding,
      findings,
    });
  }

  return {
    ok: true,
    code: null,
    message: '产物复验通过',
    zipSha256,
    treeSha256: treeSha256Hex,
    fileCount: files.length,
    checks,
    binding,
    extractDir,
  };
}

module.exports = {
  BINDING_FILE,
  scanArtifactText,
  validateBinding,
  verifyArtifact,
};
