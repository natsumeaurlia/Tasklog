import * as v from 'valibot';

export const MAX_SCENE_BYTES = 16 * 1024 * 1024;
export const MAX_PAGES = 100;
export const MAX_PAGE_ELEMENTS = 20_000;
export const MAX_COORDINATE = 10_000_000;

export const pageIdSchema = v.pipe(v.string(), v.regex(/^p_[a-zA-Z0-9_-]{1,126}$/));
export const elementIdSchema = v.pipe(v.string(), v.regex(/^e_[a-zA-Z0-9_-]{1,126}$/));
const assetIdSchema = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/));

const coordinate = v.pipe(v.number(), v.finite(), v.minValue(-MAX_COORDINATE), v.maxValue(MAX_COORDINATE));
const size = v.pipe(v.number(), v.finite(), v.gtValue(0), v.maxValue(MAX_COORDINATE));
export const pointSchema = v.strictTuple([coordinate, coordinate]);
export const boxSchema = v.strictTuple([coordinate, coordinate, size, size]);
export const portSchema = v.picklist(['top', 'right', 'bottom', 'left']);
export const endSchema = v.union([v.strictObject({ id: elementIdSchema, port: portSchema }), v.strictObject({ point: pointSchema })]);

const color = v.pipe(v.string(), v.regex(/^(?:transparent|#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8}))$/i));
export const arrowheads = [
  'none',
  'open',
  'block',
  'classic',
  'diamond',
  'oval',
  'openThin',
  'blockThin',
  'classicThin',
  'diamondThin',
] as const;
export type Arrowhead = (typeof arrowheads)[number];
const arrow = v.picklist(arrowheads);
export const styleSchema = v.strictObject({
  cornerRadius: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(MAX_COORDINATE))),
  startArrow: v.optional(arrow),
  endArrow: v.optional(arrow),
  startFill: v.optional(v.boolean()),
  endFill: v.optional(v.boolean()),
  fill: v.optional(color),
  stroke: v.optional(color),
  width: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1024))),
  fontSize: v.optional(v.pipe(v.number(), v.finite(), v.minValue(1), v.maxValue(1024))),
  align: v.optional(v.picklist(['start', 'center', 'end'])),
});

const base = {
  id: elementIdSchema,
  parentId: v.optional(elementIdSchema),
  locked: v.optional(v.boolean()),
  hidden: v.optional(v.boolean()),
  style: v.optional(styleSchema),
};
const positioned = { ...base, box: boxSchema, rotation: v.optional(v.pipe(v.number(), v.finite())) };
const text = v.optional(v.string());

function boxShape<const Kind extends string>(kind: Kind) {
  return v.strictObject({ ...positioned, kind: v.literal(kind), text });
}

export const shapeSchema = v.variant('kind', [
  v.strictObject({
    ...positioned,
    kind: v.literal('rect'),
    text,
    icon: v.optional(v.pipe(v.string(), v.regex(/^(mdi|tabler|bi|simple):[a-z0-9][a-z0-9_-]{0,90}$/))),
  }),
  boxShape('ellipse'),
  boxShape('diamond'),
  boxShape('note'),
  boxShape('text'),
  boxShape('frame'),
  boxShape('group'),
  v.strictObject({ ...positioned, kind: v.literal('image'), assetId: assetIdSchema, alt: v.string() }),
  v.strictObject({ ...base, kind: v.literal('pen'), points: v.pipe(v.array(pointSchema), v.minLength(1)) }),
  v.strictObject({
    ...base,
    kind: v.literal('connector'),
    from: endSchema,
    to: endSchema,
    route: v.picklist(['straight', 'orthogonal', 'curve']),
    via: v.array(pointSchema),
    labelAt: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1))),
    text,
  }),
]);

export const pageSchema = v.strictObject({
  id: pageIdSchema,
  name: v.pipe(v.string(), v.nonEmpty()),
  elements: v.pipe(v.array(shapeSchema), v.maxLength(MAX_PAGE_ELEMENTS)),
});

export type Point = v.InferOutput<typeof pointSchema>;
export type Box = v.InferOutput<typeof boxSchema>;
export type Port = v.InferOutput<typeof portSchema>;
export type End = v.InferOutput<typeof endSchema>;
export type Style = v.InferOutput<typeof styleSchema>;
export type Shape = v.InferOutput<typeof shapeSchema>;
export type Connector = Extract<Shape, { kind: 'connector' }>;
export type BoxShape = Extract<Shape, { box: Box }>;
export type Page = v.InferOutput<typeof pageSchema>;
export type Scene = { schema: 1; pages: Page[] };
export type { AnchorTarget } from './anchor.ts';
export type { EditCommand } from './commands.ts';

export const DEFAULT_STYLE: Readonly<Required<Style>> = Object.freeze({
  cornerRadius: 0,
  startArrow: 'none',
  endArrow: 'open',
  startFill: true,
  endFill: true,
  fill: 'transparent',
  stroke: '#334155',
  width: 2,
  fontSize: 16,
  align: 'center',
});

export function createId(prefix: 'p' | 'e' | 'd' | 'a' | 'c'): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function createBlankScene(name = 'ページ 1'): Scene {
  return { schema: 1, pages: [{ id: createId('p'), name: name.trim() || 'ページ 1', elements: [] }] };
}

/** Walk each parent chain once. Deeply nested (but valid) groups must not exhaust the JS call stack. */
function validGraph(scene: Scene): boolean {
  const seen = new Set<string>();
  for (const page of scene.pages) {
    if (seen.has(page.id)) return false;
    seen.add(page.id);
    const byId = new Map<string, Shape>();
    for (const shape of page.elements) {
      if (seen.has(shape.id)) return false;
      seen.add(shape.id);
      byId.set(shape.id, shape);
    }
    const done = new Set<string>();
    for (const shape of page.elements) {
      if (shape.kind === 'connector') {
        for (const end of [shape.from, shape.to]) {
          if ('point' in end) continue;
          const target = byId.get(end.id);
          if (!target || !('box' in target)) return false;
        }
      }
      if (!shape.parentId || done.has(shape.id)) continue;
      const path = new Set<string>();
      let current = shape;
      while (current.parentId && !done.has(current.id)) {
        if (path.has(current.id)) return false;
        path.add(current.id);
        const parent = byId.get(current.parentId);
        if (parent?.kind !== 'group' && parent?.kind !== 'frame') return false;
        current = parent;
      }
      for (const id of path) done.add(id);
    }
  }
  return true;
}

function withinLimit(json: string): boolean {
  return json.length <= MAX_SCENE_BYTES && new TextEncoder().encode(json).length <= MAX_SCENE_BYTES;
}

export const sceneSchema = v.pipe(
  v.strictObject({
    schema: v.literal(1),
    pages: v.pipe(v.array(pageSchema), v.minLength(1), v.maxLength(MAX_PAGES)),
  }),
  v.check(validGraph, 'Invalid diagram reference, duplicate id or parent cycle'),
  v.check((scene) => withinLimit(JSON.stringify(scene)), 'Diagram exceeds 16 MiB')
);

export class UnsupportedSceneVersionError extends Error {
  constructor() {
    super('Unsupported diagram version. Download the original without overwriting it.');
    this.name = 'UnsupportedSceneVersionError';
  }
}

/** Both JSON imports and structured API/sync input pass through the same strict model. */
export function parseScene(input: unknown): Scene {
  if (typeof input === 'string') {
    if (!withinLimit(input)) throw new RangeError('Diagram exceeds 16 MiB');
    input = JSON.parse(input);
  }
  if (input && typeof input === 'object' && 'schema' in input && typeof input.schema === 'number' && input.schema > 1) {
    throw new UnsupportedSceneVersionError();
  }
  return v.parse(sceneSchema, input, { abortEarly: true });
}

export function isScene(input: unknown): input is Scene {
  return v.is(sceneSchema, input);
}
