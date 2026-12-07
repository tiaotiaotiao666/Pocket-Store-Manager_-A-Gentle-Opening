'use strict';
/** t35 最后一批事实：facts 加载器归属、dry-run 分支条件、DSL 测试清点、行数表。 */
const fs = require('fs');
const path = require('path');
const ROOT = process.cwd();
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const lineCount = (file) => {
  const text = read(file);
  if (text === '') return 0;
  const parts = text.split(/\r?\n/);
  return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
};

console.log('### 1) loadPackagedFacts 定义与调用者');
const scanDirs = ['desktop', 'server/src', 'scripts', 'test', 'server/test', 'src'];
const hits = [];
function walk(dir) {
  if (!fs.existsSync(path.join(ROOT, dir))) return;
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (['node_modules', 'dist', '.tmp', '.git'].includes(entry.name)) continue;
    const rel = dir + '/' + entry.name;
    if (entry.isDirectory()) walk(rel);
    else if (/\.(cjs|js|mjs|ts)$/.test(entry.name)) {
      const text = read(rel);
      if (text.includes('loadPackagedFacts')) {
        const lines = text.split(/\r?\n/);
        lines.forEach((line, index) => {
          if (line.includes('loadPackagedFacts')) hits.push(rel + ':' + (index + 1) + '  ' + line.trim().slice(0, 120));
        });
      }
    }
  }
}
for (const dir of scanDirs) walk(dir);
for (const hit of hits) console.log('  ' + hit);

console.log('\n### 2) dry-run.cjs 430-470（materializeCandidate 分支条件）');
read('desktop/frontend-reconstruct/dry-run.cjs').split(/\r?\n/).forEach((line, index) => {
  if (index >= 425 && index <= 470) console.log('  ' + (index + 1) + ': ' + line);
});

console.log('\n### 3) 服务端 frontend-reconstruct 测试清点（文件 / 行数 / 是否 code-turn）');
const testDir = 'server/test';
for (const name of fs.readdirSync(path.join(ROOT, testDir)).sort()) {
  if (!/frontend-reconstruct|code-turn|agent-runtime\.turn-runner/.test(name)) continue;
  console.log('  ' + lineCount(testDir + '/' + name).toString().padStart(6) + '  ' + name);
}
console.log('\n### 3b) 根 test/ 里与 frontend-reconstruct / DSL 相关的测试');
for (const name of fs.readdirSync(path.join(ROOT, 'test')).sort()) {
  if (!/frontend|agent-workspace/.test(name)) continue;
  console.log('  ' + lineCount('test/' + name).toString().padStart(6) + '  ' + name);
}

console.log('\n### 4) 候选删除/保留文件行数快照');
const FILES = [
  'server/src/agent/frontend-reconstruct/index.ts',
  'server/src/agent/frontend-reconstruct/controller.ts',
  'server/src/agent/frontend-reconstruct/service.ts',
  'server/src/agent/frontend-reconstruct/tools.ts',
  'server/src/agent/frontend-reconstruct/state.ts',
  'server/src/agent/frontend-reconstruct/prompt.ts',
  'server/src/agent/frontend-reconstruct/model-schema.ts',
  'server/src/agent/frontend-reconstruct/schema.ts',
  'server/src/agent/frontend-reconstruct/types.ts',
  'server/src/agent/frontend-reconstruct/errors.ts',
  'server/src/agent/frontend-reconstruct/contract.generated.ts',
  'server/src/agent/frontend-reconstruct/capabilities.ts',
  'server/src/agent/frontend-reconstruct/page-facts.ts',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.json',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.ts',
  'server/src/agent/frontend-reconstruct/code-turn.controller.ts',
  'server/src/agent/frontend-reconstruct/code-turn.service.ts',
  'server/src/agent/frontend-reconstruct/code-turn.tools.ts',
  'server/src/agent/frontend-reconstruct/code-turn-prompt.ts',
  'server/src/agent/frontend-reconstruct/code-edit-schema.ts',
  'server/src/agent/frontend-reconstruct/code-edit-contract.generated.ts',
  'desktop/frontend-reconstruct/index.cjs',
  'desktop/frontend-reconstruct/repair.cjs',
  'desktop/frontend-reconstruct/render.cjs',
  'desktop/frontend-reconstruct/schema.cjs',
  'desktop/frontend-reconstruct/materialize.cjs',
  'desktop/frontend-reconstruct/dry-run.cjs',
  'desktop/frontend-reconstruct/compare.cjs',
  'desktop/frontend-reconstruct/verify-runtime.cjs',
  'desktop/frontend-reconstruct/registry-overlay.cjs',
  'desktop/frontend-reconstruct/adoption.cjs',
  'desktop/frontend-reconstruct/workspace.cjs',
  'desktop/frontend-reconstruct/base-candidate.cjs',
  'desktop/frontend-reconstruct/static-preview.cjs',
  'desktop/frontend-reconstruct/verification-status.cjs',
  'desktop/frontend-reconstruct/contract.generated.cjs',
  'desktop/frontend-reconstruct/code-loop.cjs',
  'desktop/frontend-reconstruct/code-edit.cjs',
  'desktop/frontend-reconstruct/code-edit-policy.cjs',
  'desktop/frontend-reconstruct/code-edit-contract.generated.cjs',
  'contracts/frontend-reconstruct.v1.json',
  'contracts/frontend-code-edit.v1.json',
  'scripts/frontend-contract.cjs',
  'scripts/frontend-contract-cases.cjs',
  'scripts/frontend-capabilities.cjs',
];
let total = 0;
for (const file of FILES) {
  if (!fs.existsSync(path.join(ROOT, file))) {
    console.log('  (缺) ' + file);
    continue;
  }
  const count = lineCount(file);
  total += count;
  console.log('  ' + String(count).padStart(6) + '  ' + file);
}
console.log('  ------ 合计 ' + total + ' 行');
