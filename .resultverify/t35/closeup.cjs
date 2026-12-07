'use strict';
/** t35 归属收口：repair 码 与 runId 模式 的生产者/消费者证据。 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const SOURCE_ROOTS = ['server/src', 'server/test', 'desktop', 'src', 'scripts', 'test', 'contracts', 'docs'];
const SKIP = new Set(['node_modules', 'dist', 'build', '.git', '.tmp', '.resultverify', '.codeartsdoer', '.tools', '.npm-logs', '.security', 'miniprogram']);

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (/\.(cjs|mjs|js|ts|json|md)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const FILES = SOURCE_ROOTS.flatMap((root) => listFiles(path.join(ROOT, root))).map((file) => ({ absolute: file, relative: rel(file) }));
const cache = new Map();
const read = (relative) => {
  if (!cache.has(relative)) cache.set(relative, fs.readFileSync(path.join(ROOT, relative), 'utf8'));
  return cache.get(relative);
};

function hits(needle, limit) {
  const out = [];
  for (const file of FILES) {
    const text = read(file.relative);
    let index = text.indexOf(needle);
    while (index !== -1 && out.length < (limit || 40)) {
      out.push(file.relative + ':' + (text.slice(0, index).split(/\r?\n/).length));
      index = text.indexOf(needle, index + needle.length);
    }
  }
  return out;
}

const dsl = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'frontend-reconstruct.v1.json'), 'utf8'));
const codeEdit = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'frontend-code-edit.v1.json'), 'utf8'));

console.log('=== enums.repairIssueCodes 的值 ===');
console.log(JSON.stringify(dsl.enums.repairIssueCodes, null, 0));
console.log('\n=== 每个 repair 码：谁产生（grep 命中） ===');
for (const code of dsl.enums.repairIssueCodes) {
  const found = hits(code, 8);
  console.log(code.padEnd(34), found.length ? found.slice(0, 4).join(' , ') : '(0 命中 → 死码)');
}

console.log('\n=== code-edit 契约 issueCodes（新链路自己的码表） ===');
console.log(JSON.stringify(codeEdit.enums.issueCodes, null, 0));
const overlap = (codeEdit.enums.issueCodes || []).filter((code) => dsl.enums.repairIssueCodes.includes(code));
console.log('与 DSL repairIssueCodes 的交集:', JSON.stringify(overlap));

console.log('\n=== enums.draftErrorCodes（DRAFT_*，DSL 草稿校验专用？） ===');
console.log(JSON.stringify(dsl.enums.draftErrorCodes, null, 0));
for (const code of Object.values(dsl.enums.draftErrorCodes)) {
  const found = hits(code, 6);
  console.log(code.padEnd(26), found.length ? found.slice(0, 3).join(' , ') : '(0 命中)');
}

console.log('\n=== runId 模式 ^frun- 的校验位置（谁把 frun- 当规则用） ===');
console.log('契约里出现 frun-:', JSON.stringify(hits('frun-', 20)));
console.log('正则字面量 ^frun:', JSON.stringify(hits('^frun', 10)));
console.log('RUN_ID 常量名:', JSON.stringify(hits('RUN_ID', 12)));

console.log('\n=== rounds：新链路 roundsDefault/roundsLimit 的消费点 ===');
console.log('roundsDefault:', JSON.stringify(hits('roundsDefault', 10)));
console.log('roundsLimit:', JSON.stringify(hits('roundsLimit', 10)));
console.log('DSL maxRepairRounds 消费点:', JSON.stringify(hits('maxRepairRounds', 10)));
