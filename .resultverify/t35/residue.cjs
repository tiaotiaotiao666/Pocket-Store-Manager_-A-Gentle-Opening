'use strict';
/**
 * t35（H6）只读盘点 第二遍：三层引用（直接 require / 传递 / 运行时注入）+ 契约残留归属证据。
 * 不写仓库文件；产物落 .resultverify/t35/。
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, '.resultverify', 't35');

function listFiles(dir, filter) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...listFiles(full, filter));
    } else if (!filter || filter(full)) out.push(full);
  }
  return out.sort();
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const codeFiles = () =>
  listFiles(ROOT, (file) => /\.(cjs|mjs|js|ts)$/.test(file) && !file.includes('node_modules') && !rel(file).startsWith('dist/'));

/* ---------------- 1) 新链路入口的可达图（传递引用） ---------------- */
const ENTRY = [
  'desktop/frontend-reconstruct/code-loop.cjs',
  'desktop/frontend-reconstruct/code-edit.cjs',
  'desktop/frontend-reconstruct/base-candidate.cjs',
  'desktop/frontend-reconstruct-ipc.cjs',
  'server/src/agent/frontend-reconstruct/code-turn.service.ts',
  'server/src/agent/frontend-reconstruct/code-turn.tools.ts',
];

function resolveRequire(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(path.join(ROOT, fromFile)), spec);
  const candidates = [base, base + '.cjs', base + '.js', base + '.mjs', base + '.ts', path.join(base, 'index.cjs'), path.join(base, 'index.ts')];
  return candidates.map((candidate) => rel(candidate)).find((candidate) => fs.existsSync(path.join(ROOT, candidate))) || null;
}

const edges = new Map();
for (const file of codeFiles()) {
  const relative = rel(file);
  const text = fs.readFileSync(file, 'utf8');
  const specs = [
    ...[...text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]),
    ...[...text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map((match) => match[1]),
  ];
  for (const spec of specs) {
    const target = resolveRequire(relative, spec);
    if (!target) continue;
    if (!edges.has(relative)) edges.set(relative, new Set());
    edges.get(relative).add(target);
  }
}

const reachable = new Set();
const queue = [...ENTRY.filter((entry) => fs.existsSync(path.join(ROOT, entry)))];
while (queue.length > 0) {
  const current = queue.pop();
  if (reachable.has(current)) continue;
  reachable.add(current);
  for (const next of edges.get(current) || []) queue.push(next);
}

/* ---------------- 2) 直接 require 证据（谁引用共享件） ---------------- */
const SHARED = [
  'desktop/frontend-reconstruct/dry-run.cjs',
  'desktop/frontend-reconstruct/verify-runtime.cjs',
  'desktop/frontend-reconstruct/compare.cjs',
  'desktop/frontend-reconstruct/registry-overlay.cjs',
  'desktop/frontend-reconstruct/adoption.cjs',
  'desktop/frontend-reconstruct/workspace.cjs',
  'desktop/frontend-reconstruct/base-candidate.cjs',
  'desktop/frontend-reconstruct/materialize.cjs',
  'desktop/frontend-reconstruct/index.cjs',
  'desktop/frontend-reconstruct/render.cjs',
  'desktop/frontend-reconstruct/schema.cjs',
  'server/src/agent/frontend-reconstruct/capabilities.ts',
  'server/src/agent/frontend-reconstruct/page-facts.ts',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.ts',
  'server/src/agent/frontend-reconstruct/schema.ts',
  'server/src/agent/frontend-reconstruct/errors.ts',
  'server/src/agent/frontend-reconstruct/types.ts',
];

const directReferrers = {};
for (const target of SHARED) {
  const base = path.basename(target, path.extname(target));
  directReferrers[target] = [...edges.entries()]
    .filter(([from, tos]) => [...tos].some((to) => to === target) || false)
    .map(([from]) => from);
  if (directReferrers[target].length === 0) {
    // 兜底：按 basename 文本匹配（覆盖 dynamic require / 字符串拼接）
    const pattern = new RegExp(base + "(?:\\.cjs|\\.ts)?['\"]");
    directReferrers[target] = codeFiles()
      .map(rel)
      .filter((relative) => relative !== target && pattern.test(fs.readFileSync(path.join(ROOT, relative), 'utf8')));
  }
}

/* ---------------- 3) 运行时注入证据（IPC 把函数注入给 code-loop） ---------------- */
const ipcPath = path.join(ROOT, 'desktop', 'frontend-reconstruct-ipc.cjs');
const injection = [];
if (fs.existsSync(ipcPath)) {
  const text = fs.readFileSync(ipcPath, 'utf8');
  for (const needle of ['listFiles', 'dryRun', 'verifyRuntime', 'compare', 'applyProposal', 'buildBaseCandidate', 'materialize']) {
    const index = text.indexOf(needle);
    if (index === -1) continue;
    injection.push({ needle, line: text.slice(0, index).split(/\r?\n/).length });
  }
}

/* ---------------- 4) 契约残留：两份契约的对应关系 + 生产者/消费者 ---------------- */
function readJson(relative) {
  const absolute = path.join(ROOT, relative);
  if (!fs.existsSync(absolute)) return null;
  return JSON.parse(fs.readFileSync(absolute, 'utf8'));
}

const dslContract = readJson('contracts/frontend-reconstruct.v1.json');
const codeEditContract = readJson('contracts/frontend-code-edit.v1.json');

const dslEnums = dslContract && dslContract.enums ? dslContract.enums : {};
const codeEditEnums = codeEditContract && codeEditContract.enums ? codeEditContract.enums : {};
const dslPatterns = dslContract && dslContract.patterns ? dslContract.patterns : {};
const codeEditPatterns = codeEditContract && codeEditContract.patterns ? codeEditContract.patterns : {};
const dslLimits = dslContract && dslContract.limits ? dslContract.limits : {};
const codeEditLimits = codeEditContract && codeEditContract.limits ? codeEditContract.limits : {};

const files = codeFiles();
function occurrences(needle) {
  const hits = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    let index = text.indexOf(needle);
    while (index !== -1 && hits.length < 20) {
      hits.push({ file: rel(file), line: text.slice(0, index).split(/\r?\n/).length });
      index = text.indexOf(needle, index + needle.length);
    }
  }
  return hits;
}

const enumReport = {};
for (const [group, values] of Object.entries(dslEnums)) {
  if (!Array.isArray(values)) {
    enumReport[group] = { kind: 'object', inCodeEdit: Boolean(codeEditEnums[group]) };
    continue;
  }
  const items = values.map((value) => {
    if (typeof value !== 'string') return { value: String(value) };
    const hits = occurrences(value);
    const inCodeEdit = Boolean(codeEditEnums[group] && JSON.stringify(codeEditEnums[group]).includes(value));
    return { value, inCodeEdit, hits: hits.length, sample: hits.slice(0, 4) };
  });
  enumReport[group] = { kind: 'array', inCodeEdit: Boolean(codeEditEnums[group]), items };
}

const patternReport = {};
for (const [key, value] of Object.entries(dslPatterns)) {
  patternReport[key] = {
    value: typeof value === 'string' ? value : String(value),
    inCodeEdit: JSON.stringify(codeEditPatterns).includes(String(value).slice(0, 24)),
    hits: typeof value === 'string' ? occurrences(value.slice(0, Math.min(value.length, 18))).length : 0,
  };
}

const limitReport = {};
for (const [group, values] of Object.entries(dslLimits)) {
  if (values === null || typeof values !== 'object') {
    limitReport[group] = values;
    continue;
  }
  limitReport[group] = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      {
        value,
        inCodeEdit: JSON.stringify(codeEditLimits).includes('"' + key + '"'),
        hits: occurrences(String(key)).length,
      },
    ]),
  );
}

const report = {
  generatedAt: new Date().toISOString(),
  entry: ENTRY,
  reachableFromNewChain: [...reachable].sort(),
  sharedReachability: SHARED.map((target) => ({
    path: target,
    reachableFromNewChain: reachable.has(target),
    directReferrers: directReferrers[target],
  })),
  injection,
  dslContractKeys: dslContract ? Object.keys(dslContract) : null,
  codeEditContractKeys: codeEditContract ? Object.keys(codeEditContract) : null,
  codeEditPatternsKeys: Object.keys(codeEditPatterns),
  codeEditEnumsKeys: Object.keys(codeEditEnums),
  enumReport,
  patternReport,
  limitReport,
};

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'residue.json'), JSON.stringify(report, null, 2), 'utf8');

console.log('新链路可达文件数:', report.reachableFromNewChain.length);
for (const item of report.sharedReachability) {
  console.log(
    (item.reachableFromNewChain ? '[可达] ' : '[不可达] ') +
      item.path +
      '  直接引用: ' +
      item.directReferrers.length +
      (item.directReferrers.length ? ' (' + item.directReferrers.slice(0, 3).join(', ') + ')' : ''),
  );
}
console.log('IPC 注入点:', JSON.stringify(report.injection));
console.log('code-edit 契约 patterns 键:', report.codeEditPatternsKeys.join(','));
console.log('code-edit 契约 enums 键:', report.codeEditEnumsKeys.join(','));
