import type { LayoutItem, LayoutPlan } from './editor-commands.ts';

const gap = 32;
const levelGap = 80;

function distribute(axis: 0 | 1): LayoutPlan {
  return (items) => {
    if (items.length < 3) throw new Error('等間隔にする図形を3つ以上選んでください。');
    items.sort((a, b) => a.box[axis] - b.box[axis]);
    let start = items[0].box[axis];
    const end = items.reduce((right, { box }) => Math.max(right, box[axis] + box[axis + 2]), -Infinity);
    const available = end - start - items.reduce((sum, { box }) => sum + box[axis + 2], 0);
    // Keep the outside edges unless that would leave the objects overlapping.
    const space = available < 0 ? gap : available / (items.length - 1);
    for (const { box, delta } of items) {
      delta[axis] = start - box[axis];
      start += box[axis + 2] + space;
    }
  };
}

export const distributeX = distribute(0);
export const distributeY = distribute(1);

export const layoutGrid: LayoutPlan = (items) => {
  const columns = Math.ceil(Math.sqrt(items.length));
  const widths = Array<number>(columns).fill(0);
  const heights = Array<number>(Math.ceil(items.length / columns)).fill(0);
  // Sort by row, then by the previous left-to-right order within each row.
  items.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  const left = items.reduce((x, { box }) => Math.min(x, box[0]), Infinity);
  let y = items[0].box[1];
  const rows: LayoutItem[][] = [];
  for (let i = 0; i < items.length; i += columns) {
    const row = items.slice(i, i + columns).sort((a, b) => a.box[0] - b.box[0]);
    for (const [col, { box }] of row.entries()) {
      widths[col] = Math.max(widths[col], box[2]);
      heights[rows.length] = Math.max(heights[rows.length], box[3]);
    }
    rows.push(row);
  }
  for (const [r, row] of rows.entries()) {
    let x = left;
    for (const [c, { box, delta }] of row.entries()) {
      delta[0] = x - box[0];
      delta[1] = y - box[1];
      x += widths[c] + gap;
    }
    y += heights[r] + gap;
  }
};

export type Vertex = {
  item: LayoutItem;
  depth: number;
  incoming: number;
  edges: Set<Vertex>;
  parent?: Vertex;
};

// Layer a DAG by longest path, so a join follows all its predecessors. Break
// cycles at the first unplaced vertex in page order. No recursion or ID sort.
export function orderedGraph(...[items, owner, index]: Parameters<LayoutPlan>) {
  const nodes = new Map<LayoutItem, Vertex>();
  for (const item of items) nodes.set(item, { item, depth: 0, incoming: 0, edges: new Set() });
  for (const shape of index.page.elements) {
    if (shape.kind !== 'connector' || index.hidden.has(shape.id) || !('id' in shape.from) || !('id' in shape.to)) continue;
    const a = owner.get(shape.from.id),
      b = owner.get(shape.to.id);
    if (!a || !b || a === b) continue;
    const from = nodes.get(a)!,
      to = nodes.get(b)!;
    if (!from.edges.has(to)) {
      from.edges.add(to);
      to.incoming++;
    }
  }
  const all = [...nodes.values()];
  const queue = all.filter((n) => !n.incoming);
  let cursor = 0;
  for (let i = 0; i < all.length; i++) {
    if (i === queue.length) {
      while (all[cursor].incoming === -1) cursor++;
      queue.push(all[cursor]);
    }
    const node = queue[i];
    node.incoming = -1;
    for (const next of node.edges) {
      if (next.incoming < 0) continue;
      if (next.depth <= node.depth) {
        next.depth = node.depth + 1;
        next.parent = node;
      }
      if (--next.incoming === 0) queue.push(next);
    }
  }
  return queue;
}

export function flow(axis: 0 | 1, spacing = levelGap, rowGap = gap): LayoutPlan {
  return (items, owner, index) => {
    const nodes = orderedGraph(items, owner, index);
    const cross = axis === 0 ? 1 : 0;
    const connected = nodes.some((n) => n.parent);
    const layers: LayoutItem[][] = [];
    let start = Infinity,
      top = Infinity;
    for (const { item, depth } of nodes) {
      const layer = connected ? depth : layers.length;
      (layers[layer] ??= []).push(item);
      start = Math.min(start, item.box[axis]);
      top = Math.min(top, item.box[cross]);
    }
    const spans = layers.map((layer) => layer.reduce((sum, { box }) => sum + box[cross + 2] + rowGap, -rowGap));
    const total = spans.reduce((max, span) => Math.max(max, span), 0);
    for (const [i, layer] of layers.entries()) {
      let cursor = top + (total - spans[i]) / 2;
      let width = 0;
      for (const { box, delta } of layer) {
        delta[axis] = start - box[axis];
        delta[cross] = cursor - box[cross];
        cursor += box[cross + 2] + rowGap;
        width = Math.max(width, box[axis + 2]);
      }
      start += width + spacing;
    }
  };
}

export const flowRight = flow(0);
export const flowDown = flow(1);
