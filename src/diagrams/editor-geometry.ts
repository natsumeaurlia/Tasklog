import { connectorIndex, GeometryGrid, linkLabel, measurePage, portPoint, routeConnector } from '../../spec/diagrams/geometry.ts';
import type { Box, End, Page, Point, Shape } from '../../spec/diagrams/scene.ts';

export type Link = Extract<Shape, { kind: 'connector' }>;
export type BoxShape = Extract<Shape, { box: Box }>;
export type CreationTool = 'rect' | 'ellipse' | 'diamond' | 'note' | 'text' | 'frame';
export type Tool = CreationTool | 'select' | 'hand' | 'connector' | 'pen' | 'region';
export type View = { zoom: number; pan: Point };
export type Snap = { x?: number; y?: number };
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
  const r = (degrees * Math.PI) / 180;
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
        for (let j = 1; j < points.length; j++) if (lineDistance(p, points[j - 1], points[j]) <= margin) return candidate;
      }
    }
    return;
  }
}

// Snap in screen pixels, not diagram units. An acquired guide persists until
// leaving the wider release radius to avoid flicker near adjacent edges.
export function snapMove(box: Box, delta: Point, peers: Box[], zoom: number, held: Snap = {}) {
  const snap: Snap = {};
  const result: Point = [...delta];
  for (const axis of [0, 1] as const) {
    const key = axis === 0 ? 'x' : 'y';
    const size = box[axis + 2];
    const left = box[axis] + delta[axis];
    const offset = held[key];
    if (offset !== undefined && Math.abs(offset - left) * zoom <= 9) {
      snap[key] = offset;
      result[axis] = offset - box[axis];
      continue;
    }
    let before = -Infinity,
      after = Infinity;
    let best = Infinity,
      found = 0;
    for (const peer of peers) {
      const start = peer[axis],
        end = start + peer[axis + 2];
      if (end <= left) before = Math.max(before, end);
      if (start >= left + size) after = Math.min(after, start);
      for (const [level, candidate] of [start + (end - start - size) / 2, start, end, start - size, end - size].entries()) {
        const gap = Math.abs(candidate - left) * zoom;
        const cost = gap + (level ? 10 : 0);
        if (gap <= 6 && cost < best) {
          best = cost;
          found = candidate;
        }
      }
    }
    if (best === Infinity && Number.isFinite(before) && Number.isFinite(after)) {
      found = (before + after - size) / 2;
      best = Math.abs(found - left) * zoom;
      if (best > 6) continue;
    }
    if (best !== Infinity) {
      snap[key] = found;
      result[axis] = found - box[axis];
    }
  }
  return { delta: result, snap };
}
