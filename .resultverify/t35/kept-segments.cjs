'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = process.cwd();
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const contract = JSON.parse(read('contracts/frontend-reconstruct.v1.json'));
const kept = ['dry-run', 'compare', 'verify-runtime', 'registry-overlay', 'adoption', 'workspace', 'base-candidate', 'materialize', 'render', 'schema', 'index', 'code-loop', 'code-edit', 'code-edit-policy']
  .map((name) => ({ file: 'desktop/frontend-reconstruct/' + name + '.cjs', text: read('desktop/frontend-reconstruct/' + name + '.cjs') }));
const keptServer = ['capabilities.ts', 'page-facts.ts', 'code-turn-prompt.ts', 'code-turn.service.ts', 'code-turn.tools.ts', 'code-edit-schema.ts']
  .map((name) => ({ file: 'server/src/agent/frontend-reconstruct/' + name, text: read('server/src/agent/frontend-reconstruct/' + name) }));

for (const key of Object.keys(contract.enums)) {
  const symbol = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  const hits = [...kept, ...keptServer].filter((entry) => new RegExp('\\b' + symbol + '\\b').test(entry.text)).map((entry) => entry.file);
  if (hits.length) console.log('enums.' + key + ' (' + symbol + ') 被保留侧引用: ' + hits.join(', '));
}
console.log('--- limits ---');
for (const key of Object.keys(contract.limits)) {
  const hits = [...kept, ...keptServer].filter((entry) => new RegExp('(LIMITS|FRONTEND_LIMITS)\\.' + key + '\\b').test(entry.text)).map((entry) => entry.file);
  if (hits.length) console.log('limits.' + key + ' 被保留侧引用: ' + hits.join(', '));
}
console.log('--- keys ---');
for (const key of Object.keys(contract.keys)) {
  const symbol = ({ draft: 'DRAFT_KEYS', draftPage: 'DRAFT_PAGE_KEYS', component: 'COMPONENT_KEYS', slot: 'SLOT_KEYS', container: 'CONTAINER_KEYS', text: 'TEXT_KEYS', button: 'BUTTON_KEYS', dataProp: 'DATA_PROP_KEYS', literalProp: 'LITERAL_PROP_KEYS', layoutStyle: 'LAYOUT_STYLE_KEYS', textStyle: 'TEXT_STYLE_KEYS', draftPageJson: 'DRAFT_PAGE_JSON_KEYS', packPageJson: 'PACK_PAGE_JSON_KEYS', packPageJsonEmitted: 'PACK_PAGE_JSON_EMIT_KEYS' })[key];
  if (!symbol) continue;
  const hits = [...kept, ...keptServer].filter((entry) => new RegExp('\\b' + symbol + '\\b').test(entry.text)).map((entry) => entry.file);
  if (hits.length) console.log('keys.' + key + ' (' + symbol + ') 被保留侧引用: ' + hits.join(', '));
}
