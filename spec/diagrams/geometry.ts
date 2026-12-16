import type { Box, BoxShape, Connector, End, Page, Point, Port, Shape } from './scene.ts';

type Sources = Page | ReadonlyMap<string, Shape>;
type Path = { points: Point[]; needsReview: boolean };

function shapesOf(source: Sources): ReadonlyMap<string, Shape> {
  return 'elements' in source ? new Map(source.elements.map((shape) => [shape.id, shape])) : source;
}

function checkZoom(zoom: number) {
  if (!Number.isFinite(zoom) || zoom <= 0) throw new RangeError('Zoom must be positive');
}

export function worldToScreen([x, y]: Point, zoom: number, [dx, dy]: Point): Point {
  checkZoom(zoom);
  return [x * zoom + dx, y * zoom + dy];
}

export function screenToWorld([x, y]: Point, zoom: number, [dx, dy]: Point): Point {
  checkZoom(zoom);
  return [(x - dx) / zoom, (y - dy) / zoom];
}

export function isSelectable(shape: Shape, byId: ReadonlyMap<string, Shape>): boolean {
  let current: Shape | undefined = shape;
  while (current) {
    if (current.hidden || current.locked) return false;
    if (!current.parentId) return true;
    current = byId.get(current.parentId);
  }
  return false;
}

/** Index both ends once. Moving a node need not visit all the lines on the page. */
export function connectorIndex(page: Page): Map<string, Set<string>> {
  const links = new Map<string, Set<string>>();
  for (const shape of page.elements) {
    if (shape.kind !== 'connector') continue;
    for (const end of [shape.from, shape.to]) {
      if ('point' in end) continue;
      const ids = links.get(end.id) ?? new Set<string>();
      ids.add(shape.id);
      links.set(end.id, ids);
    }
  }
  return links;
}

export function angle(degrees = 0): Point {
  const radians = ((degrees % 360) * Math.PI) / 180;
  const s = Math.sin(radians);
  const c = Math.cos(radians);
  return [Math.abs(c) < 1e-14 ? 0 : c, Math.abs(s) < 1e-14 ? 0 : s];
}

const normals: Record<Port, Point> = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };

export function portPoint(shape: Shape, port: Port): Point {
  if (!('box' in shape)) throw new TypeError('Ports require a box');
  const [x, y, w, h] = shape.box;
  const [nx, ny] = normals[port];
  const [c, s] = angle(shape.rotation);
  return [x + (w + nx * w * c - ny * h * s) / 2, y + (h + nx * w * s + ny * h * c) / 2];
}

function targetOf(end: Extract<End, { id: string }>, byId: ReadonlyMap<string, Shape>): BoxShape {
  const target = byId.get(end.id);
  if (!target || !('box' in target)) throw new TypeError('Missing port target on this page');
  return target;
}

export function resolveEnd(end: End, source: Sources): Point {
  if ('point' in end) return [...end.point];
  return portPoint(targetOf(end, shapesOf(source)), end.port);
}

function rotatedBounds(shape: BoxShape): Box {
  const [x, y, width, height] = shape.box;
  const [c, s] = angle(shape.rotation);
  const w = Math.abs(width * c) + Math.abs(height * s);
  const h = Math.abs(width * s) + Math.abs(height * c);
  return [x + (width - w) / 2, y + (height - h) / 2, w, h];
}

function pointBounds(points: Point[]): Box {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return [left, top, Math.max(1, right - left), Math.max(1, bottom - top)];
}

function curve(keys: Point[]): Point[] {
  const sampled = [keys[0]];
  const steps = keys.length < 128 ? 24 : 4;
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1],
      b = keys[i];
    const prev = keys[i - 2] ?? a,
      next = keys[i + 1] ?? b;
    const control1 = (k: number) => (keys.length === 2 ? (k === 0 ? (a[k] + b[k]) / 2 : a[k]) : a[k] + (b[k] - prev[k]) / 6);
    const control2 = (k: number) => (keys.length === 2 ? (k === 0 ? (a[k] + b[k]) / 2 : b[k]) : b[k] - (next[k] - a[k]) / 6);
    for (let j = 1; j <= steps; j++) {
      const t = j / steps,
        s = 1 - t;
      const value = (k: number) => s ** 3 * a[k] + 3 * t * s * s * control1(k) + 3 * t * t * s * control2(k) + t ** 3 * b[k];
      sampled.push([value(0), value(1)]);
    }
  }
  return sampled;
}

function elbows(keys: Point[]): Point[] {
  const points = [keys[0]];
  for (let i = 1; i < keys.length; i++) {
    const [x, y] = keys[i - 1],
      [a, b] = keys[i];
    if (x !== a && y !== b) points.push([(x + a) / 2, y], [(x + a) / 2, b]);
    points.push(keys[i]);
  }
  return points;
}

// Obstacle intervals are open: the border already includes the 8-unit clearance.
type Obstacle = { id: string; left: number; top: number; right: number; bottom: number };
function obstacle(shape: BoxShape): Obstacle {
  const [x, y, w, h] = rotatedBounds(shape);
  return { id: shape.id, left: x - 8, top: y - 8, right: x + w + 8, bottom: y + h + 8 };
}

function stub(end: End, point: Point, byId: ReadonlyMap<string, Shape>): Point {
  if ('point' in end) return point;
  const shape = targetOf(end, byId);
  const bounds = obstacle(shape);
  const [nx, ny] = normals[end.port];
  const [c, s] = angle(shape.rotation);
  const dx = c * nx - s * ny,
    dy = s * nx + c * ny;
  return Math.abs(dx) >= Math.abs(dy) ? [dx < 0 ? bounds.left : bounds.right, point[1]] : [point[0], dy < 0 ? bounds.top : bounds.bottom];
}

function clear(a: Point, b: Point, obstacles: Obstacle[], own?: string) {
  const left = Math.min(a[0], b[0]),
    right = Math.max(a[0], b[0]);
  const top = Math.min(a[1], b[1]),
    bottom = Math.max(a[1], b[1]);
  return !obstacles.some((box) => box.id !== own && left < box.right && right > box.left && top < box.bottom && bottom > box.top);
}

/** Preserve explicit waypoints by simplifying one leg at a time. */
function compact(points: Point[]): Point[] {
  const result: Point[] = [];
  for (const p of points) {
    const a = result.at(-2),
      b = result.at(-1);
    if (b && b[0] === p[0] && b[1] === p[1]) continue;
    if (a && b && ((a[0] === b[0] && b[0] === p[0]) || (a[1] === b[1] && b[1] === p[1]))) result.pop();
    result.push(p);
  }
  return result;
}

/** Search on obstacle edges, not a pixel grid. A million-unit gap costs one graph edge. */
function findLeg(start: Point, end: Point, obstacles: Obstacle[]): Point[] | null {
  const direct = elbows([start, end]);
  if (direct.every((p, i) => i === 0 || clear(direct[i - 1], p, obstacles))) return direct;
  const axis = (a: number, b: number, edges: number[]) => [...new Set([a, b, ...edges])].sort((x, y) => x - y);
  const xs = axis(
    start[0],
    end[0],
    obstacles.flatMap((o) => [o.left, o.right])
  );
  const ys = axis(
    start[1],
    end[1],
    obstacles.flatMap((o) => [o.top, o.bottom])
  );
  const index = (p: Point) => ys.indexOf(p[1]) * xs.length + xs.indexOf(p[0]);
  const point = (id: number): Point => [xs[id % xs.length], ys[Math.floor(id / xs.length)]];
  const source = index(start),
    target = index(end);
  const parent = new Int32Array(xs.length * ys.length).fill(-1);
  const queue = [source];
  parent[source] = source;
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    if (id === target) {
      const path: Point[] = [];
      for (let step = id; step !== source; step = parent[step]) path.push(point(step));
      return [start, ...path.reverse()];
    }
    const here = point(id);
    const col = id % xs.length;
    const neighbors = [id - xs.length, id + xs.length];
    if (col > 0) neighbors.push(id - 1);
    if (col + 1 < xs.length) neighbors.push(id + 1);
    for (const next of neighbors) {
      if (next < 0 || next >= parent.length || parent[next] !== -1 || !clear(here, point(next), obstacles)) continue;
      parent[next] = id;
      queue.push(next);
    }
  }
  return null;
}

export function routeConnector(connector: Connector, source: Sources, avoidObstacles = true, inheritedHidden?: ReadonlySet<string>): Path {
  const byId = shapesOf(source);
  const from = resolveEnd(connector.from, byId),
    to = resolveEnd(connector.to, byId);
  const keys = [from, ...connector.via, to];
  if (connector.route === 'straight') return { points: keys, needsReview: false };
  if (connector.route === 'curve') return { points: curve(keys), needsReview: false };
  const fallback = () => ({ points: elbows([from, ...connector.via, to]), needsReview: avoidObstacles });
  // Drag previews use the cheap route. Bound the final search in dense drawings.
  if (!avoidObstacles || connector.via.length > 64) return fallback();
  const obstacles: Obstacle[] = [];
  for (const shape of byId.values()) {
    let hidden = inheritedHidden?.has(shape.id) ?? shape.hidden;
    let parent = !inheritedHidden && shape.parentId ? byId.get(shape.parentId) : undefined;
    while (!hidden && parent) {
      hidden = parent.hidden;
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    if (!('box' in shape) || hidden || shape.kind === 'group' || shape.kind === 'frame') continue;
    obstacles.push(obstacle(shape));
    if (obstacles.length > 48) return fallback();
  }
  const last = keys.length - 1;
  keys[0] = stub(connector.from, from, byId);
  keys[last] = stub(connector.to, to, byId);
  // Each short segment can cross its own port's clearance, but no other obstacle.
  if (
    ('id' in connector.from && !clear(from, keys[0], obstacles, connector.from.id)) ||
    ('id' in connector.to && !clear(keys[last], to, obstacles, connector.to.id))
  )
    return fallback();
  const result: Point[] = [];
  for (let i = 1; i <= last; i++) {
    const leg = findLeg(keys[i - 1], keys[i], obstacles);
    if (!leg) return fallback();
    if (i === 1) leg.unshift(from);
    if (i === last) leg.push(to);
    result.push(...compact(leg).slice(i === 1 ? 0 : 1));
  }
  return { points: result, needsReview: false };
}

/** Callers can invalidate in-flight routes on a newer drag, a deletion or a page switch. */
export class RouteGenerations {
  private readonly latest = new Map<string, number>();
  private generation = 0;

  async calculate(id: string, work: (generation: number) => Promise<Path>): Promise<Path | undefined> {
    const generation = ++this.generation;
    this.latest.set(id, generation);
    try {
      const result = await work(generation);
      return this.latest.get(id) === generation ? result : undefined;
    } finally {
      if (this.latest.get(id) === generation) this.latest.delete(id);
    }
  }

  invalidate(id?: string) {
    if (id === undefined) this.latest.clear();
    else this.latest.delete(id);
  }
}

/** Label boxes must be identical in the canvas, the revision manifest and a restored room. */
export function midpoint(points: Point[]): Point {
  return pointAt(points, 0.5);
}

function pointAt(points: Point[], position: number): Point {
  const distance = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  let length = 0;
  for (let i = 1; i < points.length; i++) length += distance(points[i - 1], points[i]);
  let remaining = length * position;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i],
      d = distance(a, b);
    if (d && remaining <= d) {
      const t = remaining / d;
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    remaining -= d;
  }
  return points[0] ?? [0, 0];
}

export function linkLabel(link: Connector, points: Point[]): Box {
  const [x, y] = pointAt(points, link.labelAt ?? 0.5);
  const font = link.style?.fontSize ?? 16;
  const lines = (link.text ?? '').split('\n');
  const width = Math.max(4 * font, Math.min(280, lines.reduce((n, l) => Math.max(n, l.length), 0) * font + 12));
  const height = Math.max(24, lines.length * font * 1.3 + 8);
  // The label's background must not hide an arrowhead on a short run.
  const gap = 10 + (link.style?.width ?? 2) / 2;
  const covers = ([px, py]: Point) => Math.abs(px - x) < width / 2 + gap && Math.abs(py - y) < height / 2 + gap;
  if (points.length > 1 && link.labelAt === undefined) {
    const first = points[0],
      last = points[points.length - 1];
    if (((link.style?.startArrow ?? 'none') !== 'none' && covers(first)) || (link.style?.endArrow !== 'none' && covers(last))) {
      return Math.abs(last[0] - first[0]) >= Math.abs(last[1] - first[1])
        ? [x - width / 2, y - height - gap, width, height]
        : [x + gap, y - height / 2, width, height];
    }
  }
  return [x - width / 2, y - height / 2, width, height];
}

function pad([x, y, w, h]: Box, by: number): Box {
  return [x - by, y - by, w + 2 * by, h + 2 * by];
}

function join(a: Box, b: Box): Box {
  const x = Math.min(a[0], b[0]),
    y = Math.min(a[1], b[1]);
  return [x, y, Math.max(a[0] + a[2], b[0] + b[2]) - x, Math.max(a[1] + a[3], b[1] + b[3]) - y];
}

function lineBounds(line: Connector, points: Point[]): Box {
  const bounds = pointBounds(points);
  return line.text ? join(bounds, linkLabel(line, points)) : bounds;
}

export function shapeBounds(shape: Shape, source?: Sources): Box {
  if ('box' in shape) return rotatedBounds(shape);
  if (shape.kind === 'pen') return pointBounds(shape.points);
  return lineBounds(shape, routeConnector(shape, source ?? new Map()).points);
}

/** Sparse spatial buckets. Long edges and large frames occupy a single overflow slot. */
export class GeometryGrid {
  private readonly cells = new Map<string, number[]>();
  private readonly overflow: number[] = [];
  private readonly indexed = new Set<number>();

  private keys([x, y, w, h]: Box, limit = 256) {
    const x1 = Math.floor(x / 384),
      x2 = Math.floor((x + w) / 384),
      y1 = Math.floor(y / 384),
      y2 = Math.floor((y + h) / 384);
    if ((x2 - x1 + 1) * (y2 - y1 + 1) > limit) return;
    const keys: string[] = [];
    for (let i = x1; i <= x2; i++) for (let j = y1; j <= y2; j++) keys.push(i + ':' + j);
    return keys;
  }

  add(box: Box, index: number) {
    this.indexed.add(index);
    const keys = this.keys(box);
    if (!keys) this.overflow.push(index);
    else
      for (const key of keys) {
        const row = this.cells.get(key);
        if (row) row.push(index);
        else this.cells.set(key, [index]);
      }
  }

  /** Route searches can stop on a dense tile without sorting every shape first. */
  *candidates(box: Box, _all: Shape[]) {
    const keys = this.keys(box);
    // A wide corridor must not turn into a full-page scan.  `add` is only
    // called for routable obstacles, so the indexed set is the complete
    // candidate universe even when the query spans too many cells.
    if (!keys) yield* [...this.indexed].sort((a, b) => a - b);
    else yield* this.indices(keys);
  }

  private *indices(keys: string[]) {
    const seen = new Set(this.overflow);
    yield* this.overflow;
    for (const key of keys)
      for (const i of this.cells.get(key) ?? []) {
        if (seen.has(i)) continue;
        seen.add(i);
        yield i;
      }
  }

  query(box: Box, all: Shape[]): Shape[] {
    // Viewports can span more buckets than any one inserted shape. Keep
    // storage and routing capped separately, and do not sort a full page.
    const keys = this.keys(box, 1024);
    if (!keys) return all.slice();
    // A point hit should not scan the whole page. A broad view, however,
    // can deduplicate thousands of entries in z-order for one byte per shape.
    if (keys.length <= 64) return [...this.indices(keys)].sort((a, b) => a - b).map((i) => all[i]);
    const seen = new Uint8Array(all.length);
    for (const i of this.overflow) seen[i] = 1;
    for (const key of keys) for (const i of this.cells.get(key) ?? []) seen[i] = 1;
    const visible: Shape[] = [];
    for (let i = 0; i < seen.length; i++) if (seen[i]) visible.push(all[i]);
    return visible;
  }
}

function overlaps([x, y, w, h]: Box, [a, b, c, d]: Box) {
  return x <= a + c && a <= x + w && y <= b + d && b <= y + h;
}

/** Compute routing and element bounds together so editors and storage never disagree about an anchor. */
export function measurePage(page: Page, padding = 40) {
  if (!Number.isFinite(padding) || padding < 0) throw new RangeError('Invalid page padding');
  const byId = new Map(page.elements.map((shape) => [shape.id, shape]));
  const boxes = new Map<string, Box>();
  const paths = new Map<string, Point[]>();
  const hidden = new Set<string>(),
    locked = new Set<string>(),
    needsReview = new Set<string>();
  const seen = new Set<string>();
  const grid = new GeometryGrid();
  for (const [i, shape] of page.elements.entries()) {
    const chain: Shape[] = [];
    let cursor: Shape | undefined = shape;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    for (const item of chain.reverse()) {
      if (item.hidden || (item.parentId && hidden.has(item.parentId))) hidden.add(item.id);
      if (item.locked || (item.parentId && locked.has(item.parentId))) locked.add(item.id);
    }
    if (shape.kind === 'connector') continue;
    const box = shapeBounds(shape);
    boxes.set(shape.id, box);
    if (!hidden.has(shape.id) && 'box' in shape && shape.kind !== 'group' && shape.kind !== 'frame') grid.add(box, i);
  }

  function route(link: Connector): Path {
    const simple = routeConnector(link, byId, false);
    if (link.route !== 'orthogonal' || hidden.has(link.id)) return simple;
    let area = pad(pointBounds(simple.points), 48);
    const inputs = new Map<string, Shape>();
    for (const end of [link.from, link.to]) if ('id' in end) inputs.set(end.id, targetOf(end, byId));
    // An unusually tall obstacle can send a detour beyond the initial search window.
    // Repeat on the expanded corridor, or flag the cheap path if a safe route is too costly.
    for (let attempt = 0; attempt < 3; attempt++) {
      for (const i of grid.candidates(area, page.elements)) {
        const other = page.elements[i];
        if (!('box' in other) || other.kind === 'frame' || other.kind === 'group' || hidden.has(other.id)) continue;
        if (overlaps(area, boxes.get(other.id)!)) inputs.set(other.id, other);
        if (inputs.size > 48) return { points: simple.points, needsReview: true };
      }
      const result = routeConnector(link, inputs, true, hidden);
      const expanded = join(area, pad(pointBounds(result.points), 8));
      if (result.needsReview || area.every((n, i) => Math.abs(expanded[i] - n) < 0.001)) return result;
      area = pad(expanded, 48);
    }
    return { points: simple.points, needsReview: true };
  }

  const elements: { id: string; bounds: Box }[] = [];
  let world: Box | undefined;
  for (const shape of page.elements) {
    if (shape.kind === 'connector') {
      const result = route(shape);
      paths.set(shape.id, result.points);
      if (result.needsReview) needsReview.add(shape.id);
      boxes.set(shape.id, lineBounds(shape, result.points));
    }
    if (hidden.has(shape.id)) continue;
    const bounds = boxes.get(shape.id)!;
    elements.push({ id: shape.id, bounds });
    const ink = (shape.style?.width ?? 2) / 2 + (shape.kind === 'connector' ? 10 : 0);
    const region = pad(bounds, padding > 0 ? Math.max(padding, ink) : 0);
    world = world ? join(world, region) : region;
  }
  const worldBounds: Box = world ?? [0, 0, 800, 600];
  return { worldBounds, elements, boxes, paths, needsReview, hidden, locked };
}

export function pageBounds(page: Page, padding = 40): Box {
  return measurePage(page, padding).worldBounds;
}
