'use strict';

/**
 * F2 / BUG-1：页面骨架阶段的「默认模板 / 不使用参考图继续」入口。
 *
 * 这个入口只允许做两件事：
 * 1. 用仓库注册模板生成候选（复用 buildTemplateCandidates）；
 * 2. 生成后仍由用户点「就用这套」走 CONFIRM_TEMPLATE。
 *
 * 所以断言分成两层：
 * - 源码里确实有入口（模板库空态 + 参考图工作区），并且参考图入口仍保留；
 * - 行为上默认候选来自注册表、保存/重开保持一致、采用仍走既有门禁。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const GALLERY = path.join(REPO, 'src', 'components', 'flow', 'TemplateGallery.jsx');
const STAGE = path.join(REPO, 'src', 'components', 'screenRef', 'FrontendReconstructStage.jsx');
const APP = path.join(REPO, 'src', 'App.jsx');

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

test('F2-U-1 模板库空态有「使用默认模板」入口，参考图入口仍在', () => {
  const source = readText(GALLERY);
  assert.match(source, /id="template-use-default"/, '必须有稳定的 UIA 锚点');
  assert.match(source, /aria-label="使用默认模板生成候选"/);
  assert.match(source, /使用默认模板/);
  assert.match(source, /onUseDefaultTemplate/);
  assert.match(source, /id="template-empty-reconstruct"/, '参考图入口不能丢');
  assert.match(source, /按参考图重构/);
  assert.match(source, /list\.length === 0/, '只在没有候选时出现空态入口');
});

test('F2-U-2 参考图工作区保留「不使用参考图，用默认模板继续」', () => {
  const source = readText(STAGE);
  assert.match(source, /id="frontend-default-template"/);
  assert.match(source, /不使用参考图，用默认模板继续/);
  assert.match(source, /onUseDefaultTemplate/);
  assert.match(source, /id="frontend-reconstruct-back"|返回模板库匹配/, '原返回入口保留');
});

test('F2-U-3 App 把默认入口接到同一套候选服务，且不直接采用/不伪造模板', () => {
  const source = readText(APP);
  assert.match(source, /const handleUseDefaultTemplate = async/);
  assert.match(source, /buildTemplateCandidates\(\{/);
  assert.match(source, /type: 'BUILD_READY'/);
  assert.match(source, /onUseDefaultTemplate=\{handleUseDefaultTemplate\}/);
  assert.match(source, /defaultDisabled=\{templateDefault\.busy \|\| state\.build\.status === 'building'\}/);

  const handler = source.slice(
    source.indexOf('const handleUseDefaultTemplate = async'),
    source.indexOf('const handleTemplateReviseSubmit'),
  );
  assert.equal(handler.includes("type: 'CONFIRM_TEMPLATE'"), false, '默认入口不能替用户直接采用');
  assert.equal(/templateId\s*:/.test(handler), false, '不得伪造模板 id');
  assert.equal(handler.includes('setSelectedId'), false);
});

test('F2-B-1 默认候选来自注册表：3 个候选、顺序确定、可解释', async () => {
  const config = await import('../src/services/agentTurn/agentServiceConfig.js');
  const { buildTemplateCandidates } = await import('../src/services/agentService.js');
  const { templates } = await import('../src/domain/catalog.mjs');
  config.resetAgentRuntimeConfig();
  const candidates = await buildTemplateCandidates({ selectedFeatures: [], customPrompt: '' });
  const registryIds = new Set(templates.map((item) => item.id));
  assert.equal(candidates.length, 3);
  for (const candidate of candidates) {
    assert.equal(registryIds.has(candidate.id), true, '候选必须来自仓库注册模板');
    assert.equal(typeof candidate.score, 'number');
    assert.equal(typeof candidate.name, 'string');
  }
});

test('F2-B-2 保存 / 重开项目后，候选与所选骨架保持一致', async () => {
  const { createInitialState, reducer } = await import('../src/state/sessionMachine.mjs');
  const { toDocument, fromDocument } = await import('../src/domain/projectSnapshot.mjs');
  const { buildTemplateCandidates } = await import('../src/services/agentService.js');
  const candidates = await buildTemplateCandidates({ selectedFeatures: [], customPrompt: '' });

  let state = createInitialState();
  state = reducer(state, { type: 'BUILD_READY', candidates });
  assert.equal(state.phase, 'template-pick');
  const firstId = state.build.candidates[1].id;
  state = reducer(state, { type: 'SELECT_TEMPLATE', id: firstId });
  assert.equal(state.build.selectedId, firstId);

  const doc = toDocument(state, { projectId: 'project-f2', createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z' });
  const restored = fromDocument(doc, { projectId: 'project-f2' });
  assert.equal(restored.phase, 'template-pick');
  assert.deepEqual(restored.build.candidates.map((item) => item.id), state.build.candidates.map((item) => item.id));
  assert.equal(restored.build.selectedId, firstId);
});

test('F2-B-3 默认候选仍走既有采用门禁：CONFIRM_TEMPLATE 后才进入视觉阶段', async () => {
  const { createInitialState, reducer } = await import('../src/state/sessionMachine.mjs');
  const { buildTemplateCandidates } = await import('../src/services/agentService.js');
  const candidates = await buildTemplateCandidates({ selectedFeatures: [], customPrompt: '' });
  let state = createInitialState();
  state = reducer(state, { type: 'BUILD_READY', candidates });
  assert.equal(state.build.selectedId, candidates[0].id, 'BUILD_READY 只预选，不等于采用');
  assert.equal(state.phase, 'template-pick');
  state = reducer(state, { type: 'CONFIRM_TEMPLATE' });
  assert.equal(state.phase, 'prompt-studio');
  assert.equal(state.build.selectedId, candidates[0].id);
});
