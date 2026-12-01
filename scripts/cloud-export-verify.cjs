#!/usr/bin/env node
'use strict';

/**
 * 独立复验入口（C1 §六）：`node scripts/cloud-export-verify.cjs --artifact <zip> --expected <json>`
 *
 * 与 Worker 完全分离：只读产物 ZIP 和「期望身份」JSON，自己重算 zipSha256 / treeSha256 并展开复验。
 * 退出码：0 = 复验通过；1 = 复验失败；2 = 用法错误。
 *
 * `--expected` 可以是文件路径或内联 JSON 字符串。可识别字段：
 *   jobId, artifactId, specDigest, projectId, storeId, storeConfigVersion, catalogVersion,
 *   zipSha256, treeSha256
 */

const fs = require('node:fs');

const { verifyArtifact } = require('./composer/artifact-verify.cjs');

function readArg(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return null;
  const value = argv[index + 1];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readExpected(raw) {
  if (!raw) return {};
  if (raw.trim().startsWith('{')) return JSON.parse(raw);
  return JSON.parse(fs.readFileSync(raw, 'utf8'));
}

function main(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const artifact = readArg(args, '--artifact');
  if (!artifact) {
    console.error('用法：node scripts/cloud-export-verify.cjs --artifact <zip> [--expected <json|file>]');
    return 2;
  }
  let expected;
  try {
    expected = readExpected(readArg(args, '--expected'));
  } catch (error) {
    console.error('--expected 解析失败：' + String(error && error.message));
    return 2;
  }

  const result = verifyArtifact({ zipPath: artifact, expected });
  if (args.includes('--json')) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    console.log(`产物：${artifact}`);
    console.log(`复验结果：${result.ok ? 'PASS' : 'FAIL'}`);
    console.log(`zipSha256：${result.zipSha256}`);
    console.log(`treeSha256：${result.treeSha256}`);
    console.log(`文件数：${result.fileCount}`);
    if (!result.ok) console.log(`错误码：${result.code}｜${result.message}`);
    for (const item of result.checks) {
      console.log(`- [${item.ok ? 'ok' : 'fail'}] ${item.id}`);
    }
  }
  return result.ok ? 0 : 1;
}

module.exports = { main };

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}
