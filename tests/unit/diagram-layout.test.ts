import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { copySelection } from '../../spec/diagrams/commands.ts';
import { resolveEnd } from '../../spec/diagrams/geometry.ts';
import { isScene, type Box, type Connector, type Page, type Shape } from '../../spec/diagrams/scene.ts';
import { align, arrangeSelection, editPage, makeGroup, transform, type LayoutPlan } from '../../src/diagrams/editor-commands.ts';
import { PageIndex, snapMove } from '../../src/diagrams/editor-geometry.ts';
import { distributeX, distributeY, flowDown, flowRight, layoutGrid } from '../../src/diagrams/layout.ts';
import { mindMap } from '../../src/diagrams/layout-mindmap.ts';
import { diagramFromTemplate } from '../../spec/diagrams/templates.ts';

function page(...elements: Shape[]): Page {
  return { id: 'p_layout', name: '配置', elements };
}
function rect(id: string, box: Box = [0, 0, 80, 40]): Shape {
  return { kind: 'rect', id, box };
}
function wire(a: string, b: string): Connector {
  return { kind: 'connector', id: a + '_' + b, from: { id: a, port: 'right' }, to: { id: b, port: 'left' }, route: 'straight', via: [] };
}
function apply(original: Page, plan: LayoutPlan) {
  const result = arrangeSelection(new PageIndex(original), original.elements.map((s) => s.id).reverse(), plan);
  assert.ok(isScene({ schema: 1, pages: [result] }));
  return result;
}
function noOverlap(original: Page, plan: LayoutPlan) {
  const result = apply(original, plan);
  const next = new PageIndex(result);
  const boxes = result.elements.filter((s) => s.kind !== 'connector').map((s) => next.boxes.get(s.id)!);
  for (let i = 0; i < boxes.length; i++) {
    const [x, y, w, h] = boxes[i];
    for (const [a, b, c, d] of boxes.slice(i + 1)) assert.ok(x + w < a || a + c < x || y + h < b || b + d < y);
  }
  assert.equal(apply(result, plan), result, 'a repeated layout must not generate another history entry');
  return next;
}

describe('spacing guides', () => {
  it('reports the actual center/edge guide and prioritizes center over a closer edge', () => {
    const moving: Box = [0, 0, 20, 20];
    const center = snapMove(
      moving,
      [103, 20],
      [
        [103, 0, 50, 20],
        [95, 0, 30, 20],
      ],
      1
    );
    assert.deepEqual(center.snap.x, { offset: 100, line: 110 });
    const opposite = snapMove(moving, [76, 0], [[100, 0, 10, 10]], 1);
    assert.deepEqual(opposite.snap.x, { offset: 80, line: 100 });
  });
  it('extends both ends of a row at unequal widths; holds to 9 screen px and releases outside the row', () => {
    const moving: Box = [0, 0, 20, 20],
      peers: Box[] = [
        [10, 0, 30, 20],
        [80, 0, 50, 20],
      ];
    const first = snapMove(moving, [173, 0], peers, 2);
    assert.deepEqual(first.snap.x, {
      offset: 170,
      cross: 10,
      gaps: [
        [40, 80],
        [130, 170],
      ],
    });
    assert.equal(snapMove(moving, [174.5, 0], peers, 2, first.snap).delta[0], 170);
    assert.equal(snapMove(moving, [175, 0], peers, 2, first.snap).delta[0], 175);
    assert.equal(snapMove(moving, [172, 100], peers, 2, first.snap).delta[0], 172);
    assert.equal(snapMove(moving, [-48, 0], peers, 2).delta[0], -50);
    assert.equal(
      snapMove(
        moving,
        [0, 174],
        [
          [0, 10, 20, 30],
          [0, 80, 20, 50],
        ],
        1
      ).delta[1],
      170
    );
    assert.equal(
      snapMove(
        moving,
        [172, 0],
        [
          [10, 100, 30, 20],
          [80, 0, 50, 20],
        ],
        1
      ).delta[0],
      172
    );
  });
});

describe('selection layout', () => {
  it('distributes rotated bounds by equal free space without changing the endpoints or the other axis', () => {
    const original = page(
      rect('e_a', [0, 0, 20, 80]),
      { kind: 'ellipse', id: 'e_b', box: [65, 99, 20, 40], rotation: 90 },
      rect('e_c', [300, 200, 50, 50]),
      wire('e_a', 'e_b')
    );
    const copy = structuredClone(original);
    const x = new PageIndex(apply(original, distributeX));
    assert.deepEqual(original, copy);
    assert.deepEqual(x.boxes.get('e_b'), [140, 109, 40, 20]);
    assert.equal(x.byId.get('e_a'), original.elements[0]);
    assert.equal(x.byId.get('e_c'), original.elements[2]);
    assert.equal(x.byId.get('e_a_e_b'), original.elements[3]);
    assert.deepEqual(new PageIndex(apply(original, distributeY)).boxes.get('e_b'), [55, 130, 40, 20]);
    assert.throws(() => apply(page(rect('e_a'), rect('e_b'), wire('e_a', 'e_b')), distributeX), /3つ/);
    noOverlap(page(rect('e_a'), rect('e_b'), rect('e_c')), distributeX);
  });
  it('keeps selected containers rigid, ignores blocked trees and translates an internal link once', () => {
    const link = wire('e_a', 'e_b');
    link.via = [[200, 30]];
    const external = wire('e_b', 'e_c');
    external.via = [[290, 40]];
    const original = page(
      { ...rect('e_a', [110, 0, 70, 60]), parentId: 'e_group' },
      { id: 'e_group', kind: 'group', box: [100, -10, 190, 100] },
      { ...rect('e_b', [220, 0, 60, 60]), parentId: 'e_group' },
      {
        id: 'e_pen',
        kind: 'pen',
        parentId: 'e_group',
        points: [
          [120, 70],
          [180, 70],
        ],
      },
      rect('e_c', [10, 120, 130, 60]),
      link,
      external,
      { id: 'e_frame', kind: 'frame', box: [-600, -30, 150, 120] },
      { ...rect('e_lock', [-580, 0, 80, 40]), parentId: 'e_frame', locked: true },
      { ...rect('e_hide', [-200, 0, 80, 40]), hidden: true }
    );
    const index = new PageIndex(original);
    const result = align(index, [...index.byId.keys()], 0, 0);
    const next = new PageIndex(result);
    assert.deepEqual(next.boxes.get('e_a'), [20, 0, 70, 60]);
    assert.deepEqual(next.boxes.get('e_pen'), [30, 70, 60, 1]);
    assert.deepEqual(next.byId.get(link.id), { ...link, via: [[110, 30]] });
    assert.equal(next.byId.get(external.id), external);
    assert.deepEqual(next.paths.get(external.id)?.[0], [190, 30]);
    for (const id of ['e_frame', 'e_lock', 'e_hide']) assert.equal(next.byId.get(id), index.byId.get(id));
    const horizontal = new PageIndex(apply(original, flowRight));
    assert.ok(horizontal.boxes.get('e_group')![0] < horizontal.boxes.get('e_c')![0]);
  });
  it('layers branches and joins by direction, including duplicate edges, cycles, and disconnected components', () => {
    const original = page(
      rect('e_d'),
      rect('e_b', [500, -40, 60, 140]),
      rect('e_c'),
      rect('e_a'),
      rect('e_single'),
      wire('e_a', 'e_b'),
      wire('e_a', 'e_c'),
      wire('e_b', 'e_d'),
      wire('e_c', 'e_d'),
      wire('e_a', 'e_d'),
      { ...wire('e_a', 'e_b'), id: 'e_duplicate' },
      wire('e_b', 'e_b')
    );
    for (const [axis, plan] of [flowRight, flowDown].entries()) {
      const next = noOverlap(original, plan);
      const pos = (id: string) => next.boxes.get(id)![axis];
      assert.ok(pos('e_a') < pos('e_b') && pos('e_b') === pos('e_c') && pos('e_d') > pos('e_c'));
    }
    original.elements.push(wire('e_d', 'e_a'));
    for (const plan of [flowRight, flowDown, mindMap]) noOverlap(original, plan);
    noOverlap(diagramFromTemplate('seats').pages[0], layoutGrid);
    noOverlap(diagramFromTemplate('wireframe').pages[0], layoutGrid);
    noOverlap(diagramFromTemplate('ideas').pages[0], flowRight);
  });
  it('preserves the mind-map root, balances branches and keeps descendants on their parent side', () => {
    const original = page(
      rect('e_r', [600, 100, 140, 80]),
      rect('e_b'),
      rect('e_c'),
      rect('e_d'),
      rect('e_e'),
      rect('e_f'),
      rect('e_g'),
      wire('e_r', 'e_b'),
      wire('e_r', 'e_c'),
      wire('e_r', 'e_d'),
      wire('e_b', 'e_e'),
      wire('e_b', 'e_f'),
      wire('e_c', 'e_g')
    );
    const next = noOverlap(original, mindMap);
    assert.equal(next.byId.get('e_r'), original.elements[0]);
    const x = (id: string) => next.boxes.get(id)![0];
    assert.ok(x('e_b') > x('e_r') && x('e_e') > x('e_b') && x('e_f') > x('e_b'));
    assert.ok(x('e_c') < x('e_r') && x('e_g') < x('e_c'));
    assert.throws(() => apply(page(rect('e_a'), rect('e_b')), mindMap), /コネクタ/);
  });
  it('keeps port identities through rotation, layout, grouping and copying (A03)', () => {
    const original = page(rect('e_a'), rect('e_b'), wire('e_a', 'e_b'));
    const rotated = editPage(original, transform(new PageIndex(original), ['e_a'], [0, 0, 80, 40], [140, 100, 80, 40], 90));
    const layout = apply(rotated, flowRight);
    const grouped = makeGroup(new PageIndex(layout), ['e_a', 'e_b'])!;
    const copies = copySelection(grouped.page, grouped.selected, [400, 30]);
    const copy = copies.find((s) => s.kind === 'connector')!;
    assert.ok('id' in copy.from && 'id' in copy.to);
    const clonedIds = new Set(copies.map((s) => s.id));
    assert.ok(clonedIds.has(copy.from.id) && clonedIds.has(copy.to.id));
    const source = layout.elements[2];
    assert.equal(source.kind, 'connector');
    const combined = editPage(grouped.page, copies);
    for (const end of ['from', 'to'] as const) {
      const [x, y] = resolveEnd(source[end], combined);
      assert.deepEqual(resolveEnd(copy[end], combined), [x + 400, y + 30]);
    }
    assert.ok(isScene({ schema: 1, pages: [combined] }));
  });
  it('handles ten thousand connected nodes without recursive traversal', () => {
    const elements: Shape[] = [];
    for (let i = 0; i < 10000; i++) {
      elements.push(rect('e_' + i));
      if (i) elements.push(wire('e_' + (i - 1), 'e_' + i));
    }
    const result = apply(page(...elements), mindMap);
    const last = result.elements.at(-2)!;
    assert.equal(last.kind, 'rect');
    assert.deepEqual(last.box, [9999 * 160, 0, 80, 40]);
  });
});
