'use strict';
/**
 * t35（H6）只读盘点 第三遍：只扫**真实源码根**（排除 .tmp/.resultverify/.codeartsdoer/.tools/.npm-logs/dist），
 * 并把 DSL 契约里「repair 码表 / runId / rounds」三块的归属问题查清。
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, '.resultverify', 't35');
const SOURCE_ROOTS = ['server/src', 'server/test', 'desktop', 'src', 'scripts', 'test', 'contracts', 'docs'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.tmp', '.resultverify', '.codeartsdoer', '.tools', '.npm-logs', '.security', 'miniprogram']);

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (/\.(cjs|mjs|js|ts|json|md)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const ALL_FILES = SOURCE_ROOTS.flatMap((root) => listFiles(path.join(ROOT, root))).map((file) => ({ absolute: file, relative: rel(file) }));
const TEXT_CACHE = new Map();
function readText(relative) {
  if (!TEXT_CACHE.has(relative)) TEXT_CACHE.set(relative, fs.readFileSync(path.join(ROOT, relative), 'utf8'));
  return TEXT_CACHE.get(relative);
}

function findOccurrences(needle, options) {
  const opts = options || {};
  const hits = [];
  for (const file of ALL_FILES) {
    if (opts.exclude && opts.exclude.some((prefix) => file.relative.startsWith(prefix))) continue;
    const text = readText(file.relative);
    let index = text.indexOf(needle);
    while (index !== -1 && hits.length < (opts.limit || 40)) {
      hits.push({ file: file.relative, line: text.slice(0, index).split(/\r?\n/).length });
      index = text.indexOf(needle, index + needle.length);
    }
  }
  return hits;
}

/* ---------- DSL 契约结构（找 repair 码表 / runId / rounds 的真实位置） ---------- */
const dsl = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'frontend-reconstruct.v1.json'), 'utf8'));
const codeEdit = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'frontend-code-edit.v1.json'), 'utf8'));

function shapeOf(value, depth) {
  if (depth > 2) return typeof value;
  if (Array.isArray(value)) return value.length <= 6 ? value.map((item) => (typeof item === 'string' ? item : typeof item)) : 'array(' + value.length + ')';
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) out[key] = shapeOf(inner, depth + 1);
    return out;
  }
  return value;
}

const structure = {
  dslTopKeys: Object.keys(dsl),
  dslEnumsKeys: Object.keys(dsl.enums || {}),
  dslLimits: shapeOf(dsl.limits, 0),
  dslPolicies: shapeOf(dsl.policies, 0),
  dslKeys: shapeOf(dsl.keys, 0),
  codeEditTopKeys: Object.keys(codeEdit),
  codeEditEnums: shapeOf(codeEdit.enums, 0),
  codeEditLimits: shapeOf(codeEdit.limits, 0),
};

/* ---------- 三个归属问题，各给生产者/消费者证据 ---------- */
const investigation = {};

// 1) repair 相关码（DSL 里叫什么都查一遍）
const repairCandidates = [];
for (const [key, value] of Object.entries(dsl.enums || {})) {
  if (/repair|issue|error|problem/i.test(key)) repairCandidates.push({ where: 'enums.' + key, shape: shapeOf(value, 0) });
}
for (const [key, value] of Object.entries(dsl.policies || {})) {
  if (/repair|issue|error/i.test(key)) repairCandidates.push({ where: 'policies.' + key, shape: shapeOf(value, 0) });
}
investigation.repairCandidates = repairCandidates;

const REPAIR_TOKENS = ['repair', 'FRONTEND_REPAIR_LIMIT_EXCEEDED', 'issueCode', 'issueCodes', 'allowedIssueCodes'];
investigation.repairTokenHits = Object.fromEntries(
  REPAIR_TOKENS.map((token) => [token, findOccurrences(token, { limit: 12 })]),
);

// 2) runId 模式：DSL patterns.runId vs code-edit 契约里是否有同义项
investigation.runId = {
  dslPattern: dsl.patterns && dsl.patterns.runId ? dsl.patterns.runId : null,
  dslPatternsKeys: Object.keys(dsl.patterns || {}),
  codeEditHasRunIdPattern: Boolean(codeEdit.patterns && codeEdit.patterns.runId),
  codeEditPatternsKeys: Object.keys(codeEdit.patterns || {}),
  codeEditHasRunIdAnywhere: JSON.stringify(codeEdit).includes('runId'),
  runIdOccurrences: findOccurrences('frun-', { limit: 20 }),
  runIdKeyHits: findOccurrences('runId', { limit: 30 }),
};

// 3) rounds 常量：谁生产（契约）、谁消费
investigation.rounds = {
  dslLimitKeys: dsl.limits ? Object.keys(dsl.limits) : [],
  dslRoundsValues: dsl.limits ? JSON.stringify(dsl.limits).match(/[^{}]*[Rr]ound[^{}]*/g) : null,
  codeEditRoundKeys: codeEdit.limits ? Object.keys(codeEdit.limits).filter((key) => /round/i.test(key)) : [],
  codeEditRoundValues: codeEdit.limits
    ? Object.fromEntries(Object.entries(codeEdit.limits).filter(([key]) => /round/i.test(key)))
    : {},
  roundsDefaultHits: findOccurrences('roundsDefault', { limit: 12 }),
  roundsLimitHits: findOccurrences('roundsLimit', { limit: 12 }),
  maxRepairHits: findOccurrences('maxRepair', { limit: 12 }),
};

/* ---------- 165 关键词命中的真实构成：三类归属的初判计数 ---------- */
const DSL_ONLY_HINTS = ['frontend-pack-draft', 'FrontendPack', 'frontendPack', 'draftSchemaVersion', 'pageFacts', 'repair', 'mat' + 'erialize'];
const NEW_CHAIN_HINTS = ['code-edit.v1', 'codeTurn', 'code-turn', 'codeLoop', 'code-loop', 'codeEd' + 'it'];
const classification = { dslOnly: [], newChain: [], both: [], unclear: [] };
for (const file of ALL_FILES) {
  const text = readText(file.relative);
  const dslHit = DSL_ONLY_HINTS.some((hint) => text.includes(hint));
  const newHit = NEW_CHAIN_HINTS.some((hint) => text.includes(hint));
  if (dslHit && newHit) classification.both.push(file.relative);
  else if (dslHit) classification.dslOnly.push(file.relative);
  else if (newHit) classification.newChain.push(file.relative);
}

const report = {
  generatedAt: new Date().toISOString(),
  scannedFiles: ALL_FILES.length,
  structure,
  investigation,
  classificationCounts: {
    dslOnly: classification.dslOnly.length,
    newChain: classification.newChain.length,
    both: classification.both.length,
  },
  classification,
};

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'attribution.json'), JSON.stringify(report, null, 2), 'utf8');

console.log('扫描真实源码文件数:', ALL_FILES.length, '（已排除 .tmp/.resultverify/.codeartsdoer/.tools/node_modules）');
console.log('DSL 契约顶层键:', structure.dslTopKeys.join(','));
console.log('DSL enums 分组:', structure.dslEnumsKeys.join(','));
console.log('DSL limits:', JSON.stringify(structure.dslLimits));
console.log('DSL policies:', JSON.stringify(structure.dslPolicies));
console.log('code-edit enums:', JSON.stringify(structure.codeEditEnums));
console.log('code-edit limits:', JSON.stringify(structure.codeEditLimits));
console.log('repair 候选:', JSON.stringify(investigation.repairCandidates));
console.log('runId: DSL 有 pattern=' + Boolean(investigation.runId.dslPattern) + ' / code-edit 有 runId pattern=' + investigation.runId.codeEditHasRunIdPattern + ' / code-edit 文本含 runId=' + investigation.runId.codeEditHasRunIdAnywhere);
console.log('rounds: DSL=' + JSON.stringify(investigation.rounds.dslRoundsValues) + ' code-edit=' + JSON.stringify(investigation.rounds.codeEditRoundValues));
console.log('分类计数:', JSON.stringify(report.classificationCounts));
