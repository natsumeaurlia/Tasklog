import { connectorIndex, GeometryGrid, linkLabel, measurePage, portPoint, routeConnector } from '../../spec/diagrams/geometry.ts';
import type { Box, End, Page, Point, Shape } from '../../spec/diagrams/scene.ts';

export type Link = Extract<Shape, { kind: 'connector' }>;
export type BoxShape = Extract<Shape, { box: Box }>;
export type CreationTool = 'rect' | 'ellipse' | 'diamond' | 'note' | 'text' | 'frame';
export type Tool = CreationTool | 'select' | 'hand' | 'connector' | 'pen' | 'region';
export type View = { zoom: number; pan: Point };
type Guide = { offset: number; line: number } | { offset: number; gaps: [Point, Point]; cross: number };
export type Snap = { x?: Guide; y?: Guide };
export const ports = ['top', 'right', 'bottom', 'left'] as const;
export const clampZoom = (z: number) => Math.max(0.05, Math.min(32, z));
export const add = (a: Point, b: Point): Point => [a[0] + b[0], a[1] + b[1]];
export const subtract = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1]];
export const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const center = ([x, y, w, h]: Box): Point => [x + w / 2, y + h / 2];
export const boxBetween = ([x, y]: Point, [a, b]: Point): Box => [Math.min(x, a), Math.min(y, b), Math.abs(a - x), Math.abs(b - y)];
export const pad = ([x, y, w, h]: Box, d: number): Box => [x - d, y - d, w + 2 * d, h + 2 * d];
export const within = ([x, y, w, h]: Box, [a, b]: Point) => x <= a && a <= x + w && y <= b && b <= y + h;
export const overlaps = ([x, y, w, h]: Box, [a, b, c, d]: Box) => x <= a + c && x + w >= a && y <= b + d && y + h >= b;
export const translateBox = ([x, y, w, h]: Box, [dx, dy]: Point): Box => [x + dx, y + dy, w, h];

export function iconBoxes([x, y, w, h]: Box, label: boolean, fontSize: number): { glyph: Box; caption: Box } {
  const captionHeight = label ? Math.min(h * 0.66, Math.max(fontSize * 1.5, h - 50)) : 0;
  return { glyph: [x, y, w, h - captionHeight], caption: [x, y + h - captionHeight, w, captionHeight] };
}

export function union(boxes: Iterable<Box>): Box {
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const [a, b, c, d] of boxes) {
    x = Math.min(x, a);
    y = Math.min(y, b);
    right = Math.max(right, a + c);
    bottom = Math.max(bottom, b + d);
  }
  return x === Infinity ? [0, 0, 1, 1] : [x, y, Math.max(right - x, 0.01), Math.max(bottom - y, 0.01)];
}

export function zoomAt(view: View, point: Point, requested: number): View {
  const zoom = clampZoom(requested);
  const [dx, dy] = subtract(point, view.pan);
  return { zoom, pan: [point[0] - (dx * zoom) / view.zoom, point[1] - (dy * zoom) / view.zoom] };
}

export function rotate(point: Point, origin: Point, degrees: number): Point {
  const [x, y] = subtract(point, origin);
  const r = ((degrees % 360) * Math.PI) / 180;
  return add(origin, [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)]);
}

function lineDistance(p: Point, a: Point, b: Point) {
  const [x, y] = subtract(b, a);
  const [dx, dy] = subtract(p, a);
  const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (x * x + y * y || 1)));
  return Math.hypot(dx - x * t, dy - y * t);
}

// Iterative Ramer-Douglas-Peucker. Bound work on hostile zigzag input by
// simplifying overlapping chunks; a stroke still creates a single shape.
export function simplify(points: Point[], threshold: number) {
  const output: Point[] = [];
  for (let start = 0; start < points.length - 1; start += 256) {
    const end = Math.min(start + 256, points.length - 1);
    const spans: Point[] = [[start, end]];
    while (spans.length) {
      const [a, b] = spans.pop()!;
      let max = threshold,
        mid = a;
      for (let i = a + 1; i < b; i++) {
        const d = lineDistance(points[i], points[a], points[b]);
        if (d > max) {
          mid = i;
          max = d;
        }
      }
      if (mid === a) output.push(points[a]);
      else spans.push([mid, b], [a, mid]);
    }
  }
  if (points.length) output.push(points[points.length - 1]);
  return output;
}

function hitBox(shape: BoxShape, p: Point, tolerance: number) {
  const [x, y, w, h] = shape.box;
  const [cx, cy] = center(shape.box);
  const [px, py] = rotate(p, [cx, cy], -(shape.rotation ?? 0));
  const dx = Math.abs(px - cx) / (w / 2 + tolerance);
  const dy = Math.abs(py - cy) / (h / 2 + tolerance);
  if (shape.kind === 'ellipse') return dx * dx + dy * dy <= 1;
  if (shape.kind === 'diamond') return dx + dy <= 1;
  if (shape.kind === 'frame' || shape.kind === 'group') {
    // Transparent containers must not intercept clicks in their empty interior.
    return (
      dx <= 1 &&
      dy <= 1 &&
      (Math.min(Math.abs(px - x), Math.abs(px - x - w), Math.abs(py - y), Math.abs(py - y - h)) <= tolerance ||
        (shape.kind === 'frame' && py < y + 24))
    );
  }
  return dx <= 1 && dy <= 1;
}

export function snapEnd(shape: BoxShape | undefined, point: Point): End {
  if (!shape) return { point };
  let nearest: (typeof ports)[number] = 'top',
    best = Infinity;
  for (const port of ports) {
    const d = distance(portPoint(shape, port), point);
    if (d < best) {
      nearest = port;
      best = d;
    }
  }
  return { id: shape.id, port: nearest };
}

export function simplePath(link: Link, shapes: ReadonlyMap<string, Shape>) {
  return routeConnector(link, shapes, false).points;
}

export class PageIndex {
  readonly page: Page;
  readonly byId = new Map<string, Shape>();
  readonly children = new Map<string, Shape[]>();
  readonly links: Map<string, Set<string>>;
  readonly boxes: Map<string, Box>;
  readonly paths: Map<string, Point[]>;
  readonly review: Set<string>;
  readonly hidden: Set<string>;
  readonly locked: Set<string>;
  readonly worldBounds: Box;
  private grid = new GeometryGrid();

  constructor(page: Page) {
    this.page = page;
    for (const shape of page.elements) {
      this.byId.set(shape.id, shape);
      if (shape.parentId) {
        const siblings = this.children.get(shape.parentId) ?? [];
        siblings.push(shape);
        this.children.set(shape.parentId, siblings);
      }
    }
    this.links = connectorIndex(page);
    const measured = measurePage(page);
    this.boxes = measured.boxes;
    this.paths = measured.paths;
    this.review = measured.needsReview;
    this.hidden = measured.hidden;
    this.locked = measured.locked;
    this.worldBounds = measured.worldBounds;
    for (const [i, shape] of page.elements.entries()) {
      if (!this.hidden.has(shape.id)) this.grid.add(this.ink(shape), i);
    }
  }

  private ink(shape: Shape) {
    return pad(this.boxes.get(shape.id)!, (shape.style?.width ?? 2) / 2 + (shape.kind === 'connector' ? 10 : 0));
  }

  bounds(ids?: Iterable<string>): Box {
    const boxes: Box[] = [];
    for (const id of ids ?? this.boxes.keys()) {
      const box = this.boxes.get(id);
      if (box && !this.hidden.has(id)) boxes.push(box);
    }
    return union(boxes);
  }

  query(area: Box) {
    const [x, y, w, h] = this.worldBounds;
    if (within(area, [x, y]) && within(area, [x + w, y + h])) {
      const all = this.page.elements;
      return this.hidden.size ? all.filter((s) => !this.hidden.has(s.id)) : all.slice();
    }
    return this.grid.query(area, this.page.elements).filter((s) => !this.hidden.has(s.id) && overlaps(this.ink(s), area));
  }

  descendants(ids: Iterable<string>) {
    const all = new Set(ids);
    for (const id of all) for (const child of this.children.get(id) ?? []) all.add(child.id);
    for (const id of all)
      for (const lineId of this.links.get(id) ?? []) {
        const line = this.byId.get(lineId)!;
        if (line.kind === 'connector' && 'id' in line.from && 'id' in line.to && all.has(line.from.id) && all.has(line.to.id))
          all.add(line.id);
      }
    return all;
  }

  related(ids: Set<string>) {
    const affected = new Set(ids);
    for (const id of ids) for (const link of this.links.get(id) ?? []) affected.add(link);
    return affected;
  }

  selectable(shape: Shape, scope?: string): Shape | undefined {
    if (this.hidden.has(shape.id) || this.locked.has(shape.id)) return;
    let current = shape;
    while (current.parentId && current.parentId !== scope) {
      const parent = this.byId.get(current.parentId);
      if (!parent || parent.kind !== 'group') break;
      current = parent;
    }
    if (scope && current.parentId !== scope) return;
    return current;
  }

  hit(p: Point, tolerance: number, scope?: string, boxesOnly = false) {
    const near = this.query(pad([p[0], p[1], 0, 0], tolerance));
    for (let i = near.length - 1; i >= 0; i--) {
      const shape = near[i];
      const candidate = this.selectable(shape, scope);
      if (!candidate) continue;
      const margin = tolerance + (shape.style?.width ?? 2) / 2;
      if ('box' in shape) {
        if (hitBox(shape, p, margin)) return boxesOnly ? shape : candidate;
      } else if (!boxesOnly) {
        const points = shape.kind === 'pen' ? shape.points : this.paths.get(shape.id)!;
        if (shape.kind === 'connector' && shape.text && within(linkLabel(shape, points), p)) return candidate;
        if (points.length === 1 && distance(p, points[0]) <= margin) return candidate;
        for (let j = 1; j < points.length; j++) if (lineDistance(p, points[j - 1], points[j]) <= margin) return candidate;
      }
    }
    return;
  }
}

// Align centers before edges. Only then consider the two intervals in a row
// or column. A repeated gap can be extended from either end, not just bisected.
function guideFor(box: Box, delta: Point, peers: Box[], axis: 0 | 1, zoom: number): Guide | undefined {
  const cross = axis === 0 ? 1 : 0;
  const start = box[axis] + delta[axis],
    size = box[axis + 2];
  const near = box[cross] + delta[cross],
    far = near + box[cross + 2];
  let best = Infinity,
    guide: Guide | undefined;
  let before: Box | undefined, after: Box | undefined;
  let low = -Infinity,
    high = Infinity;
  function align(offset: number, line: number, priority: number) {
    const distance = Math.abs(offset - start) * zoom;
    if (distance <= 6 && distance + priority < best) {
      best = distance + priority;
      guide = { offset, line };
    }
  }
  for (const peer of peers) {
    const left = peer[axis],
      right = left + peer[axis + 2],
      middle = (left + right) / 2;
    align(middle - size / 2, middle, 0);
    align(left, left, 10);
    align(right, right, 10);
    align(left - size, left, 10);
    align(right - size, right, 10);
    if (peer[cross] >= far || peer[cross] + peer[cross + 2] <= near) continue;
    if (right <= start && right > low) {
      low = right;
      before = peer;
    }
    if (left >= start + size && left < high) {
      high = left;
      after = peer;
    }
  }
  if (guide || (!before && !after)) return guide;
  function spacing(offset: number, a: Box, b: Box, gaps: [Point, Point]) {
    const distance = Math.abs(offset - start) * zoom;
    if (distance > 6 || distance >= best || offset < low || offset + size > high) return;
    const min = Math.max(near, a[cross], b[cross]);
    const max = Math.min(far, a[cross] + a[cross + 2], b[cross] + b[cross + 2]);
    if (min >= max) return;
    best = distance;
    guide = { offset, gaps, cross: (min + max) / 2 };
  }
  if (before && after) {
    const x = (low + high - size) / 2;
    spacing(x, before, after, [
      [low, x],
      [x + size, high],
    ]);
  }
  let prev: Box | undefined, next: Box | undefined;
  let prevEnd = -Infinity,
    nextStart = Infinity;
  for (const peer of peers) {
    if (peer[cross] >= far || peer[cross] + peer[cross + 2] <= near) continue;
    const left = peer[axis],
      right = left + peer[axis + 2];
    if (before && right <= before[axis] && right > prevEnd) {
      prevEnd = right;
      prev = peer;
    }
    if (after && left >= high + after[axis + 2] && left < nextStart) {
      nextStart = left;
      next = peer;
    }
  }
  if (before && prev) {
    const x = low + (before[axis] - prevEnd);
    spacing(x, prev, before, [
      [prevEnd, before[axis]],
      [low, x],
    ]);
  }
  if (after && next) {
    const end = high + after[axis + 2];
    const x = high - (nextStart - end) - size;
    spacing(x, after, next, [
      [x + size, high],
      [end, nextStart],
    ]);
  }
  return guide;
}

// Hold the leading-edge offset, but draw the actual matched center or edge.
export function snapMove(box: Box, delta: Point, peers: Box[], zoom: number, held: Snap = {}) {
  const snap: Snap = {};
  const result: Point = [...delta];
  for (const axis of [0, 1] as const) {
    const key = axis === 0 ? 'x' : 'y';
    const previous = held[key];
    const cross = axis === 0 ? 1 : 0;
    const near = box[cross] + delta[cross];
    const guide =
      previous &&
      Math.abs(previous.offset - box[axis] - delta[axis]) * zoom <= 9 &&
      ('line' in previous || (previous.cross >= near && previous.cross <= near + box[cross + 2]))
        ? previous
        : guideFor(box, delta, peers, axis, zoom);
    if (guide) {
      snap[key] = guide;
      result[axis] = guide.offset - box[axis];
    }
  }
  return { delta: result, snap };
}
