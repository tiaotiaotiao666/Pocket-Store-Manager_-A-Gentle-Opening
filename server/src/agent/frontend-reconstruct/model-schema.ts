import type { JsonSchema } from '../runtime';
import {
  FRONTEND_DRAFT_NODE_TYPES, FRONTEND_LAYOUT_KINDS, FRONTEND_LIMITS as L, FRONTEND_REGION_TYPES,
  FRONTEND_TARGET_PAGES, FRONTEND_THEME_TOKEN_KEYS, FRONTEND_SIZE_KEYS, FRONTEND_SIZE_STEPS,
  FRONTEND_PACK_DRAFT_SCHEMA_VERSION, REGION_ID_PATTERN, HEX_COLOR_PATTERN,

} from './contract.generated';

// Shapes sent on the wire. Cross-field, page ownership, total-node and capability
// checks stay in schema.ts, including for nested children of discriminated nodes.
const obj = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema =>
  ({ type: 'object', properties, required, additionalProperties: false });
const arr = (items: JsonSchema, maxItems: number, minItems = 0): JsonSchema => ({ type: 'array', items, minItems, maxItems });
const text = (maxLength: number): JsonSchema => ({ type: 'string', minLength: 1, maxLength });
const choice = (values: readonly string[]): JsonSchema => ({ type: 'string', enum: values });
const integer = (minimum: number, maximum: number): JsonSchema => ({ type: 'integer', minimum, maximum });
const fraction = (): JsonSchema => ({ type: 'number', minimum: 0, maximum: 1 });
const id = (): JsonSchema => ({ type: 'string', pattern: REGION_ID_PATTERN.source });
const region = (depth: number): JsonSchema => obj({
  id: id(), type: choice(FRONTEND_REGION_TYPES), order: integer(0, 999), confidence: fraction(),
  rect: obj({ x: fraction(), y: fraction(), w: fraction(), h: fraction() }),
  children: depth === L.maxRegionDepth ? { type: 'array', maxItems: 0 } : arr(region(depth + 1), L.maxRegionChildren),
}, ['id', 'type', 'order', 'confidence', 'children']);
const note = () => ({ label: text(L.maxLabelChars), reason: text(L.maxReasonChars) });

export const requirementParameters = obj({
  summary: text(L.maxSummaryChars), mustKeep: arr(obj({ kind: choice(['page','action','data']), ref: text(80) }), L.maxMustKeep, 1),
  pages: arr(obj({ pageId: choice(FRONTEND_TARGET_PAGES), order: integer(0, 99), layout: choice(FRONTEND_LAYOUT_KINDS),
    targetSize: obj({ width: integer(320,1024), height: integer(320,4096) }), regions: arr(region(0), L.maxRegionsPerPage),
  }), L.maxPages),
  visual: obj({
    theme: obj(Object.fromEntries(FRONTEND_THEME_TOKEN_KEYS.map(k => [k, { type:'string', pattern: HEX_COLOR_PATTERN.source }])), []),
    sizes: obj(Object.fromEntries(FRONTEND_SIZE_KEYS.map(k => [k, choice(FRONTEND_SIZE_STEPS)])), []),
    density: choice(['compact','comfortable']),
  }, ['theme','sizes']),
  bindings: arr(obj({ regionId: id(), status: choice(['unknown','bound']), dataPath: text(120), eventName: text(64) }, ['regionId','status']), L.maxBindings),
  unknownRegions: arr(obj({ regionId: id(), ...note() }, ['label','reason']), L.maxUnknownRegions),
  lowConfidence: arr(obj({ regionId: id(), confidence: fraction(), reason: text(L.maxReasonChars) }), L.maxLowConfidence),
  inferredInteractions: arr(obj({ regionId: id(), ...note() }), L.maxInferredInteractions),
  unsupported: arr(obj({ capability: text(80), ...note() }, ['label','reason']), L.maxUnsupported),
  degradations: arr(obj({ regionId: id(), ...note(), severity: choice(['info','warn']) }, ['label','reason','severity']), L.maxDegradations),
});


const draftNode = (depth: number): JsonSchema => obj({
  type: choice(FRONTEND_DRAFT_NODE_TYPES), componentId: text(64), slotId: text(64),
  props: { type: 'object', additionalProperties: obj({ kind: choice(['literal','data']), value: {type:['string','boolean','number','null']}, dataPath: text(120) }, ['kind']) },
  events: { type: 'object', additionalProperties: text(64) }, style: { type: 'object' },
  children: depth >= 1 ? arr({ type: 'object', description: 'Same five node variants; validated recursively.' }, L.maxContainerChildren) : arr(draftNode(depth + 1), L.maxContainerChildren),
  textToken: text(120), text: text(L.maxDraftStringChars), label: text(L.maxButtonLabelChars),
  description: text(L.maxButtonDescriptionChars), action: text(64),
  sourceRegionIds: arr(id(), L.maxVisualRefs, 1), baseRefs: arr(text(120), L.maxVisualRefs, 1),
}, ['type']);
export const draftParameters = obj({
  schemaVersion: {type:'string', const: FRONTEND_PACK_DRAFT_SCHEMA_VERSION}, displayName: { type: 'string', description: `1–${L.maxDisplayNameChars} 字符，由草稿门禁定位可修复的错误。` },
  pages: arr(obj({ pageId: choice(FRONTEND_TARGET_PAGES), nodes: arr(draftNode(0), L.maxDraftNodesPerPage, 1),
    styles: { type:'array', maxItems:0 }, pageJson: {type:'object'},
  }), L.maxDraftPages, 1),
});
