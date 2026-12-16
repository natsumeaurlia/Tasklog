import { containsBounds } from '../../spec/diagrams/anchor.ts';
import { copySelection, detachedPoint, moveShape, removeSelection } from '../../spec/diagrams/commands.ts';
import { MAX_COORDINATE, createId } from '../../spec/diagrams/scene.ts';
import type { Box, End, Page, Point, Scene, Shape } from '../../spec/diagrams/scene.ts';
import { add, center, overlaps, pad, rotate, subtract, union } from './editor-geometry.ts';
import type { BoxShape, CreationTool, PageIndex } from './editor-geometry.ts';

export const labels = {
  rect: '長方形',
  ellipse: '楕円',
  diamond: 'ひし形',
  text: 'テキスト',
  note: '付箋',
  pen: 'ペン',
  image: '画像',
  connector: 'コネクタ',
  group: 'グループ',
  frame: 'フレーム',
} satisfies Record<Shape['kind'], string>;

export function shapeName(shape: Shape) {
  if (shape.kind === 'image') return shape.alt || labels.image;
  if (shape.kind === 'rect' && shape.icon && !shape.text?.trim()) return 'アイコン ' + shape.icon.split(':')[1];
  return ('text' in shape && shape.text?.trim().slice(0, 64)) || labels[shape.kind];
}

export const newSize: Record<CreationTool, Point> = {
  rect: [160, 80],
  ellipse: [136, 88],
  diamond: [144, 108],
  text: [180, 48],
  note: [144, 144],
  frame: [480, 320],
};

export function createShape(kind: CreationTool, box: Box, parentId?: string): Extract<BoxShape, { kind: CreationTool }> {
  const shape = { id: createId('e'), kind, box, ...(parentId ? { parentId } : {}) };
  switch (kind) {
    case 'note':
      return { ...shape, style: { fill: '#fff1ab', stroke: '#665515', width: 1 } };
    case 'frame':
      return { ...shape, style: { stroke: '#94a3b8', width: 1, fontSize: 13, align: 'start' }, text: 'フレーム' };
    case 'text':
      return { ...shape, style: { width: 0, align: 'start' } };
    default:
      return shape;
  }
}

/** Keep one-click additions near the center without covering the diagram already there. */
export function iconPlacement(index: PageIndex, [x, y]: Point, label: string): Box {
  const width = label ? Math.min(260, Math.max(124, Array.from(label).length * 12 + 16)) : 72;
  const height = label ? 84 : 72;
  const stepX = width + 20,
    stepY = height + 20;
  const area: Box = [x - stepX * 4, y - stepY * 4, stepX * 8, stepY * 8];
  const obstacles = index
    .query(area)
    .filter((e) => e.kind !== 'group' && e.kind !== 'frame')
    .map((e) => index.boxes.get(e.id)!);
  const at = (i: number, j: number): Box => [x + i * stepX - width / 2, y + j * stepY - height / 2, width, height];
  for (let radius = 0; radius <= 3; radius++) {
    for (let column = -radius; column <= radius; column++) {
      const row = radius - Math.abs(column);
      for (const j of row ? [-row, row] : [0]) {
        const candidate = at(column, j);
        const margin = pad(candidate, 8);
        if (!obstacles.some((box) => overlaps(box, margin))) return candidate;
      }
    }
  }
  return [x - width / 2, index.worldBounds[1] - height - 20, width, height];
}

export function insertShape(index: PageIndex, shape: Shape) {
  const { page } = index;
  if (shape.kind === 'frame') {
    const wrapped = page.elements.map((item) =>
      item.parentId === shape.parentId &&
      !index.locked.has(item.id) &&
      !index.hidden.has(item.id) &&
      containsBounds(shape.box, index.boxes.get(item.id)!)
        ? { ...item, parentId: shape.id }
        : item
    );
    return { ...page, elements: [shape, ...wrapped] };
  }
  if (!shape.parentId && 'box' in shape) {
    const frame = index
      .query(shape.box)
      .findLast((item) => item.kind === 'frame' && !item.rotation && !index.locked.has(item.id) && containsBounds(item.box, shape.box));
    if (frame) return editPage(page, [{ ...shape, parentId: frame.id }]);
  }
  return editPage(page, [shape]);
}

export function updatePage(scene: Scene, page: Page): Scene {
  return { ...scene, pages: scene.pages.map((p) => (p.id === page.id ? page : p)) };
}

export function editPage(page: Page, upserts: Shape[], remove: string[] = []): Page {
  const byId = new Map(upserts.map((s) => [s.id, s]));
  const removed = new Set(remove);
  const elements: Shape[] = [];
  for (const shape of page.elements) {
    if (!removed.has(shape.id)) elements.push(byId.get(shape.id) ?? shape);
    byId.delete(shape.id);
  }
  return { ...page, elements: elements.concat(Array.from(byId.values())) };
}

export function removeFrom(page: Page, ids: string[]) {
  const cmd = removeSelection(page, ids);
  return editPage(page, cmd.upsert, cmd.remove);
}

export function duplicatePage(source: Page): Page {
  const ids = source.elements.map((s) => s.id);
  return { id: createId('p'), name: source.name.slice(0, 94) + ' のコピー', elements: copySelection(source, ids, [0, 0]) };
}

export function topLevel(elements: Shape[]): string[] {
  const ids = new Set(elements.map((s) => s.id));
  return elements.filter((s) => !s.parentId || !ids.has(s.parentId)).map((s) => s.id);
}

export function makeGroup(index: PageIndex, ids: string[]) {
  if (ids.length < 2) return;
  const selected = new Set(ids);
  const items = index.page.elements.filter((s) => selected.has(s.id));
  const parentId = items[0].parentId;
  if (!items.every((s) => s.parentId === parentId)) return;
  for (const id of index.descendants(ids)) {
    const item = index.byId.get(id)!;
    if (item.kind === 'connector' && item.parentId === parentId) selected.add(item.id);
  }
  const group: Shape = { kind: 'group', id: createId('e'), box: index.bounds(selected), ...(parentId ? { parentId } : {}) };
  const elements = index.page.elements.map((s) => (selected.has(s.id) ? { ...s, parentId: group.id } : s));
  elements.splice(index.page.elements.indexOf(items[0]), 0, group);
  return { page: { ...index.page, elements }, selected: [group.id] };
}

export function splitGroup(index: PageIndex, group: Shape) {
  if (group.kind !== 'group' && group.kind !== 'frame') return;
  const children = (index.children.get(group.id) ?? []).map((shape) => {
    const next = { ...shape };
    if (group.parentId) next.parentId = group.parentId;
    else delete next.parentId;
    return next;
  });
  const detach = (end: End): End => ('id' in end && end.id === group.id ? { point: detachedPoint(end, index.byId) } : end);
  const changes = new Map(children.map((s) => [s.id, s]));
  for (const id of index.links.get(group.id) ?? []) {
    const shape = changes.get(id) ?? index.byId.get(id)!;
    if (shape.kind === 'connector') changes.set(id, { ...shape, from: detach(shape.from), to: detach(shape.to) });
  }
  return { page: editPage(index.page, Array.from(changes.values()), [group.id]), selected: children.map((s) => s.id) };
}

export function reorder(index: PageIndex, ids: string[], front: boolean) {
  const selected = index.descendants(ids);
  const moved: Shape[] = [],
    others: Shape[] = [];
  for (const shape of index.page.elements) (selected.has(shape.id) ? moved : others).push(shape);
  return { ...index.page, elements: front ? others.concat(moved) : moved.concat(others) };
}

export type LayoutItem = { box: Box; delta: Point };
export type LayoutPlan = (items: LayoutItem[], owner: ReadonlyMap<string, LayoutItem>, index: PageIndex) => void;

// Constrain the stored coordinates (not the rendered right/bottom edges) with one translation.
function fitLayout(moves: Array<{ shape: Shape; delta: Point }>) {
  const low = [-Infinity, -Infinity],
    high = [Infinity, Infinity];
  for (const { shape, delta } of moves) {
    function include([x, y]: Point) {
      const px = x + delta[0],
        py = y + delta[1];
      low[0] = Math.max(low[0], -MAX_COORDINATE - px);
      low[1] = Math.max(low[1], -MAX_COORDINATE - py);
      high[0] = Math.min(high[0], MAX_COORDINATE - px);
      high[1] = Math.min(high[1], MAX_COORDINATE - py);
    }
    if ('box' in shape) include([shape.box[0], shape.box[1]]);
    else if (shape.kind === 'pen') shape.points.forEach(include);
    else {
      shape.via.forEach(include);
      if ('point' in shape.from) include(shape.from.point);
      if ('point' in shape.to) include(shape.to.point);
    }
  }
  if (low[0] > high[0] || low[1] > high[1]) throw new Error('配置結果が座標の上限を超えます。対象を減らして再試行してください。');
  const shift: Point = [Math.min(high[0], Math.max(0, low[0])), Math.min(high[1], Math.max(0, low[1]))];
  const changes: Shape[] = [];
  for (const { shape, delta } of moves) {
    const offset = add(delta, shift);
    if (offset.some((n) => Math.abs(n) > 1e-8)) changes.push(moveShape(shape, offset));
  }
  return changes;
}

// Treat a selected container as a single rigid object, even if a marquee also
// selected its descendants. Don't split a group around a locked or hidden child.
export function arrangeSelection(index: PageIndex, ids: string[], plan: LayoutPlan): Page {
  const selected = new Set(ids);
  const owner = new Map<string, LayoutItem>();
  const roots: LayoutItem[] = [];
  const fixed = new Set<LayoutItem>();
  const queue = index.page.elements.filter((s) => !s.parentId);
  for (const shape of queue) {
    for (const child of index.children.get(shape.id) ?? []) queue.push(child);
    let item = shape.parentId ? owner.get(shape.parentId) : undefined;
    if (!item) {
      if (!selected.has(shape.id) || shape.kind === 'connector') continue;
      item = { box: index.boxes.get(shape.id)!, delta: [0, 0] };
      roots.push(item);
    } else if (shape.kind !== 'connector') {
      item.box = union([item.box, index.boxes.get(shape.id)!]);
    }
    if (index.locked.has(shape.id) || index.hidden.has(shape.id)) fixed.add(item);
    owner.set(shape.id, item);
  }
  if (fixed.size) for (const [id, item] of owner) if (fixed.has(item)) owner.delete(id);
  const items = roots.filter((item) => !fixed.has(item));
  if (items.length < 2) return index.page;
  plan(items, owner, index);

  const moves: Array<{ shape: Shape; delta: Point }> = [];
  for (const shape of index.page.elements) {
    let item = owner.get(shape.id);
    if (shape.kind === 'connector' && 'id' in shape.from && 'id' in shape.to) {
      const from = owner.get(shape.from.id);
      // Explicit waypoints between different layout items stay in world space, even on parented lines.
      if (from !== owner.get(shape.to.id)) continue;
      if (!shape.parentId && !index.locked.has(shape.id) && !index.hidden.has(shape.id)) item = from;
    }
    if (item) moves.push({ shape, delta: item.delta });
  }
  const changes = fitLayout(moves);
  return changes.length ? editPage(index.page, changes) : index.page;
}

export function align(index: PageIndex, ids: string[], axis: 0 | 1, factor: 0 | 0.5 | 1) {
  return arrangeSelection(index, ids, (items) => {
    const bounds = union(items.map((item) => item.box));
    for (const { box, delta } of items) {
      delta[axis] = bounds[axis] - box[axis] + (bounds[axis + 2] - box[axis + 2]) * factor;
    }
  });
}

// Vertices, waypoints and child boxes all use world coordinates. Resolve a
// subtree once so a selected parent and child never compound a transform.
export function transform(index: PageIndex, ids: Iterable<string>, source: Box, target: Box, degrees = 0): Shape[] {
  const sx = target[2] / source[2],
    sy = target[3] / source[3];
  const roots = [...ids];
  const root = roots.length === 1 ? index.byId.get(roots[0]) : undefined;
  const angle = sx !== sy && (root?.kind === 'group' || root?.kind === 'frame') ? (root.rotation ?? 0) % 360 : 0;
  const original = center(source);
  const origin = center(target);
  const point = (position: Point): Point => {
    const [x, y] = angle ? rotate(position, original, -angle) : position;
    return rotate([target[0] + (x - source[0]) * sx, target[1] + (y - source[1]) * sy], origin, angle + degrees);
  };
  const end = (e: End): End => ('point' in e ? { point: point(e.point) } : e);
  const out: Shape[] = [];
  for (const id of index.descendants(roots)) {
    const shape = index.byId.get(id)!;
    // descendants() intentionally expands containers; enforce the same
    // inherited lock boundary after expansion as selection does.
    if (index.locked.has(id) || index.hidden.has(id)) continue;
    if (shape.kind === 'connector') out.push({ ...shape, from: end(shape.from), to: end(shape.to), via: shape.via.map(point) });
    else if (shape.kind === 'pen') out.push({ ...shape, points: shape.points.map(point) });
    else {
      const [x, y] = point(center(shape.box));
      // Child boxes can have their own rotation. Measure the scaled local width and height axes.
      const relative = angle && root !== shape ? ((((shape.rotation ?? 0) % 360) - angle) * Math.PI) / 180 : 0;
      const cos = Math.cos(relative),
        sin = Math.sin(relative);
      const w = Math.max(0.01, shape.box[2] * (relative ? Math.hypot(sx * cos, sy * sin) : sx)),
        h = Math.max(0.01, shape.box[3] * (relative ? Math.hypot(sx * sin, sy * cos) : sy));
      const next = { ...shape, box: [x - w / 2, y - h / 2, w, h] as Box };
      if (degrees) next.rotation = ((next.rotation ?? 0) + degrees) % 360;
      out.push(next);
    }
  }
  return out;
}

export function noteGrid(text: string, start: Point) {
  const rows = text.replace(/\r\n?/g, '\n').trimEnd().split('\n');
  const cells: Shape[] = [];
  for (const [i, row] of rows.entries())
    for (const [j, label] of row.split('\t').entries()) {
      if (!label.trim()) continue;
      const [x, y] = add(start, [j * 160, i * 160]);
      cells.push({ ...createShape('note', [x, y, 144, 144]), text: label });
      if (cells.length > 500) throw new Error('付箋は一度に500枚まで貼り付けられます。');
    }
  return cells;
}

export function resizeCorner(box: Box, corner: number, position: Point, rotation = 0): Box {
  const [x, y, w, h] = box;
  const right = corner === 1 || corner === 2,
    bottom = corner >= 2;
  const opposite: Point = [right ? x : x + w, bottom ? y : y + h];
  const fixed = rotate(opposite, center(box), rotation);
  const [a, b] = subtract(rotate(position, fixed, -rotation), fixed);
  const width = Math.max(4, right ? a : -a),
    height = Math.max(4, bottom ? b : -b);
  const nextCenter = rotate(add(fixed, [right ? width / 2 : -width / 2, bottom ? height / 2 : -height / 2]), fixed, rotation);
  return [nextCenter[0] - width / 2, nextCenter[1] - height / 2, width, height];
}
