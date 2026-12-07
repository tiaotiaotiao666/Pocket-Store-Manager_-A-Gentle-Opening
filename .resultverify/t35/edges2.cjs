'use strict';
/** t35：把「需先切边」的每一项都落到符号级证据。 */
const fs = require('fs');
const path = require('path');
const ROOT = process.cwd();
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function grep(file, pattern, context) {
  const lines = read(file).split(/\r?\n/);
  const out = [];
  lines.forEach((line, index) => {
    if (new RegExp(pattern).test(line)) {
      out.push({ line: index + 1, text: line.trim() });
    }
  });
  console.log('---- ' + file + ' / ' + pattern + ' → ' + out.length + ' 处');
  for (const hit of out.slice(0, context || 8)) console.log('   ' + hit.line + ': ' + hit.text.slice(0, 150));
  return out;
}

// 1) 服务端 index.ts 被谁引入（Nest 模块注册在哪）
console.log('### 1) server frontend-reconstruct/index.ts 的使用者');
for (const file of ['server/src/agent/agent.module.ts', 'server/src/agent/frontend-reconstruct/index.ts', 'server/src/agent/frontend-reconstruct/controller.ts']) {
  if (!fs.existsSync(path.join(ROOT, file))) {
    console.log('  (缺) ' + file);
    continue;
  }
  console.log('  ' + file + ': ' + read(file).split(/\r?\n/).length + ' 行');
}
grep('server/src/agent/frontend-reconstruct/index.ts', '.', 20);
grep('server/src/agent/agent.module.ts', 'frontend-reconstruct', 10);

// 2) dry-run 里 materializeCandidate 的使用上下文（是否只在 draft 分支）
console.log('\n### 2) dry-run.cjs 的 materializeCandidate 分支');
grep('desktop/frontend-reconstruct/dry-run.cjs', 'materializeCandidate|isDraft|candidateFiles|projection', 30);

// 3) repair.cjs 里 REPAIR_ISSUE_CODES 是什么、dry-run 用它做啥
console.log('\n### 3) repair.cjs 的 REPAIR_ISSUE_CODES 定义与 dry-run 用法');
grep('desktop/frontend-reconstruct/repair.cjs', 'REPAIR_ISSUE_CODES', 6);
grep('desktop/frontend-reconstruct/dry-run.cjs', 'REPAIR_ISSUE_CODES[\\s\\S]{0,40}|REPAIR_ISSUE_CODES\\.', 10);

// 4) compare.cjs 从 render.cjs 拿了什么
console.log('\n### 4) compare.cjs 从 render.cjs 导入的符号');
const compareLines = read('desktop/frontend-reconstruct/compare.cjs').split(/\r?\n/);
for (let i = 25; i < 45; i += 1) console.log('   ' + (i + 1) + ': ' + compareLines[i]);
const renderSymbols = compareLines.slice(25, 40).join(' ').match(/[A-Za-z_$][A-Za-z0-9_$]*/g) || [];
const found = new Set();
for (const symbol of renderSymbols) {
  if (!/^[A-Z]/.test(symbol) && !/^[a-z][A-Za-z0-9]*$/.test(symbol)) continue;
  const uses = [];
  compareLines.forEach((row, index) => {
    if (index < 45) return;
    if (new RegExp('\\b' + symbol + '\\b').test(row)) uses.push(index + 1);
  });
  if (uses.length) found.add(symbol + '→行 ' + uses.slice(0, 4).join(',') + ' (' + uses.length + ')');
}
console.log('   compare 真正再用到的 render 符号: ' + [...found].join(' | '));

// 5) 服务端 schema.ts 里 facts 校验 vs draft 校验各自规模
console.log('\n### 5) server schema.ts 结构：facts 校验函数 vs draft 校验函数');
const schemaLines = read('server/src/agent/frontend-reconstruct/schema.ts').split(/\r?\n/);
const exported = [];
schemaLines.forEach((line, index) => {
  if (/^export (function|const|type|interface|class) /.test(line.trim())) exported.push((index + 1) + ': ' + line.trim().slice(0, 110));
});
console.log('  导出符号 ' + exported.length + ' 个：');
for (const item of exported) console.log('    ' + item);
