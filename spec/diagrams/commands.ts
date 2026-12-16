import { parseAnchorTarget, type AnchorTarget } from './anchor.ts';
import { resolveEnd } from './geometry.ts';
import { MAX_COORDINATE, createId, isScene, type End, type Page, type Point, type Scene, type Shape } from './scene.ts';

export type EditCommand = { id: string; pageId: string; upsert: Shape[]; remove: string[]; order?: string[] };

function selection(page: Page, ids: Iterable<string>) {
  const selected = new Set(ids);
  const children = new Map<string, string[]>();
  for (const shape of page.elements) {
    if (!shape.parentId) continue;
    const siblings = children.get(shape.parentId) ?? [];
    siblings.push(shape.id);
    children.set(shape.parentId, siblings);
  }
  // Set iteration includes new descendants, but never visits the same child twice.
  for (const id of selected) for (const child of children.get(id) ?? []) selected.add(child);
  for (const shape of page.elements) {
    if (shape.kind === 'connector' && 'id' in shape.from && 'id' in shape.to && selected.has(shape.from.id) && selected.has(shape.to.id)) {
      selected.add(shape.id);
    }
  }
  return selected;
}

export function moveShape(shape: Shape, [dx, dy]: Point): Shape {
  const point = ([x, y]: Point): Point => [x + dx, y + dy];
  const end = (e: End): End => ('point' in e ? { point: point(e.point) } : e);
  if (shape.kind === 'connector') return { ...shape, via: shape.via.map(point), from: end(shape.from), to: end(shape.to) };
  if (shape.kind === 'pen') return { ...shape, points: shape.points.map(point) };
  const [x, y, w, h] = shape.box;
  return { ...shape, box: [x + dx, y + dy, w, h] };
}

/** Only changed shapes, in their original stacking order. Children already use world coordinates. */
export function moveSelection(page: Page, ids: Iterable<string>, delta: Point): Shape[] {
  const selected = selection(page, ids);
  return page.elements.filter((shape) => selected.has(shape.id)).map((shape) => moveShape(shape, delta));
}

/** A valid port can lie beyond the coordinate limit of a free end. Clamp only after translation. */
export function detachedPoint(end: End, byId: ReadonlyMap<string, Shape>, delta: Point = [0, 0]): Point {
  const [x, y] = resolveEnd(end, byId);
  const limit = (n: number) => Math.min(MAX_COORDINATE, Math.max(-MAX_COORDINATE, n));
  return [limit(x + delta[0]), limit(y + delta[1])];
}

function cloneShapes(page: Page, selected: ReadonlySet<string>, delta: Point, ids: Map<string, string>): Shape[] {
  const byId = new Map(page.elements.map((shape) => [shape.id, shape]));
  const originals = page.elements.filter((shape) => selected.has(shape.id));
  for (const shape of originals) ids.set(shape.id, createId('e'));
  function endpoint(end: End): End {
    if ('point' in end) return end;
    const id = ids.get(end.id);
    return id ? { ...end, id } : { point: detachedPoint(end, byId, delta) };
  }
  return originals.map((original) => {
    const copy = moveShape(structuredClone(original), delta);
    copy.id = ids.get(original.id)!;
    if (copy.parentId) {
      const parent = ids.get(copy.parentId);
      if (parent) copy.parentId = parent;
      else delete copy.parentId;
    }
    if (copy.kind === 'connector') {
      copy.from = endpoint(copy.from);
      copy.to = endpoint(copy.to);
    }
    return copy;
  });
}

export function copySelection(page: Page, ids: Iterable<string>, delta: Point = [16, 16]): Shape[] {
  return cloneShapes(page, selection(page, ids), delta, new Map());
}

/** Only the scene and specified anchors are copied. Permissions, links and review threads belong to the source. */
export function duplicateDiagram(scene: Scene, anchors: ReadonlyMap<string, AnchorTarget> = new Map()) {
  const ids = new Map<string, string>();
  const pages = scene.pages.map((page) => {
    const id = createId('p');
    ids.set(page.id, id);
    const elements = cloneShapes(page, new Set(page.elements.map((shape) => shape.id)), [0, 0], ids);
    return { ...page, id, elements };
  });
  const targets = new Map<string, AnchorTarget>();
  for (const [sourceId, anchor] of anchors) {
    const target = parseAnchorTarget(anchor, scene);
    if (target.kind !== 'whole') target.pageId = ids.get(target.pageId)!;
    if (target.kind === 'element') target.elementId = ids.get(target.elementId)!;
    const id = createId('a');
    ids.set(sourceId, id);
    targets.set(id, target);
  }
  const copy: Scene = { schema: 1, pages };
  return { id: createId('d'), scene: copy, anchors: targets, ids };
}

export function copyScene(scene: Scene): Scene {
  return duplicateDiagram(scene).scene;
}

/** Preserve a dangling end at its last position; remove lines internal to a deleted subtree. */
export function removeSelection(page: Page, ids: Iterable<string>): EditCommand {
  const selected = selection(page, ids);
  const byId = new Map(page.elements.map((shape) => [shape.id, shape]));
  const remove: string[] = [];
  const upsert: Shape[] = [];
  function detach(end: End): End {
    return 'id' in end && selected.has(end.id) ? { point: detachedPoint(end, byId) } : end;
  }
  for (const shape of page.elements) {
    if (selected.has(shape.id)) remove.push(shape.id);
    else if (shape.kind === 'connector') {
      const from = detach(shape.from),
        to = detach(shape.to);
      if (from !== shape.from || to !== shape.to) upsert.push({ ...shape, from, to });
    }
  }
  return { id: createId('c'), pageId: page.id, remove, upsert };
}

function commandPage(scene: Scene, pageId: string) {
  const page = scene.pages.find((p) => p.id === pageId);
  if (!page) throw new RangeError('Unknown diagram page');
  return page;
}

/** Apply one complete edit atomically. For partial deletions, build it with removeSelection first. */
export function applyCommand(scene: Scene, command: EditCommand): Scene {
  const page = commandPage(scene, command.pageId);
  const byId = new Map(page.elements.map((shape) => [shape.id, shape]));
  const touched = new Set<string>();
  for (const id of command.remove) {
    if (!byId.delete(id)) throw new RangeError('Unknown or duplicate deletion');
    touched.add(id);
  }
  for (const shape of command.upsert) {
    if (touched.has(shape.id)) throw new RangeError('Conflicting shape edits');
    touched.add(shape.id);
    byId.set(shape.id, shape);
  }
  const order = command.order;
  if (order && (new Set(order).size !== byId.size || order.length !== byId.size || order.some((id) => !byId.has(id)))) {
    throw new RangeError('Order must be a permutation of the resulting page');
  }
  const elements = order ? order.map((id) => byId.get(id)!) : [...byId.values()];
  const next = { ...scene, pages: scene.pages.map((p) => (p === page ? { ...page, elements } : p)) };
  if (!isScene(next)) throw new TypeError('Invalid diagram edit');
  return next;
}

function inverse(page: Page, command: EditCommand): EditCommand {
  const restore = new Set([...command.remove, ...command.upsert.map((shape) => shape.id)]);
  const upsert = page.elements.filter((shape) => restore.delete(shape.id));
  const order = command.order || command.remove.length ? page.elements.map((shape) => shape.id) : undefined;
  return { id: createId('c'), pageId: page.id, upsert, remove: [...restore], order };
}

type HistoryItem = { edit: EditCommand; undo: EditCommand };

/** Single-writer history. Only committed edits are recorded, never pointer events or view changes. */
export class SceneHistory {
  private scene: Scene;
  private readonly limit: number;
  private readonly past: HistoryItem[] = [];
  private readonly future: HistoryItem[] = [];
  private readonly issued: Set<string>;

  constructor(initial: Scene, limit = 100) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid history limit');
    this.scene = initial;
    this.limit = limit;
    this.issued = new Set(initial.pages.flatMap((page) => page.elements.map((s) => s.id)));
  }

  get current() {
    return this.scene;
  }
  get canUndo() {
    return this.past.length > 0;
  }
  get canRedo() {
    return this.future.length > 0;
  }

  commit(command: EditCommand): Scene {
    const page = commandPage(this.scene, command.pageId);
    const edit = structuredClone(command);
    const undo = inverse(page, edit);
    for (const id of undo.remove) if (this.issued.has(id)) throw new RangeError('A retired element id cannot be reused');
    const next = applyCommand(this.scene, edit);
    for (const id of undo.remove) this.issued.add(id);
    this.past.push({ edit, undo });
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
    this.scene = next;
    return next;
  }

  undo(): Scene {
    return this.step(this.past, this.future, 'undo');
  }

  redo(): Scene {
    return this.step(this.future, this.past, 'edit');
  }

  private step(from: HistoryItem[], to: HistoryItem[], direction: keyof HistoryItem): Scene {
    const item = from.at(-1);
    if (!item) return this.scene;
    this.scene = applyCommand(this.scene, item[direction]);
    from.pop();
    to.push(item);
    return this.scene;
  }
}
