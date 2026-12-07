'use strict';
const fs = require('fs');
const report = JSON.parse(fs.readFileSync('.resultverify/t35/residue.json', 'utf8'));

console.log('=== DSL 契约 patterns ===');
for (const [key, info] of Object.entries(report.patternReport)) {
  console.log(key.padEnd(18), 'inCodeEdit=' + info.inCodeEdit, 'hits=' + info.hits, '|', String(info.value).slice(0, 70));
}
console.log('\n=== DSL 契约 limits ===');
for (const [group, values] of Object.entries(report.limitReport)) {
  if (values === null || typeof values !== 'object') continue;
  for (const [key, info] of Object.entries(values)) {
    if (info === null || typeof info !== 'object') continue;
    console.log((group + '.' + key).padEnd(42), 'inCodeEdit=' + info.inCodeEdit, 'hits=' + info.hits, 'value=' + info.value);
  }
}
console.log('\n=== DSL 契约 enums 分组 ===');
for (const [group, info] of Object.entries(report.enumReport)) {
  if (info.kind !== 'array') {
    console.log(group, '(object) inCodeEdit=' + info.inCodeEdit);
    continue;
  }
  const dead = info.items.filter((item) => item.hits === 0);
  const alive = info.items.filter((item) => item.hits > 0);
  console.log(group, '共', info.items.length, '项; 代码里 0 命中(疑死码)', dead.length, '; 有命中', alive.length, '; inCodeEdit=' + info.inCodeEdit);
  for (const item of dead.slice(0, 8)) console.log('   DEAD', item.value);
  for (const item of alive.slice(0, 8)) {
    console.log('   LIVE', item.value, '->', item.sample.map((hit) => hit.file + ':' + hit.line).join(' , '));
  }
}
