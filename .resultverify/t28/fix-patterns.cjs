'use strict';
const fs = require('fs');
const p = 'scripts/frontend-capabilities.cjs';
let t = fs.readFileSync(p, 'utf8');
const pairs = [
  ["assertPattern(moduleName, LOWERCASE_ID_PATTERN, 'service module');", "assertPattern(moduleName, MODULE_ID_PATTERN, 'service module');"],
  ["assertPattern(moduleName, LOWERCASE_ID_PATTERN, 'domain module');", "assertPattern(moduleName, MODULE_ID_PATTERN, 'domain module');"],
  ["assertPattern(moduleName, LOWERCASE_ID_PATTERN, 'state module');", "assertPattern(moduleName, MODULE_ID_PATTERN, 'state module');"],
  ["assertPattern(fact.module, LOWERCASE_ID_PATTERN, 'services.module');", "assertPattern(fact.module, MODULE_ID_PATTERN, 'services.module');"],
  ["assertPattern(fact.module, LOWERCASE_ID_PATTERN, 'domain.module');", "assertPattern(fact.module, MODULE_ID_PATTERN, 'domain.module');"],
  ["assertPattern(fact.module, LOWERCASE_ID_PATTERN, 'state.module');", "assertPattern(fact.module, MODULE_ID_PATTERN, 'state.module');"],
];
let n = 0;
for (const pair of pairs) {
  if (!t.includes(pair[0])) {
    console.log('MISS: ' + pair[0]);
    continue;
  }
  t = t.split(pair[0]).join(pair[1]);
  n += 1;
}
fs.writeFileSync(p, t);
console.log('replaced ' + n);
