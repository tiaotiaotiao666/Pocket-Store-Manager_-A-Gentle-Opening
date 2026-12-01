'use strict';

// Read the Composer output, including slot expansions and registered component
// templates. Only passive markup is emitted. Dynamic data is shown as a placeholder.
const fs = require('node:fs');
const path = require('node:path');
const { parseWxml } = require('../../scripts/frontend-source/parse.cjs');
const { TARGET_PAGES } = require('./contract.generated.cjs');
const escape = value => value.replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);

function buildStaticPreview(outputDir, pageId) {
  if (!TARGET_PAGES.includes(pageId)) throw new Error('未知页面');
  const root = fs.realpathSync(outputDir);
  function read(file) {
    const full = fs.realpathSync(path.join(root, file));
    if (!full.startsWith(root + path.sep) || fs.statSync(full).size > 128 * 1024) throw new Error('候选预览文件越界');
    return fs.readFileSync(full, 'utf8');
  }
  const base = `pages/${pageId}/index`;
  const page = JSON.parse(read(base + '.json'));
  const components = page.usingComponents || {};
  const css = new Map();
  function style(file) {
    if (css.has(file)) return;
    const rules = read(file).replace(/@import[^;]*;/g, '').replace(/(-?\d+(?:\.\d+)?)rpx/g, (_, n) => (Number(n)/2)+'px');
    // Disallow HTML delimiters. The frame also has a deny-all resource policy.
    css.set(file, rules.replace(/</g, '\\3c '));
  }
  style('theme.generated.wxss'); style(base + '.wxss');
  let count = 0;
  function render(node, inComponent = false) {
    if (++count > 2400) throw new Error('预览节点超过上限');
    if (node.type === 'text') return escape(node.value.replace(/{{[\s\S]*?}}/g, '〔动态内容〕'));
    const attrs = Object.fromEntries((node.attributes || []).map(a => [a.name, a.value]));
    if (attrs.visible === '{{false}}' || attrs['wx:if'] === '{{false}}') return '';
    const cls = escape((attrs.class || '').replace(/{{.*?}}/g, '').replace(/[^\w -]/g, ''));
    const component = Object.hasOwn(components, node.name) && components[node.name];
    if (!inComponent && typeof component === 'string' && /^\/components\/[a-z0-9-]+\/index$/.test(component)) {
      const source = component.slice(1);
      style(source + '.wxss');
      return `<div class="${cls}">${render(parseWxml(read(source + '.wxml')), true)}</div>`;
    }
    if (node.name === 'image') return '<span aria-label="图片占位">▧</span>';
    const children = node.children.map(child => render(child, inComponent)).join('');
    if (node.type === 'root') return children;
    const tag = node.name === 'text' ? 'span' : node.name === 'button' ? 'button' : 'div';
    return `<${tag} class="${cls}">${children}</${tag}>`;
  }
  const body = render(parseWxml(read(base + '.wxml')));
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>body{font:14px system-ui;margin:0;padding:12px}*{box-sizing:border-box}${[...css.values()].join('\n').replace(/\bpage\s*\{/g,'body{')}</style><body>${body}</body>`;
  if (Buffer.byteLength(html) > 240 * 1024) throw new Error('预览超出大小限制');
  return { pageId, html };
}
module.exports = { buildStaticPreview };
