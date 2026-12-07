'use strict';
/** 生成 R4 用的三分类（第一批可删 / 随 Phase 3 删 / 必须保留），结果直接打印成可粘贴的 JS 数组。 */
const fs = require('fs');
const path = require('path');
const ROOT = process.cwd();
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const contract = JSON.parse(read('contracts/frontend-reconstruct.v1.json'));

const HARD_KEEP = ['static-preview', 'verify-runtime', 'registry-overlay', 'adoption', 'workspace', 'base-candidate', 'materialize', 'index', 'dry-run', 'compare', 'code-loop', 'code-edit', 'code-edit-policy'];
const DRAFT_OWNERS = ['schema', 'render'];
const keptHard = HARD_KEEP.map((n) => ({ file: n + '.cjs', text: read('desktop/frontend-reconstruct/' + n + '.cjs') }))
  .concat(['capabilities.ts', 'page-facts.ts', 'code-turn-prompt.ts', 'code-turn.service.ts', 'code-turn.tools.ts', 'code-edit-schema.ts']
    .map((n) => ({ file: n, text: read('server/src/agent/frontend-reconstruct/' + n) })))
  .concat([{ file: 'frontend-capabilities.cjs', text: read('scripts/frontend-capabilities.cjs') }]);
const draftOwners = DRAFT_OWNERS.map((n) => ({ file: n + '.cjs', text: read('desktop/frontend-reconstruct/' + n + '.cjs') }));

const enumSymbol = (key) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
const KEY_SYMBOL = { draft: 'DRAFT_KEYS', draftPage: 'DRAFT_PAGE_KEYS', component: 'COMPONENT_KEYS', slot: 'SLOT_KEYS', container: 'CONTAINER_KEYS', text: 'TEXT_KEYS', button: 'BUTTON_KEYS', dataProp: 'DATA_PROP_KEYS', literalProp: 'LITERAL_PROP_KEYS', layoutStyle: 'LAYOUT_STYLE_KEYS', textStyle: 'TEXT_STYLE_KEYS', draftPageJson: 'DRAFT_PAGE_JSON_KEYS', packPageJson: 'PACK_PAGE_JSON_KEYS', packPageJsonEmitted: 'PACK_PAGE_JSON_EMIT_KEYS' };

function classify(symbol, matcher) {
  const hard = keptHard.filter((entry) => matcher(entry.text, symbol)).map((entry) => entry.file);
  const draft = draftOwners.filter((entry) => matcher(entry.text, symbol)).map((entry) => entry.file);
  if (hard.length) return { cls: 'KEEP', who: hard };
  if (draft.length) return { cls: 'BATCH2', who: draft };
  return { cls: 'BATCH1', who: [] };
}

const result = { BATCH1: [], BATCH2: [], KEEP: [] };
const detail = [];
for (const key of Object.keys(contract.enums)) {
  const symbol = enumSymbol(key);
  const verdict = classify(symbol, (text, sym) => new RegExp('\\b' + sym + '\\b').test(text));
  result[verdict.cls].push('enums.' + key);
  detail.push([verdict.cls, 'enums.' + key, verdict.who.join(',')]);
}
for (const key of Object.keys(contract.keys)) {
  const symbol = KEY_SYMBOL[key];
  if (!symbol) continue;
  const verdict = classify(symbol, (text, sym) => new RegExp('\\b' + sym + '\\b').test(text));
  result[verdict.cls].push('keys.' + key);
  detail.push([verdict.cls, 'keys.' + key, verdict.who.join(',')]);
}
for (const key of Object.keys(contract.limits)) {
  const verdict = classify(key, (text, sym) => new RegExp('(LIMITS|FRONTEND_LIMITS)\\.' + sym + '\\b').test(text));
  result[verdict.cls].push('limits.' + key);
  detail.push([verdict.cls, 'limits.' + key, verdict.who.join(',')]);
}

for (const cls of ['BATCH1', 'BATCH2', 'KEEP']) {
  console.log('\n=== ' + cls + ' (' + result[cls].length + ') ===');
  console.log(JSON.stringify(result[cls], null, 0));
}
console.log('\n=== KEEP 的持有者 ===');
for (const [cls, name, who] of detail) if (cls === 'KEEP') console.log('  ' + name + ' ← ' + who);
console.log('\n=== BATCH2 的持有者 ===');
for (const [cls, name, who] of detail) if (cls === 'BATCH2') console.log('  ' + name + ' ← ' + who);
