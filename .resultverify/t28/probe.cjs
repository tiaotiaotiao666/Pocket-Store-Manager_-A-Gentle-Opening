'use strict';
const fs = require('fs');
const path = require('path');
const base = 'templates/base/ordering-base/1.0.0/src/components';
const cat = 'templates/catalog/components';
for (const id of fs.readdirSync(base)) {
  const js = fs.readFileSync(path.join(base, id, 'index.js'), 'utf8');
  const wxml = fs.readFileSync(path.join(base, id, 'index.wxml'), 'utf8');
  const propsBlock = js.match(/properties\s*:\s*\{([\s\S]*?)\n {2}\}/);
  const trig = [...js.matchAll(/triggerEvent\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  console.log('=== ' + id);
  console.log('  properties block:', !!propsBlock);
  if (propsBlock) console.log('  raw: ' + propsBlock[1].replace(/\s+/g, ' ').trim().slice(0, 400));
  console.log('  triggerEvent: ' + [...new Set(trig)].join(','));
  console.log('  slot: ' + (/<slot/.test(wxml) ? 'yes' : 'no'));
  const cj = path.join(cat, id + '.json');
  if (fs.existsSync(cj)) {
    const c = JSON.parse(fs.readFileSync(cj, 'utf8'));
    const iface = c.interface || {};
    console.log('  catalog props: ' + (iface.props || []).map((p) => p.name).join(','));
    console.log('  catalog events: ' + (iface.events || []).map((e) => e.name).join(','));
  } else {
    console.log('  catalog: MISSING');
  }
}
