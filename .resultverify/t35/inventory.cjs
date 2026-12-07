'use strict';
/**
 * t35（H6）只读盘点：为删除清单收集事实。不写任何仓库文件。
 * 输出：.resultverify/t35/inventory.json + 控制台摘要
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, '.resultverify', 't35');

function sh(args, options) {
  try {
    return execFileSync(args[0], args.slice(1), { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  } catch (error) {
    return (error.stdout || '') + (error.stderr || '');
  }
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function lineCount(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (text === '') return 0;
  return text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');

// 1) 候选 DSL 相关文件：按目录 + 关键词粗筛，后续人工判定归属
const tracks = [
  'server/src/agent/frontend-reconstruct',
  'desktop/frontend-reconstruct',
  'scripts',
  'contracts',
  'test',
  'docs',
];

const DSL_KEYWORDS = [
  'frontend-pack',
  'frontendPack',
  'FrontendPack',
  'frontend-reconstruct',
  'frontendReconstruct',
  'code-edit',
  'codeEdit',
  'codeLoop',
  'code-loop',
];

const files = [];
for (const track of tracks) {
  for (const file of listFiles(path.join(ROOT, track))) {
    if (file.includes('node_modules')) continue;
    const relative = rel(file);
    if (!/\.(ts|cjs|mjs|js|json|md)$/.test(relative)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const hits = DSL_KEYWORDS.filter((keyword) => text.includes(keyword));
    if (hits.length === 0) continue;
    files.push({ path: relative, lines: lineCount(file), keywords: hits });
  }
}

// 2) 共用件：桌面侧被 code-loop / code-edit / 新链路引用的证据（谁 require 它）
const SHARED_CANDIDATES = [
  'desktop/frontend-reconstruct/dry-run.cjs',
  'desktop/frontend-reconstruct/verify-runtime.cjs',
  'desktop/frontend-reconstruct/compare.cjs',
  'desktop/frontend-reconstruct/registry-overlay.cjs',
  'desktop/frontend-reconstruct/adoption.cjs',
  'desktop/frontend-reconstruct/workspace.cjs',
  'desktop/frontend-reconstruct/base-candidate.cjs',
  'desktop/frontend-reconstruct/materialize.cjs',
  'desktop/frontend-reconstruct/render.cjs',
  'desktop/frontend-reconstruct/schema.cjs',
  'desktop/frontend-reconstruct/index.cjs',
  'server/src/agent/frontend-reconstruct/capabilities.ts',
  'server/src/agent/frontend-reconstruct/page-facts.ts',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.json',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.ts',
  'server/src/agent/frontend-reconstruct/schema.ts',
  'server/src/agent/frontend-reconstruct/errors.ts',
  'server/src/agent/frontend-reconstruct/types.ts',
];

const shared = [];
for (const candidate of SHARED_CANDIDATES) {
  const absolute = path.join(ROOT, candidate);
  if (!fs.existsSync(absolute)) {
    shared.push({ path: candidate, missing: true });
    continue;
  }
  const base = path.basename(candidate, path.extname(candidate));
  const pattern = new RegExp("require\\([^)]*" + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "[^)]*\\)|from '[^']*" + base + "'");
  const referrers = [];
  for (const file of listFiles(path.join(ROOT, 'desktop')).concat(listFiles(path.join(ROOT, 'server', 'src')), listFiles(path.join(ROOT, 'scripts')), listFiles(path.join(ROOT, 'test')))) {
    if (file.includes('node_modules')) continue;
    const relative = rel(file);
    if (relative === candidate) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (!pattern.test(text)) continue;
    const line = text.split(/\r?\n/).findIndex((row) => pattern.test(row)) + 1;
    referrers.push({ file: relative, line });
  }
  shared.push({ path: candidate, lines: lineCount(absolute), referrers });
}

// 3) 契约残留：frontend-reconstruct.v1.json 的顶层键 + 被 code-edit 链路引用的常量名
const contractPath = path.join(ROOT, 'contracts', 'frontend-reconstruct.v1.json');
let contract = null;
if (fs.existsSync(contractPath)) {
  const parsed = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  contract = {
    path: 'contracts/frontend-reconstruct.v1.json',
    lines: lineCount(contractPath),
    topKeys: Object.keys(parsed),
  };
}

// 4) git 删除/新增基线（本任务不删文件，先记基线）
const gitStatus = sh(['git', 'status', '--porcelain']).split(/\r?\n/).filter(Boolean);

fs.mkdirSync(OUT_DIR, { recursive: true });
const inventory = {
  generatedAt: new Date().toISOString(),
  files,
  shared,
  contract,
  gitStatusCount: gitStatus.length,
  gitDeleted: gitStatus.filter((row) => row.startsWith(' D') || row.startsWith('D ')),
};
fs.writeFileSync(path.join(OUT_DIR, 'inventory.json'), JSON.stringify(inventory, null, 2), 'utf8');

console.log('候选相关文件:', files.length);
console.log('共用件', shared.length, '条目');
for (const item of shared) {
  if (item.missing) {
    console.log('  MISSING', item.path);
    continue;
  }
  const byNew = item.referrers.filter((r) => /code-loop|code-edit|base-candidate|adoption|dry-run|verify-runtime/.test(r.file));
  console.log('  ' + item.path + ' (' + item.lines + ' 行) 引用 ' + item.referrers.length + ' 处，其中新链路 ' + byNew.length + ' 处');
}
console.log('契约顶层键:', contract ? contract.topKeys.join(',') : 'missing');
console.log('git 删除项:', inventory.gitDeleted.length);
