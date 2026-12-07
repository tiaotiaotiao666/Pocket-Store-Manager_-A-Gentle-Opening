'use strict';
const fs = require('fs');
const path = require('path');
const dirs = ['domain', 'state', 'services'];
for (const dir of dirs) {
  const root = path.join('templates/base/ordering-base/1.0.0/src', dir);
  for (const name of fs.readdirSync(root).filter((f) => f.endsWith('.js')).sort()) {
    const text = fs.readFileSync(path.join(root, name), 'utf8');
    const idx = text.indexOf('/**');
    let line = null;
    if (idx !== -1) {
      const end = text.indexOf('*/', idx);
      for (const raw of text.slice(idx + 3, end).split('\n')) {
        const trimmed = raw.replace(/^\s*\*\s?/, '').trim();
        if (trimmed) {
          line = trimmed.slice(0, 100);
          break;
        }
      }
    }
    console.log(dir + '/' + name + ' :: leading=' + (text.trimStart().startsWith('/**') ? 'yes' : 'no') + ' :: ' + (line === null ? '(no jsdoc)' : line));
  }
}
