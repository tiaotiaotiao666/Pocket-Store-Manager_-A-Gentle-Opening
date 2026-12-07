'use strict';
const fs = require('fs');
const text = fs.readFileSync('scripts/agent-smoke.cjs', 'utf8');
console.log('name.includes():', /name\.includes\('：'\)/.test(text));
const want = "assertSnap(snap, FRONTEND_PANEL_TEXTS, '参考图重构工作区控件')";
console.log('assertSnap full:', text.includes(want));
const index = text.indexOf('function assertFrontendPanel');
console.log(text.slice(Math.max(0, index - 300), index + 800));
