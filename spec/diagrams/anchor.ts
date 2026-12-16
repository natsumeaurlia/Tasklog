import * as v from 'valibot';
import { measurePage } from './geometry.ts';
import { elementIdSchema, pageIdSchema, type Box, type Scene } from './scene.ts';

// A page can extend beyond a shape's allowed origin due to width, rotation and margins.
const coordinate = v.pipe(v.number(), v.finite(), v.minValue(-50_000_000), v.maxValue(50_000_000));
const extent = v.pipe(coordinate, v.gtValue(0));
export const displayBoundsSchema = v.strictTuple([coordinate, coordinate, extent, extent]);

export const anchorTargetSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('whole') }),
  v.strictObject({ kind: v.literal('page'), pageId: pageIdSchema }),
  v.strictObject({ kind: v.literal('element'), pageId: pageIdSchema, elementId: elementIdSchema }),
  v.strictObject({
    kind: v.literal('region'),
    pageId: pageIdSchema,
    bounds: displayBoundsSchema,
  }),
]);
export type AnchorTarget = v.InferOutput<typeof anchorTargetSchema>;

/** Validate on creation. Reading an existing anchor on a later revision can instead return null. */
export function parseAnchorTarget(input: unknown, scene?: Scene): AnchorTarget {
  const target = v.parse(anchorTargetSchema, input, { abortEarly: true });
  if (scene && target.kind !== 'whole') {
    const page = scene.pages.find((p) => p.id === target.pageId);
    if (!page || (target.kind === 'element' && !page.elements.some((shape) => shape.id === target.elementId))) {
      throw new RangeError('Missing anchor target on this revision');
    }
  }
  return target;
}

export function containsBounds([x, y, w, h]: Box, [left, top, width, height]: Box): boolean {
  return left >= x && top >= y && left + width <= x + w && top + height <= y + h;
}

/** Fixed revisions pass their own scene. Never silently rebind a lost target to a different page. */
export function resolveAnchor(scene: Scene, target: AnchorTarget): { pageId: string; bounds: Box } | null {
  const page = target.kind === 'whole' ? scene.pages[0] : scene.pages.find((p) => p.id === target.pageId);
  if (!page) return null;
  const pageId = page.id;
  if (target.kind === 'region') return { pageId, bounds: [...target.bounds] };
  const geometry = measurePage(page);
  if (target.kind === 'element') {
    const bounds = geometry.boxes.get(target.elementId);
    return bounds && !geometry.hidden.has(target.elementId) ? { pageId, bounds } : null;
  }
  return { pageId, bounds: geometry.worldBounds };
}
