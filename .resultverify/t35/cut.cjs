'use strict';
/**
 * t35：算出「新链路真正依赖哪些文件」——删除清单的事实来源。
 * 1) 以新链路入口为根做 require/import 可达图；
 * 2) 把 captain 给的 DSL 专有清单逐个判定：可达（=不能直接删，需先切边）还是不可达（=可删）；
 * 3) 对每个「可达但被判为 DSL」的文件，列出是谁在引用它（切边清单）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function lines(file) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  if (text === '') return 0;
  const parts = text.split(/\r?\n/);
  return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

/** 解析 require('x') / from 'x' 的相对引用，返回仓库相对路径（存在才算）。 */
function resolve(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(path.join(ROOT, fromFile)), spec);
  const candidates = [
    base,
    base + '.cjs',
    base + '.js',
    base + '.mjs',
    base + '.ts',
    path.join(base, 'index.cjs'),
    path.join(base, 'index.ts'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return rel(candidate);
  }
  return null;
}

const graph = new Map();
const importers = new Map();
const FILES = [
  ...fs.readdirSync(path.join(ROOT, 'desktop', 'frontend-reconstruct')).filter((n) => /\.(cjs|js|mjs)$/.test(n)).map((n) => 'desktop/frontend-reconstruct/' + n),
  ...fs.readdirSync(path.join(ROOT, 'desktop')).filter((n) => /\.cjs$/.test(n)).map((n) => 'desktop/' + n),
  ...fs.readdirSync(path.join(ROOT, 'server', 'src', 'agent', 'frontend-reconstruct')).filter((n) => /\.ts$/.test(n)).map((n) => 'server/src/agent/frontend-reconstruct/' + n),
  ...fs.readdirSync(path.join(ROOT, 'scripts')).filter((n) => /\.cjs$/.test(n)).map((n) => 'scripts/' + n),
];

for (const file of FILES) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const specs = [
    ...[...text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
    ...[...text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]),
    ...[...text.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map((m) => m[1]),
  ];
  const targets = new Set();
  for (const spec of specs) {
    const target = resolve(file, spec);
    if (target) targets.add(target);
  }
  graph.set(file, [...targets]);
  for (const target of targets) {
    if (!importers.has(target)) importers.set(target, []);
    importers.get(target).push(file);
  }
}

// 新链路入口：桌面 IPC（组装方）+ 循环/沙箱/基座候选 + 服务端 code-turn 链路
const ROOTS = [
  'desktop/frontend-reconstruct-ipc.cjs',
  'desktop/frontend-reconstruct/code-loop.cjs',
  'desktop/frontend-reconstruct/code-edit.cjs',
  'desktop/frontend-reconstruct/code-edit-policy.cjs',
  'desktop/frontend-reconstruct/base-candidate.cjs',
  'server/src/agent/frontend-reconstruct/code-turn.service.ts',
  'server/src/agent/frontend-reconstruct/code-turn.controller.ts',
  'server/src/agent/frontend-reconstruct/code-turn.tools.ts',
  'server/src/agent/frontend-reconstruct/code-edit-schema.ts',
].filter((file) => fs.existsSync(path.join(ROOT, file)));

const reachable = new Set();
const queue = [...ROOTS];
const viaPath = new Map();
for (const root of ROOTS) viaPath.set(root, [root]);
while (queue.length > 0) {
  const current = queue.shift();
  if (reachable.has(current)) continue;
  reachable.add(current);
  for (const next of graph.get(current) || []) {
    if (reachable.has(next)) continue;
    if (!viaPath.has(next)) viaPath.set(next, [...(viaPath.get(current) || [current]), next]);
    queue.push(next);
  }
}

// captain 给的 DSL 专有清单（含行数，作为待核对基线）
const DSL_LIST = [
  'server/src/agent/frontend-reconstruct/schema.ts',
  'server/src/agent/frontend-reconstruct/tools.ts',
  'server/src/agent/frontend-reconstruct/service.ts',
  'server/src/agent/frontend-reconstruct/types.ts',
  'server/src/agent/frontend-reconstruct/state.ts',
  'server/src/agent/frontend-reconstruct/errors.ts',
  'server/src/agent/frontend-reconstruct/prompt.ts',
  'server/src/agent/frontend-reconstruct/contract.generated.ts',
  'server/src/agent/frontend-reconstruct/model-schema.ts',
  'server/src/agent/frontend-reconstruct/controller.ts',
  'server/src/agent/frontend-reconstruct/index.ts',
  'desktop/frontend-reconstruct/render.cjs',
  'desktop/frontend-reconstruct/materialize.cjs',
  'desktop/frontend-reconstruct/schema.cjs',
  'desktop/frontend-reconstruct/repair.cjs',
  'desktop/frontend-reconstruct/contract.generated.cjs',
];

const SHARED_LIST = [
  'server/src/agent/frontend-reconstruct/capabilities.ts',
  'server/src/agent/frontend-reconstruct/page-facts.ts',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.json',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.ts',
  'desktop/frontend-reconstruct/dry-run.cjs',
  'desktop/frontend-reconstruct/verify-runtime.cjs',
  'desktop/frontend-reconstruct/compare.cjs',
  'desktop/frontend-reconstruct/registry-overlay.cjs',
  'desktop/frontend-reconstruct/adoption.cjs',
  'desktop/frontend-reconstruct/workspace.cjs',
  'desktop/frontend-reconstruct/base-candidate.cjs',
];

console.log('=== 新链路可达文件（' + reachable.size + ' 个）===');
for (const file of [...reachable].sort()) console.log('  ' + file + '  (' + lines(file) + ' 行)');

console.log('\n=== captain 的 DSL 专有清单：可达性判定 ===');
for (const file of DSL_LIST) {
  const exists = fs.existsSync(path.join(ROOT, file));
  const isReachable = reachable.has(file);
  const usedBy = (importers.get(file) || []).filter((f) => reachable.has(f));
  console.log(
    (exists ? lines(file) + ' 行' : '不存在').padEnd(10) +
      (isReachable ? '[可达→不能直接删] ' : '[不可达→可删]     ') +
      file +
      (usedBy.length ? '   ← 新链路引用者: ' + usedBy.join(', ') : ''),
  );
}

console.log('\n=== 共用件：可达性与引用者 ===');
for (const file of SHARED_LIST) {
  const exists = fs.existsSync(path.join(ROOT, file));
  console.log(
    (exists ? lines(file) + ' 行' : '不存在').padEnd(10) +
      (reachable.has(file) ? '[可达] ' : '[不可达!] ') +
      file +
      '   ← ' +
      (importers.get(file) || []).slice(0, 6).join(', '),
  );
}

const out = {
  roots: ROOTS,
  reachable: [...reachable].sort().map((file) => ({ file, lines: lines(file) })),
  dsl: DSL_LIST.map((file) => ({
    file,
    lines: fs.existsSync(path.join(ROOT, file)) ? lines(file) : null,
    reachable: reachable.has(file),
    importers: (importers.get(file) || []).filter((f) => reachable.has(f)),
    allImporters: importers.get(file) || [],
  })),
  shared: SHARED_LIST.map((file) => ({
    file,
    lines: fs.existsSync(path.join(ROOT, file)) ? lines(file) : null,
    reachable: reachable.has(file),
    importers: importers.get(file) || [],
  })),
};
fs.mkdirSync(path.join(ROOT, '.resultverify', 't35'), { recursive: true });
fs.writeFileSync(path.join(ROOT, '.resultverify', 't35', 'cut.json'), JSON.stringify(out, null, 2), 'utf8');
