'use strict';
const fs = require('fs');
const text = fs.readFileSync('scripts/agent-smoke.cjs', 'utf8');
const needles = [
  "'识别并生成候选方案'",
  "'上传截图'",
  "'补充要求'",
  "'目标页（首页或菜单页）'",
  "'返回模板库匹配'",
  "'参考图重构工作区'",
  '识别并生成候选方案',
];
for (const needle of needles) console.log((text.includes(needle) ? 'OK   ' : 'MISS ') + needle);
const index = text.indexOf('FRONTEND_PANEL_TEXTS');
console.log(text.slice(index, index + 500));
