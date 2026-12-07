'use strict';
/**
 * DSL 退役前置（H6）：用测试钉住 `docs/frontend-dsl-retirement.md` 的清单。
 *
 * 为什么需要这个文件：删除清单是「将来某天要照抄执行」的施工图，最容易烂的方式是
 * 「代码行数变了、引用关系变了、清单没变」，等人照着删的时候才发现与现实不符。
 * 所以这里把四件事变成断言：
 *   R1 清单里的路径与行数与磁盘逐项一致；
 *   R2 判为「零手术可删」的文件对新人链路**确实**不可达（现算 require 图，不引用清单结论）；
 *   R3 判为「必留」的文件**确实**有保留侧引用者（防止把基础设施误判成 DSL）；
 *   R4 契约每个段都落在保留/删除两集合之一，且删除段在保留侧零引用（同名键碰撞按 import 归属修正）；
 *   R5 三个运行时 repair 码删枚举后仍被正常处理（不丢弃、合规 errorCode、生产者不依赖 DSL 契约）；
 *   R6 文档含「回滚 / 恢复药方 / 目录名沿用」三个锚点。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'frontend-dsl-retirement.md');

const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const exists = (relative) => fs.existsSync(path.join(ROOT, relative));
function lineCount(relative) {
  const text = read(relative);
  if (text === '') return 0;
  const parts = text.split(/\r?\n/);
  return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

/** 清单：零手术可删（服务端草稿 DSL 生成器）——行数为 2026-12-07 实测值。 */
const DELETE_PHASE1 = [
  ['server/src/agent/frontend-reconstruct/controller.ts', 67],
  ['server/src/agent/frontend-reconstruct/service.ts', 544],
  ['server/src/agent/frontend-reconstruct/tools.ts', 669],
  ['server/src/agent/frontend-reconstruct/state.ts', 249],
  ['server/src/agent/frontend-reconstruct/prompt.ts', 148],
  ['server/src/agent/frontend-reconstruct/model-schema.ts', 102],
  ['server/src/agent/frontend-reconstruct/index.ts', 14],
];

/** 清单：随 Phase 1 一起删掉的测试。 */
const DELETE_PHASE1_TESTS = [
  ['server/test/frontend-reconstruct.service.test.ts', 1327],
  ['server/test/frontend-reconstruct.visual-style.test.ts', 244],
];

/** 清单：必留（新人链路真实使用），每项都必须能找到「谁在用它」。 */
const KEEP_FILES = [
  'server/src/agent/frontend-reconstruct/capabilities.ts',
  'server/src/agent/frontend-reconstruct/page-facts.ts',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.json',
  'server/src/agent/frontend-reconstruct/capabilities.snapshot.ts',
  'server/src/agent/frontend-reconstruct/types.ts',
  'server/src/agent/frontend-reconstruct/errors.ts',
  'server/src/agent/frontend-reconstruct/contract.generated.ts',
  'desktop/frontend-reconstruct/dry-run.cjs',
  'desktop/frontend-reconstruct/verify-runtime.cjs',
  'desktop/frontend-reconstruct/compare.cjs',
  'desktop/frontend-reconstruct/registry-overlay.cjs',
  'desktop/frontend-reconstruct/adoption.cjs',
  'desktop/frontend-reconstruct/workspace.cjs',
  'desktop/frontend-reconstruct/base-candidate.cjs',
  'desktop/frontend-reconstruct/render.cjs',
  'desktop/frontend-reconstruct/schema.cjs',
  'desktop/frontend-reconstruct/materialize.cjs',
  'desktop/frontend-reconstruct/contract.generated.cjs',
];

/** 新人链路入口（与文档 §1.2 一致）。 */
const ENTRY = [
  'desktop/frontend-reconstruct-ipc.cjs',
  'desktop/frontend-reconstruct/code-loop.cjs',
  'desktop/frontend-reconstruct/code-edit.cjs',
  'desktop/frontend-reconstruct/code-edit-policy.cjs',
  'desktop/frontend-reconstruct/base-candidate.cjs',
  'server/src/agent/frontend-reconstruct/code-turn.controller.ts',
  'server/src/agent/frontend-reconstruct/code-turn.service.ts',
  'server/src/agent/frontend-reconstruct/code-turn.tools.ts',
  'server/src/agent/frontend-reconstruct/code-edit-schema.ts',
];

/* ------------------------------------------------------------------ *
 * 极简 require/import 图（只解析相对引用，够用且不引第三方）
 * ------------------------------------------------------------------ */
function resolveSpec(fromFile, spec) {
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
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.relative(ROOT, candidate).split(path.sep).join('/');
    }
  }
  return null;
}

function buildGraph(dirList) {
  const graph = new Map();
  for (const dir of dirList) {
    const absolute = path.join(ROOT, dir);
    if (!fs.existsSync(absolute)) continue;
    for (const name of fs.readdirSync(absolute)) {
      if (!/\.(cjs|js|mjs|ts)$/.test(name)) continue;
      const relative = (dir + '/' + name).replace(/\/+/g, '/');
      const text = read(relative);
      const specs = [
        ...[...text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]),
        ...[...text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map((match) => match[1]),
        ...[...text.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map((match) => match[1]),
      ];
      graph.set(relative, [...new Set(specs.map((spec) => resolveSpec(relative, spec)).filter(Boolean))]);
    }
  }
  return graph;
}

const GRAPH = buildGraph([
  'desktop',
  'desktop/frontend-reconstruct',
  'desktop/agent-workspace',
  'server/src/agent/frontend-reconstruct',
  'server/src/agent/runtime',
  'scripts',
  'scripts/composer',
]);

function reachableFromEntries() {
  const seen = new Set();
  const queue = ENTRY.filter((entry) => exists(entry));
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of GRAPH.get(current) || []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return seen;
}

function importersOf(target) {
  const out = [];
  for (const [from, targets] of GRAPH.entries()) {
    if (targets.includes(target)) out.push(from);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * R1：清单与磁盘逐项一致 + 文档里真的写了这些路径
 * ------------------------------------------------------------------ */
test('R1 删除清单与实测文件逐项一致（路径存在、行数相等、文档已登记）', () => {
  const doc = read('docs/frontend-dsl-retirement.md');
  for (const [relative, expected] of [...DELETE_PHASE1, ...DELETE_PHASE1_TESTS]) {
    assert.ok(exists(relative), '清单里的文件必须真实存在：' + relative);
    assert.equal(lineCount(relative), expected, relative + ' 行数与清单不一致（改了代码请同步 docs/frontend-dsl-retirement.md）');
    assert.ok(doc.includes(relative), '文档必须登记该路径：' + relative);
  }
  // 保留清单里的文件必须存在，且文档提到其 basename（文档里用了省略写法）
  for (const relative of KEEP_FILES) {
    assert.ok(exists(relative), '保留清单里的文件必须真实存在：' + relative);
    assert.ok(doc.includes(path.basename(relative)), '文档必须提到保留文件：' + relative);
  }
});

/* ------------------------------------------------------------------ *
 * R2：判为可删的 7 个文件，对新人链路确实不可达
 * ------------------------------------------------------------------ */
test('R2 Phase 1 的 7 个文件对新人链路不可达（现算 require 图）', () => {
  const reachable = reachableFromEntries();
  assert.ok(reachable.size > 20, '可达图规模异常，可能是解析失效：' + reachable.size);
  for (const entry of ENTRY) assert.ok(reachable.has(entry), '入口应在可达集里：' + entry);
  for (const [relative] of DELETE_PHASE1) {
    assert.ok(
      !reachable.has(relative),
      relative + ' 竟然可达新人链路 —— 不能按「零手术可删」处理，请改文档分类',
    );
  }
});

/* ------------------------------------------------------------------ *
 * R3：判为必留的文件，必须真的有保留侧引用者
 * ------------------------------------------------------------------ */
test('R3 保留清单每一项都有保留侧引用者（防止误判基础设施为 DSL）', () => {
  const deletable = new Set([...DELETE_PHASE1, ...DELETE_PHASE1_TESTS].map(([relative]) => relative));
  for (const relative of KEEP_FILES) {
    const referrers = importersOf(relative).filter((from) => !deletable.has(from));
    // 快照 json 不是通过 require 引用（由生成器写、由 materialize/服务端读取），单独放行
    if (relative.endsWith('capabilities.snapshot.json')) {
      assert.ok(read('desktop/frontend-reconstruct/materialize.cjs').includes('capabilities.snapshot.json')
        || read('server/src/agent/frontend-reconstruct/capabilities.snapshot.ts').includes('assets'), '快照 json 必须仍被读取');
      continue;
    }
    assert.ok(referrers.length > 0, relative + ' 找不到任何保留侧引用者，分类可疑');
  }
  // 关键反面证据：materialize.cjs 持有 facts 加载器，删它新人链路就断了
  const materialize = read('desktop/frontend-reconstruct/materialize.cjs');
  assert.match(materialize, /function loadPackagedFacts\(/, 'materialize.cjs 必须仍定义 loadPackagedFacts（新人链路的能力快照加载器）');
  assert.ok(
    read('desktop/frontend-reconstruct/index.cjs').includes('loadPackagedFacts'),
    'index.cjs 必须仍导出 loadPackagedFacts',
  );
});

/* ------------------------------------------------------------------ *
 * R4：契约段四档归位闭合（T1 现在可删 / T2 随桌面草稿分支 / T3 需先切边 / T4 必留）
 * ------------------------------------------------------------------ */
const T1 = [
  'enums.clientSurfaces', 'enums.clientPhases', 'enums.regionTypes', 'enums.layoutKinds', 'enums.toolNames',
  'enums.stopReasons', 'enums.responseStatuses', 'enums.states', 'keys.draftPageJson',
  'limits.maxBodyBytes', 'limits.maxUtteranceChars', 'limits.maxPresentationPatchBytes', 'limits.maxPages',
  'limits.maxRegionsPerPage', 'limits.maxRegionDepth', 'limits.maxRegionChildren', 'limits.maxBindings',
  'limits.maxUnknownRegions', 'limits.maxLowConfidence', 'limits.maxInferredInteractions', 'limits.maxUnsupported',
  'limits.maxQuestions', 'limits.maxQuestionChars', 'limits.maxReasonChars', 'limits.maxLabelChars',
  'limits.maxRepairRounds', 'limits.maxRepairIssues', 'limits.maxModelCalls', 'limits.maxToolCalls',
  'limits.maxWallClockMs', 'limits.maxTraceToolCalls',
];
const T2 = [
  'enums.sizeSteps', 'enums.layoutWrapModes', 'enums.shadowStyles', 'enums.borderWidths', 'enums.alignSelfValues',
  'enums.overflowValues', 'enums.textAlignValues', 'enums.lineHeightSteps', 'enums.letterSpacingSteps',
  'enums.layoutDisplayModes', 'enums.buttonVariants', 'enums.gradientDirections', 'enums.draftNodeTypes',
  'keys.draft', 'keys.draftPage', 'keys.component', 'keys.slot', 'keys.container', 'keys.text', 'keys.button',
  'keys.dataProp', 'keys.literalProp', 'keys.layoutStyle', 'keys.textStyle', 'keys.packPageJson', 'keys.packPageJsonEmitted',
  'limits.maxDraftPages', 'limits.maxDraftNodesPerPage', 'limits.maxDraftDepth', 'limits.maxContainerChildren',
  'limits.maxComponentProps', 'limits.maxComponentEvents', 'limits.maxDraftStringChars', 'limits.maxDisplayNameChars',
  'limits.maxButtonLabelChars', 'limits.maxNavTitleChars', 'limits.maxVisualRefs', 'limits.maxButtonDescriptionChars',
  'limits.minFontSizeRpx', 'limits.maxFontSizeRpx', 'limits.maxGapRpx', 'limits.maxPaddingRpx', 'limits.maxRadiusRpx',
  'limits.maxGridColumns',
];
const T3 = ['enums.repairIssueCodes', 'enums.draftErrorCodes'];
const T4 = [
  'enums.targetPages', 'enums.themeTokenKeys', 'enums.sizeKeys',
  'limits.maxMustKeep', 'limits.maxDegradations', 'limits.maxRequiredCapabilities', 'limits.maxCoverageRisks',
  'limits.maxFactsEntries', 'limits.maxSummaryChars',
];

test('R4 契约段四档归位：T1 零保留侧引用、T2 只被桌面草稿分支用、T4 必留，且全覆盖不重叠', () => {
  const contract = JSON.parse(read('contracts/frontend-reconstruct.v1.json'));
  const actual = [
    ...Object.keys(contract.enums).map((key) => 'enums.' + key),
    ...Object.keys(contract.keys).map((key) => 'keys.' + key),
    ...Object.keys(contract.limits).map((key) => 'limits.' + key),
  ].sort();

  const declared = [...T1, ...T2, ...T3, ...T4];
  assert.equal(new Set(declared).size, declared.length, '四档之间不能重叠');
  assert.deepEqual([...declared].sort(), actual, '四档并集必须恰好等于契约现有段（新增/删除段都要同步本测试与文档）');
  for (const name of declared) {
    const [group, key] = name.split('.');
    assert.ok(key in contract[group], '清单里的段已不存在，请更新：' + name);
  }

  // T1 实测：保留侧（含桌面 schema/render）零引用，所以「现在就能删」
  const allKept = ['static-preview', 'verify-runtime', 'registry-overlay', 'adoption', 'workspace', 'base-candidate',
    'materialize', 'index', 'dry-run', 'compare', 'code-loop', 'code-edit', 'code-edit-policy', 'render', 'schema']
    .map((name) => read('desktop/frontend-reconstruct/' + name + '.cjs'))
    .concat(['capabilities.ts', 'page-facts.ts', 'code-turn-prompt.ts', 'code-turn.service.ts', 'code-turn.tools.ts',
      'code-edit-schema.ts'].map((name) => read('server/src/agent/frontend-reconstruct/' + name)))
    .concat([read('scripts/frontend-capabilities.cjs')])
    .join('\n');
  const enumSymbol = (key) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  for (const name of T1) {
    const [group, key] = name.split('.');
    const symbol = group === 'limits' ? null : enumSymbol(key);
    const pattern = symbol ? new RegExp('\\b' + symbol + '\\b') : new RegExp('(LIMITS|FRONTEND_LIMITS)\\.' + key + '\\b');
    assert.ok(!pattern.test(allKept), name + ' 仍被保留侧引用 —— 不能算「T1 现在可删」');
  }

  // T2 实测：至少有桌面 schema.cjs 或 render.cjs 在用（证明「必须先处理草稿分支」不是偷懒）
  const draftOnly = read('desktop/frontend-reconstruct/schema.cjs') + '\n' + read('desktop/frontend-reconstruct/render.cjs');
  let draftOwned = 0;
  for (const name of T2) {
    const [group, key] = name.split('.');
    const symbol = group === 'limits' ? null : enumSymbol(key);
    const pattern = symbol ? new RegExp('\\b' + symbol + '\\b') : new RegExp('(LIMITS|FRONTEND_LIMITS)\\.' + key + '\\b');
    if (pattern.test(draftOnly)) draftOwned += 1;
  }
  assert.ok(draftOwned >= 30, 'T2 多数段应能定位到桌面草稿分支（实测持有者），实际命中 ' + draftOwned);

  // T4 里的事实层四条必须在 capabilities.ts / page-facts.ts / H4 生成器里真实出现
  for (const [name, needle] of [
    ['limits.maxMustKeep', 'FRONTEND_LIMITS.maxMustKeep'],
    ['limits.maxDegradations', 'FRONTEND_LIMITS.maxDegradations'],
    ['limits.maxFactsEntries', 'FRONTEND_LIMITS.maxFactsEntries'],
  ]) {
    assert.ok(allKept.includes(needle), name + ' 必须仍被保留侧真实使用（H4 事实层）');
  }
  // DRAFT_* 与 CODE_TURN_* 零交集（删草稿码表前必须确认过）
  const codeEdit = JSON.parse(read('contracts/frontend-code-edit.v1.json'));
  const turnCodes = Object.values(codeEdit.enums.turnErrorCodes);
  for (const code of Object.values(contract.enums.draftErrorCodes)) {
    assert.ok(!turnCodes.includes(code), 'DRAFT_* 与 CODE_TURN_* 不应有交集：' + code);
  }
});


/* ------------------------------------------------------------------ *
 * R5：三个 repair 码删枚举后仍被正常处理
 * ------------------------------------------------------------------ */
test('R5 repair 码删枚举后仍被正常处理：不丢弃、合规 errorCode、生产者不依赖 DSL 契约', () => {
  const loop = require(path.join(ROOT, 'desktop', 'frontend-reconstruct', 'code-loop.cjs'));
  const codes = ['MINI_CHECK_FAILED', 'CONSISTENCY_FAILED', 'SLOT_ANCHOR_MISSING'];

  // ① 带 code 的 issue 原样透传，不丢不改名
  const fromDryRun = loop.issuesFromDryRun({ ok: false, issues: codes.map((code) => ({ code, path: 'src/pages/home/index.wxml' })) });
  assert.deepEqual(fromDryRun.map((issue) => issue.code), codes, 'dry-run 的 repair 码必须原样回灌（不是被静默丢掉）');

  const sanitized = loop.sanitizeIssues(codes.map((code) => ({ code, message: '示例' })));
  assert.equal(sanitized.ok, true);
  assert.equal(sanitized.dropped, 0, '不得因为码不在枚举里就丢弃 issue');

  // ② 全部满足契约 patterns.errorCode（所以枚举删掉也不会让回灌被 code-turn 400 拒）
  const contract = JSON.parse(read('contracts/frontend-code-edit.v1.json'));
  const pattern = new RegExp(contract.patterns.errorCode.source || contract.patterns.errorCode);
  for (const code of codes) assert.match(code, pattern, code + ' 必须满足契约 errorCode 形状');

  // ③ 生产者本身不依赖 DSL 契约：枚举消失不可能影响它们
  for (const relative of ['desktop/frontend-reconstruct/dry-run.cjs', 'desktop/frontend-reconstruct/compare.cjs']) {
    const source = read(relative);
    assert.ok(!source.includes('contract.generated'), relative + ' 不应 require DSL 契约生成物（码是字面量）');
    for (const code of codes) {
      const producer = (code === 'SLOT_ANCHOR_MISSING' ? relative === 'desktop/frontend-reconstruct/compare.cjs' : relative === 'desktop/frontend-reconstruct/dry-run.cjs');
      if (producer) assert.ok(source.includes(code), relative + ' 必须仍是 ' + code + ' 的生产者');
    }
  }

  // ④ 无 code 时的兜底仍是 CODE_LOOP_*
  const fallback = loop.issuesFromDryRun({ ok: false });
  assert.equal(fallback[0].code, 'CODE_LOOP_DRY_RUN_FAILED', '没有 code 时必须兜底为 CODE_LOOP_* 而不是空码');
});

/* ------------------------------------------------------------------ *
 * R6：文档锚点（防止施工图被删/改坏）
 * ------------------------------------------------------------------ */
test('R6 施工图存在且含回滚、恢复药方、目录名遗留三处锚点', () => {
  assert.ok(fs.existsSync(DOC), 'docs/frontend-dsl-retirement.md 必须存在');
  const doc = read('docs/frontend-dsl-retirement.md');
  for (const anchor of ['回滚办法', 'DSL 恢复药方', '目录名沿用功能名', '未删除任何文件', 'git revert']) {
    assert.ok(doc.includes(anchor), '文档缺少锚点：' + anchor);
  }
  // 硬规则必须留在文档里，且不许被弱化成「建议」：措辞是 captain 定稿的那一句
  assert.ok(doc.includes('硬规则'), '文档必须保留「硬规则」小节');
  assert.ok(
    doc.includes('任何段落的删除必须证明消费方同时消失，否则只能与消费方同期删除；不得以 `undefined` 静默通过为代价换取清单变短。'),
    '硬规则原句被改动或删除（它约束的是「以后照这张表动手的人」，不是可选项）',
  );
  // 「不删文件」这条本任务自身的纪律也必须写清
  assert.match(doc, /前置准备完成，未删除任何文件/);
});
