'use strict';
/**
 * t35 逐段证据表：契约每个「段」的符号被谁引用（只扫真实源码根）。
 * 输出 .resultverify/t35/segments.json + segments.md（可直接进文档草稿）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const SKIP = new Set(['node_modules', 'dist', 'build', '.git', '.tmp', '.resultverify', '.codeartsdoer', '.tools', '.npm-logs', '.security', 'miniprogram']);
const ROOTS = ['server/src', 'server/test', 'desktop', 'src', 'scripts', 'test', 'contracts', 'docs'];

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (/\.(cjs|mjs|js|ts|md|json)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const FILES = ROOTS.flatMap((root) => listFiles(path.join(ROOT, root)));
const TEXT = new Map(FILES.map((file) => [rel(file), fs.readFileSync(file, 'utf8')]));

const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'frontend-reconstruct.v1.json'), 'utf8'));
const desktopGenerated = fs.readFileSync(path.join(ROOT, 'desktop/frontend-reconstruct/contract.generated.cjs'), 'utf8');
const serverGenerated = fs.readFileSync(path.join(ROOT, 'server/src/agent/frontend-reconstruct/contract.generated.ts'), 'utf8');

/** 从生成模块里抠出 `const NAME = Object.freeze([...])` 的数组值，用来和契约段做内容匹配。 */
function arraySymbols(source, pattern) {
  const out = [];
  const regex = new RegExp(pattern, 'g');
  let match;
  while ((match = regex.exec(source)) !== null) {
    let raw = match[2];
    try {
      const values = JSON.parse(raw.replace(/Object\.freeze\(/g, '(').replace(/\)\s*;?$/, ''));
      out.push({ name: match[1], values });
    } catch (error) {
      // 忽略解析不了的（例如带 as const 的服务器侧）
      const cleaned = match[2].replace(/,(\s*[\]])/g, '$1');
      try {
        out.push({ name: match[1], values: JSON.parse(cleaned) });
      } catch (inner) {
        out.push({ name: match[1], values: null });
      }
    }
  }
  return out;
}

const desktopArrays = arraySymbols(desktopGenerated, 'const ([A-Z0-9_]+) = Object\\.freeze\\((\\[[^\\]]*\\])\\);');
const serverArrays = arraySymbols(serverGenerated, 'export const ([A-Z0-9_]+) = (\\[[^\\]]*\\]) as const;');

const allSymbols = [...desktopArrays, ...serverArrays];

function findSymbolForValue(values) {
  if (!Array.isArray(values)) return [];
  const wanted = JSON.stringify(values);
  return allSymbols.filter((entry) => entry.values && JSON.stringify(entry.values) === wanted).map((entry) => entry.name);
}

function filesMentioning(symbol) {
  const out = [];
  for (const [file, text] of TEXT) {
    if (file.startsWith('desktop/frontend-reconstruct/contract.generated.cjs')) continue;
    if (file.startsWith('server/src/agent/frontend-reconstruct/contract.generated.ts')) continue;
    if (file.startsWith('contracts/')) continue;
    if (new RegExp('\\b' + symbol + '\\b').test(text)) out.push(file);
  }
  return out;
}

const rows = [];

// enums
for (const [key, values] of Object.entries(contract.enums)) {
  const symbols = findSymbolForValue(values);
  const files = new Set();
  for (const symbol of symbols) {
    for (const file of filesMentioning(symbol)) files.add(file + ' (' + symbol + ')');
  }
  rows.push({ section: 'enums.' + key, symbols, users: [...files].sort() });
}

// limits 逐键
const limitSymbols = ['LIMITS', 'FRONTEND_LIMITS'];
for (const key of Object.keys(contract.limits)) {
  const files = [];
  for (const [file, text] of TEXT) {
    if (/contract\.generated/.test(file)) continue;
    if (new RegExp('(LIMITS|FRONTEND_LIMITS)\\.' + key + '\\b').test(text)) files.push(file);
  }
  rows.push({ section: 'limits.' + key, symbols: limitSymbols, users: files.sort() });
}

// keys 分组
for (const [key, values] of Object.entries(contract.keys)) {
  const symbols = findSymbolForValue(values);
  const files = new Set();
  for (const symbol of symbols) {
    for (const file of filesMentioning(symbol)) files.add(file + ' (' + symbol + ')');
  }
  rows.push({ section: 'keys.' + key, symbols, users: [...files].sort() });
}

// 顶层杂项
for (const [name, needle] of [
  ['policies.requiredActionsByPage', 'REQUIRED_ACTIONS_BY_PAGE'],
  ['inferredForbiddenTokens', 'INFERRED_FORBIDDEN_TOKENS'],
  ['forbiddenTextPatterns', 'FORBIDDEN_TEXT_PATTERNS'],
]) {
  rows.push({ section: name, symbols: [needle], users: filesMentioning(needle).sort() });
}

// patterns 逐键
const patternSymbols = {
  requestId: 'REQUEST_ID_PATTERN',
  runId: 'RUN_ID_PATTERN',
  projectId: 'PROJECT_ID_PATTERN',
  packId: 'PACK_ID_PATTERN',
  version: 'VERSION_PATTERN',
  regionId: 'REGION_ID_PATTERN',
  lowercaseId: 'LOWERCASE_ID_PATTERN',
  propId: 'PROP_ID_PATTERN',
  eventId: 'EVENT_ID_PATTERN',
  action: 'ACTION_PATTERN',
  dataPath: 'DATA_PATH_PATTERN',
  capability: 'CAPABILITY_PATTERN',
  questionField: 'QUESTION_FIELD_PATTERN',
  provider: 'PROVIDER_PATTERN',
  model: 'MODEL_PATTERN',
  hexColor: 'HEX_COLOR_PATTERN',
  controlChar: 'CONTROL_CHAR_PATTERN',
  controlCharNarrow: 'CONTROL_CHAR_NARROW_PATTERN',
};
for (const [key, symbol] of Object.entries(patternSymbols)) {
  rows.push({ section: 'patterns.' + key, symbols: [symbol], users: filesMentioning(symbol).sort() });
}

// 归属初判：只对「用户集合」做启发式分组，供人工复核（文档里以人工确认为准）
const NEW_CHAIN_FILES = /code-loop|code-edit|code-turn|base-candidate|capabilities|page-facts/;
const DSL_ONLY_FILES = /frontend-reconstruct\/(repair|schema|render|state|tools|service|controller|static-preview|visual-|draft|analyze)|frontendReconstruct\.mjs|frontend-reconstruct\.(contract|service|capabilities|visual-style|analyze)/;

const report = rows.map((row) => {
  const users = row.users.map((entry) => entry.replace(/\s*\((.*)\)$/, ''));
  const kept = users.filter((file) => NEW_CHAIN_FILES.test(file) && !DSL_ONLY_FILES.test(file));
  const dsl = users.filter((file) => DSL_ONLY_FILES.test(file));
  const other = users.filter((file) => !kept.includes(file) && !dsl.includes(file));
  return { ...row, kept, dsl, other };
});

fs.mkdirSync(path.join(ROOT, '.resultverify', 't35'), { recursive: true });
fs.writeFileSync(path.join(ROOT, '.resultverify', 't35', 'segments.json'), JSON.stringify(report, null, 2), 'utf8');

const md = ['| 段 | 生成符号 | 新链路/保留用户 | DSL 用户 | 其他（需人工判） |', '| --- | --- | --- | --- | --- |'];
for (const row of report) {
  md.push(
    '| `' +
      row.section +
      '` | ' +
      (row.symbols.join(', ') || '—') +
      ' | ' +
      (row.kept.length ? row.kept.length + ' 处' : '**0**') +
      ' | ' +
      row.dsl.length +
      ' | ' +
      row.other.length +
      ' |',
  );
}
fs.writeFileSync(path.join(ROOT, '.resultverify', 't35', 'segments.md'), md.join('\n') + '\n', 'utf8');

console.log('段数:', report.length);
for (const row of report) {
  const flag = row.kept.length === 0 && row.other.length === 0 ? '可删候选' : '仍有保留侧引用';
  console.log((row.section + '                                  ').slice(0, 34), flag, '| kept=' + row.kept.length, 'dsl=' + row.dsl.length, 'other=' + row.other.length, row.kept.slice(0, 2).join(','), row.other.slice(0, 2).join(','));
}
