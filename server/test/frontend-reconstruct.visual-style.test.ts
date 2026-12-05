import { describe, expect, it } from 'vitest';
import { getFrontendKeyActions, loadFrontendFacts, projectFrontendCapabilities } from '../src/agent/frontend-reconstruct/capabilities';
import { loadFrontendPageFacts } from '../src/agent/frontend-reconstruct/page-facts';
import { FRONTEND_RECONSTRUCT_SYSTEM_PROMPT } from '../src/agent/frontend-reconstruct/prompt';
import { PROPOSE_FRONTEND_DRAFT_SCHEMA } from '../src/agent/frontend-reconstruct/tools';
import { validateJsonValue } from '../src/agent/runtime/json-schema';
import { assertFrontendPlannedConsistency, validateFrontendPackDraftForP1 } from '../src/agent/frontend-reconstruct/schema';

/**
 * 视觉表达字段必须保持“有界、可渲染、可校验”：
 * 新增 shadow/wrap/borderWidth 等档位只能出现在契约白名单里，
 * 任意 CSS 值必须继续整包拒绝。
 */

const FACTS = loadFrontendFacts();
const PAGE_FACTS = loadFrontendPageFacts();

function visualDraft(style: Record<string, unknown> = {}, textStyle: Record<string, unknown> = {}) {
  const dataPath = PAGE_FACTS.home.dataPaths[0];
  return {
    schemaVersion: 'frontend-pack-draft.v1',
    displayName: '视觉表达用例',
    pages: [{
      pageId: 'home',
      nodes: [{
        type: 'container',
        style: {
          direction: 'row',
          wrap: 'wrap',
          gap: 'md',
          padding: 'lg',
          radius: 'lg',
          shadow: 'card',
          borderWidth: 'hairline',
          alignSelf: 'center',
          overflow: 'hidden',
          backgroundColorToken: 'pageBackground',
          borderColorToken: 'textColor',
          ...style,
        },
        children: [
          { type: 'text', textToken: dataPath, style: { size: 'md', align: 'center', lineHeight: 'normal', letterSpacing: 'wide', ...textStyle } },
          ...getFrontendKeyActions(FACTS, 'home').map((action, index) => ({
            type: 'button',
            label: `操作${index + 1}`,
            action,
            style: { size: 'md', weight: 600, align: 'center' },
          })),
        ],
      }],
      styles: [],
      pageJson: {},
    }],
  };
}

describe('frontend-pack-draft.v1 视觉表达字段', () => {
  it('接受白名单内的视觉档位并保留为结构化字段', () => {
    const draft = validateFrontendPackDraftForP1(visualDraft(), FACTS, PAGE_FACTS);
    const container = draft.pages[0].nodes[0];
    expect(container).toMatchObject({
      type: 'container',
      style: {
        wrap: 'wrap',
        shadow: 'card',
        borderWidth: 'hairline',
        alignSelf: 'center',
        overflow: 'hidden',
      },
    });
    const text = (container as { children: Array<Record<string, unknown>> }).children[0];
    expect(text.style).toMatchObject({ align: 'center', lineHeight: 'normal', letterSpacing: 'wide' });
  });

  it('拒绝未知 style 键，模型不能夹带任意 CSS', () => {
    expect(() => validateFrontendPackDraftForP1(visualDraft({ boxShadow: '0 0 1px red' }), FACTS, PAGE_FACTS))
      .toThrow();
  });

  it('拒绝未知枚举值，视觉档位不是自由字符串', () => {
    expect(() => validateFrontendPackDraftForP1(visualDraft({ shadow: 'glow' }), FACTS, PAGE_FACTS))
      .toThrow();
    expect(() => validateFrontendPackDraftForP1(visualDraft({}, { lineHeight: '3' }), FACTS, PAGE_FACTS))
      .toThrow();
  });

  it('能力投影带 Base 页面蓝图，且蓝图引用不出事实集', () => {
    const projection = projectFrontendCapabilities(FACTS, PAGE_FACTS, ['home', 'menu']);
    const home = projection.pageBlueprints.home;
    const menu = projection.pageBlueprints.menu;
    expect(home.archetype).toContain('Base WXML/Catalog 同源');
    expect(home.defaultTheme['--store-primary-color']).toBe('#B34A0F');
    expect(projection.requiredActions).toEqual(expect.arrayContaining([
      { pageId: 'home', action: 'home.goMenu' },
      { pageId: 'menu', action: 'menu.onCheckout' },
    ]));
    expect(home.sections.some((section) => section.component === 'store-header')).toBe(true);
    expect(menu.sections.some((section) => section.component === 'cart-bar')).toBe(true);
    for (const [pageId, blueprint] of Object.entries(projection.pageBlueprints)) {
      for (const section of blueprint.sections) {
        expect(section.order).toBeGreaterThan(0);
        if (section.component !== undefined) expect(PAGE_FACTS[pageId as 'home' | 'menu'].components).toContain(section.component);
        if (section.slot !== undefined) expect(PAGE_FACTS[pageId as 'home' | 'menu'].slots).toContain(section.slot);
        if (section.action !== undefined) expect(getFrontendKeyActions(FACTS, pageId as 'home' | 'menu')).toContain(section.action);
      }
    }
  });

  it('系统提示包含视觉质量基线、新档位与核心/可选入口边界', () => {
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).toContain('视觉质量基线');
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).toContain('shadow=none|soft|card|float');
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).toContain('lineHeight=tight|normal|loose');
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).toContain('style.wrap="wrap"');
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).toContain('requiredActions');
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).toContain('display="grid"');
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).toContain('sourceRegionIds');
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).toContain('variant="card"');
    expect(FRONTEND_RECONSTRUCT_SYSTEM_PROMPT).not.toContain('全部 keyActions');
  });

  it('服务端与桌面同口径接受 grid/stack、静态文本、卡片与视觉引用', () => {
    const draft = visualDraft({
      display: 'stack',
      gradientFrom: '#102A43',
      gradientTo: '#17634A',
      gradientDirection: 180,
      gapRpx: 24,
      paddingRpx: 32,
    });
    const container = draft.pages[0].nodes[0] as Record<string, any>;
    container.sourceRegionIds = ['r-hero'];
    container.baseRefs = ['home.hero'];
    container.children.push({
      type: 'text',
      text: '扫码点餐',
      style: { fontSizeRpx: 48, color: '#FFFFFF' },
    }, {
      type: 'container',
      style: { display: 'grid', columns: 3 },
      children: [{
        type: 'button',
        label: '开始点餐',
        description: '浏览菜单并下单',
        action: 'home.goMenu',
        style: { variant: 'card', fullWidth: true },
      }],
    });
    const parsed = validateFrontendPackDraftForP1(draft, FACTS, PAGE_FACTS) as Record<string, any>;
    const restored = parsed.pages[0].nodes[0];
    expect(restored.style).toMatchObject({ display: 'stack', gapRpx: 24 });
    expect(restored.sourceRegionIds).toEqual(['r-hero']);
    expect(restored.baseRefs).toEqual(['home.hero']);
    expect(restored.children.at(-2)).toMatchObject({ type: 'text', text: '扫码点餐' });
    expect(restored.children.at(-1).children[0]).toMatchObject({
      type: 'button', description: '浏览菜单并下单', style: { variant: 'card', fullWidth: true },
    });

    const invalid = JSON.parse(JSON.stringify(draft));
    invalid.pages[0].nodes[0].style.gradientDirection = 45;
    expect(() => validateFrontendPackDraftForP1(invalid, FACTS, PAGE_FACTS)).toThrow();
    const duplicate = JSON.parse(JSON.stringify(draft));
    duplicate.pages[0].nodes[0].baseRefs = ['home.hero', 'home.hero'];
    expect(() => validateFrontendPackDraftForP1(duplicate, FACTS, PAGE_FACTS)).toThrow();
  });

  it('模型工具参数层接受静态文本、区域引用、卡片说明与新视觉样式', () => {
    const draft = visualDraft({ display: 'grid', columns: 3, gapRpx: 24, radiusRpx: 32 }) as Record<string, any>;
    draft.pages[0].nodes[0].sourceRegionIds = ['r-grid'];
    draft.pages[0].nodes[0].baseRefs = ['home.store-header'];
    draft.pages[0].nodes.push({
      type: 'text', text: '扫码点餐', sourceRegionIds: ['r-title'],
      style: { fontSizeRpx: 48, color: '#FFFFFF' },
    }, {
      type: 'button', label: '开始点餐', description: '浏览菜单并下单', action: 'home.goMenu',
      sourceRegionIds: ['r-cta'], style: { variant: 'card', fullWidth: true },
    });
    expect(validateJsonValue(PROPOSE_FRONTEND_DRAFT_SCHEMA, { draft })).toEqual([]);
    expect(validateFrontendPackDraftForP1(draft, FACTS, PAGE_FACTS).pages[0].nodes.at(-1))
      .toMatchObject({ description: '浏览菜单并下单', sourceRegionIds: ['r-cta'] });
  });

  it('模型工具参数层直接拒绝任意 CSS 键、非法枚举与错误数值类型', () => {
    const unknownKey = visualDraft({ boxShadow: '0 0 1px red' });
    expect(validateJsonValue(PROPOSE_FRONTEND_DRAFT_SCHEMA, { draft: unknownKey }).length).toBeGreaterThan(0);

    const invalidEnum = visualDraft({ justify: 'space-between' });
    expect(validateJsonValue(PROPOSE_FRONTEND_DRAFT_SCHEMA, { draft: invalidEnum }).length).toBeGreaterThan(0);

    const invalidNumber = visualDraft({ radiusRpx: '32px' });
    expect(validateJsonValue(PROPOSE_FRONTEND_DRAFT_SCHEMA, { draft: invalidNumber }).length).toBeGreaterThan(0);
  });

  it('视觉门禁真实拦截 grid/poster/区域映射缺失，并接受对应合法结构', () => {
    const draft = validateFrontendPackDraftForP1(visualDraft(), FACTS, PAGE_FACTS) as Record<string, any>;
    const region = { id: 'r-hero', type: 'hero', order: 1, children: [], confidence: 0.9 };
    const makeRequirement = (layout: string, regions = [region]) => ({
      summary: '视觉门禁用例', mustKeep: [],
      pages: [{ pageId: 'home', order: 1, layout, targetSize: { width: 375, height: 812 }, regions }],
      visual: { theme: {}, sizes: {}, density: 'comfortable' }, bindings: [], unknownRegions: [], lowConfidence: [],
      inferredInteractions: [], unsupported: [], degradations: [],
    }) as any;
    const coverage = { status: 'covered', requiredCapabilities: ['page:home'], missingCapabilities: [], coveredBy: { 'page:home': 'page:home' }, risks: [], degradations: [] } as any;

    expect(() => assertFrontendPlannedConsistency(makeRequirement('grid'), coverage, draft)).toThrow();
    const unmappedGrid = JSON.parse(JSON.stringify(draft));
    unmappedGrid.pages[0].nodes.push({ type: 'container', style: { display: 'grid', columns: 3 }, children: [{ type: 'text', text: '入口' }] });
    expect(() => assertFrontendPlannedConsistency(makeRequirement('grid'), coverage, unmappedGrid)).toThrow();
    const gridDraft = JSON.parse(JSON.stringify(unmappedGrid));
    gridDraft.pages[0].nodes.at(-1).sourceRegionIds = ['r-hero'];
    expect(() => assertFrontendPlannedConsistency(makeRequirement('grid'), coverage, gridDraft)).not.toThrow();

    expect(() => assertFrontendPlannedConsistency(makeRequirement('poster'), coverage, draft)).toThrow();
    const posterDraft = JSON.parse(JSON.stringify(draft));
    posterDraft.pages[0].nodes.push({ type: 'container', sourceRegionIds: ['r-hero'], style: { display: 'stack', minHeight: 640 }, children: [{ type: 'text', text: '主视觉' }] });
    expect(() => assertFrontendPlannedConsistency(makeRequirement('poster'), coverage, posterDraft)).not.toThrow();

    const mappingDraft = JSON.parse(JSON.stringify(draft));
    mappingDraft.pages[0].nodes[0].sourceRegionIds = ['r-other'];
    expect(() => assertFrontendPlannedConsistency(makeRequirement('single-column'), coverage, mappingDraft)).toThrow();
    const knownMapping = JSON.parse(JSON.stringify(draft));
    knownMapping.pages[0].nodes[0].sourceRegionIds = ['r-hero'];
    expect(() => assertFrontendPlannedConsistency(makeRequirement('single-column'), coverage, knownMapping)).not.toThrow();

    const formRegion = { id: 'r-mode', type: 'form', order: 2, children: [], confidence: 0.9 };
    const semanticRequirement = makeRequirement('single-column', [region, formRegion]);
    const nonHeroStack = JSON.parse(JSON.stringify(draft));
    nonHeroStack.pages[0].nodes[0].sourceRegionIds = ['r-hero'];
    nonHeroStack.pages[0].nodes.push({
      type: 'container', sourceRegionIds: ['r-mode'], style: { display: 'stack', minHeight: 160 },
      children: [{ type: 'text', text: '用餐方式' }],
    });
    expect(() => assertFrontendPlannedConsistency(semanticRequirement, coverage, nonHeroStack)).toThrow();
    const blankHero = JSON.parse(JSON.stringify(draft));
    blankHero.pages[0].nodes[0].sourceRegionIds = ['r-mode'];
    blankHero.pages[0].nodes.push({
      type: 'container', sourceRegionIds: ['r-hero'], style: { display: 'stack', minHeight: 360 },
      children: [{ type: 'slot', slotId: 'home-hero' }],
    });
    expect(() => assertFrontendPlannedConsistency(semanticRequirement, coverage, blankHero)).toThrow();
    const visibleHero = JSON.parse(JSON.stringify(blankHero));
    visibleHero.pages[0].nodes.at(-1).children.push({ type: 'text', text: '今天想吃点什么？' });
    expect(() => assertFrontendPlannedConsistency(semanticRequirement, coverage, visibleHero)).not.toThrow();
  });
});
