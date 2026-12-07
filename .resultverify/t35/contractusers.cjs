'use strict';
/** t35 收口第二问：谁还在用 DSL 生成的契约文件；新链路怎么处理 dry-run 的 DSL 系 issue 码。 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const SKIP = new Set(['node_modules', 'dist', 'build', '.git', '.tmp', '.resultverify', '.codeartsdoer', '.tools', '.npm-logs', '.security', 'miniprogram']);
const ROOTS = ['server/src', 'server/test', 'desktop', 'src', 'scripts', 'test'];

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const FILES = ROOTS.flatMap((root) => listFiles(path.join(ROOT, root)));

console.log('=== 谁 require DSL 生成的契约（contract.generated）===');
for (const file of FILES) {
  if (!/\.(cjs|mjs|js|ts)$/.test(file)) continue;
  const relative = rel(file);
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (/contract\.generated(-|\.)/.test(line) && /require|from '/.test(line)) {
      console.log(relative + ':' + (index + 1) + '  ' + line.trim().slice(0, 110));
    }
  });
}

console.log('\n=== code-loop 里怎么处理 dry-run / compare 的 DSL 系 issue 码 ===');
const codeLoopPath = 'desktop/frontend-reconstruct/code-loop.cjs';
const codeLoop = fs.readFileSync(path.join(ROOT, codeLoopPath), 'utf8');
codeLoop.split(/\r?\n/).forEach((line, index) => {
  if (/issue|DRY_RUN|CONSISTENCY|MINI_CHECK|SLOT_ANCHOR|dryRun|compareObservable/.test(line)) {
    console.log(codeLoopPath + ':' + (index + 1) + '  ' + line.trim().slice(0, 120));
  }
});

console.log('\n=== code-edit.cjs / base-candidate.cjs 是否引用 DSL 码 ===');
for (const relative of ['desktop/frontend-reconstruct/code-edit.cjs', 'desktop/frontend-reconstruct/base-candidate.cjs']) {
  const text = fs.readFileSync(path.join(ROOT, relative), 'utf8');
  const matched = text.split(/\r?\n/).map((line, index) => [line, index + 1]).filter(([line]) => /DRY_RUN_FAILED|CONSISTENCY_FAILED|MINI_CHECK_FAILED|SLOT_ANCHOR_MISSING|contract\.generated|CODE_EDIT_/.test(line));
  console.log('--- ' + relative + ' 命中 ' + matched.length + ' 行');
  for (const [line, index] of matched.slice(0, 8)) console.log('   ' + index + ': ' + line.trim().slice(0, 120));
}

console.log('\n=== adoption.cjs 的 runId 校验来源 ===');
const adoption = fs.readFileSync(path.join(ROOT, 'desktop/frontend-reconstruct/adoption.cjs'), 'utf8').split(/\r?\n/);
adoption.forEach((line, index) => {
  if (/frun|runId|RUN_ID|contract/.test(line)) console.log('adoption.cjs:' + (index + 1) + '  ' + line.trim().slice(0, 120));
});
