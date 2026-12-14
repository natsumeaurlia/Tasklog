import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { copySelection, moveSelection } from '../../spec/diagrams/commands.ts';
import { measurePage, portPoint, resolveEnd, screenToWorld } from '../../spec/diagrams/geometry.ts';
import { isScene } from '../../spec/diagrams/scene.ts';
import type { Box, Page, Point, Scene, Shape } from '../../spec/diagrams/scene.ts';
import {
  align,
  duplicatePage,
  editPage,
  insertShape,
  makeGroup,
  noteGrid,
  removeFrom,
  reorder,
  resizeCorner,
  splitGroup,
  transform,
  updatePage,
} from '../../src/diagrams/editor-commands.ts';
import { center, PageIndex, rotate, simplify, snapEnd, snapMove, zoomAt } from '../../src/diagrams/editor-geometry.ts';
import { editorHistory } from '../../src/diagrams/history.ts';

function example(): Page {
  return {
    id: 'p_1',
    name: '受付',
    elements: [
      { id: 'e_1', kind: 'rect', box: [0, 0, 160, 80], text: '申込' },
      { id: 'e_2', kind: 'rect', box: [320, 0, 160, 80], text: '確認' },
      {
        id: 'e_3',
        kind: 'connector',
        route: 'orthogonal',
        from: { id: 'e_1', port: 'right' },
        to: { id: 'e_2', port: 'left' },
        via: [[240, 40]],
      },
    ],
  };
}

function close(a: Point, b: Point) {
  assert.ok(Math.abs(a[0] - b[0]) < 0.001 && Math.abs(a[1] - b[1]) < 0.001);
}

describe('diagram editor geometry', () => {
  it('anchors zoom at the pointer, including both zoom limits', () => {
    const original = { zoom: 2.75, pan: [300, -80] as Point };
    const p: Point = [112, 76];
    for (const z of [0.0001, 0.2, 1, 18, 90]) {
      const next = zoomAt(original, p, z);
      close(screenToWorld(p, next.zoom, next.pan), screenToWorld(p, original.zoom, original.pan));
      assert.ok(next.zoom >= 0.05 && next.zoom <= 32);
    }
  });
  it('snaps to centers and edges in screen space, keeps hysteresis, then releases', () => {
    const moving: Box = [0, 0, 10, 20],
      peers: Box[] = [[100, 50, 10, 20]];
    const first = snapMove(moving, [102, 52], peers, 2);
    assert.deepEqual(first.delta, [100, 50]);
    const held = snapMove(moving, [104, 54], peers, 2, first.snap);
    assert.deepEqual(held.delta, [100, 50]);
    const released = snapMove(moving, [105, 55], peers, 2, held.snap);
    assert.deepEqual(released.delta, [105, 55]);
    assert.equal(
      snapMove(
        [0, 0, 20, 20],
        [77, 0],
        [
          [0, 0, 20, 20],
          [150, 0, 20, 20],
        ],
        1
      ).delta[0],
      75
    );
  });
  it('handles rotated box resizing without moving the opposite corner', () => {
    const before: Box = [20, 32, 180, 40];
    const fixed = rotate([20, 32], center(before), 30);
    const after = resizeCorner(before, 2, [250, 230], 30);
    close(rotate([after[0], after[1]], center(after), 30), fixed);
    close(rotate([after[0] + after[2], after[1] + after[3]], center(after), 30), [250, 230]);
  });
  it('uses front-to-back geometry, nested visibility and locking in the spatial index', () => {
    const page: Page = {
      id: 'p_1',
      name: '選択',
      elements: [
        { kind: 'rect', id: 'e_b', box: [0, 0, 100, 100] },
        { kind: 'ellipse', id: 'e_t', box: [0, 0, 100, 100] },
        { kind: 'group', id: 'e_group', box: [0, 0, 100, 100], locked: true },
        { kind: 'rect', id: 'e_child', parentId: 'e_group', box: [0, 0, 100, 100] },
        { kind: 'frame', id: 'e_hidden', box: [0, 0, 100, 100], hidden: true },
        { kind: 'diamond', id: 'e_d', parentId: 'e_hidden', box: [0, 0, 100, 100] },
        { kind: 'rect', id: 'e_away', box: [900000, -3000000, 100, 100] },
        {
          kind: 'pen',
          id: 'e_pen',
          points: [
            [-1e6, 300],
            [1e6, 300],
          ],
        },
      ],
    };
    const index = new PageIndex(page);
    assert.equal(index.hit([50, 50], 1)?.id, 'e_t');
    assert.equal(index.hit([1, 1], 1)?.id, 'e_b');
    assert.equal(index.hit([350, 300], 1)?.id, 'e_pen');
    assert.equal(index.hit([900005, -2999950], 1)?.id, 'e_away');
    assert.equal(index.hit([40, 150], 2), undefined);
    assert.ok(index.locked.has('e_child'));
    assert.ok(index.hidden.has('e_d'));
    assert.ok(!index.query([0, 0, 120, 120]).some((s) => s.id === 'e_d'));
    const entire = index.query(index.worldBounds);
    assert.deepEqual(
      entire,
      page.elements.filter((s) => !index.hidden.has(s.id))
    );
    assert.notEqual(entire, page.elements);
  });
  it('hits rotated diamonds precisely and selects the nearest rotated port', () => {
    const shape: Shape = { kind: 'diamond', id: 'e_d', box: [0, 0, 160, 40], rotation: 90 };
    const index = new PageIndex({ id: 'p_1', name: 'a', elements: [shape] });
    assert.equal(index.hit([80, 85], 1)?.id, shape.id);
    assert.equal(index.hit([10, 20], 1), undefined);
    assert.deepEqual(snapEnd(shape, [80, 99]), { id: 'e_d', port: 'right' });
    assert.deepEqual(snapEnd(undefined, [17, 23]), { point: [17, 23] });
  });
  it('measures the same visible elements, routes and world bounds as persistence', () => {
    const page = example();
    page.elements.push({ kind: 'rect', id: 'e_obstacle', box: [190, 4, 24, 70] });
    const shape = page.elements[2];
    assert.equal(shape.kind, 'connector');
    shape.text = '日本語の接続ラベル';
    const index = new PageIndex(page),
      measured = measurePage(page);
    assert.deepEqual(index.worldBounds, measured.worldBounds);
    assert.deepEqual(index.boxes, measured.boxes);
    assert.deepEqual(index.paths.get('e_3'), measured.paths.get('e_3'));
    assert.equal(index.hit([240, 40], 1)?.id, 'e_3');
  });
  it('simplifies a pen stroke without losing its endpoints or corners', () => {
    const stroke: Point[] = Array.from({ length: 2048 }, (_, x) => [x, x < 1024 ? 0 : x - 1024]);
    const result = simplify(stroke, 0.1);
    assert.deepEqual(result[0], [0, 0]);
    assert.deepEqual(result.at(-1), [2047, 1023]);
    assert.ok(result.some(([x]) => x === 1024));
    assert.ok(result.length < 16);
  });
});

describe('diagram editor operations', () => {
  it('moves descendants and internal connector points only once, and expands a double-clicked group', () => {
    const grouped = makeGroup(new PageIndex(example()), ['e_1', 'e_2'])!;
    const index = new PageIndex(grouped.page);
    assert.equal(index.hit([80, 20], 2)?.id, grouped.selected[0]);
    assert.equal(index.hit([80, 20], 2, grouped.selected[0])?.id, 'e_1');
    const moved = transform(index, [...grouped.selected, 'e_1'], [0, 0, 480, 80], [25, 15, 480, 80]);
    const rect = moved.find((s) => s.id === 'e_1')!;
    assert.equal(rect.kind, 'rect');
    assert.deepEqual(rect.box, [25, 15, 160, 80]);
    const link = moved.find((s) => s.id === 'e_3')!;
    assert.equal(link.kind, 'connector');
    assert.deepEqual(link.via, [[265, 55]]);
    const copies = copySelection(editPage(grouped.page, moved), grouped.selected);
    const clone = copies.find((s) => s.kind === 'connector')!;
    assert.ok('id' in clone.from && 'id' in clone.to);
    assert.notEqual(clone.from.id, 'e_1');
    assert.ok(copies.some((s) => s.id === ('id' in clone.to ? clone.to.id : '')));
    assert.equal(copies.length, 4);
  });
  it('ungroups without losing children and freezes container endpoints at previous world coordinates', () => {
    const grouped = makeGroup(new PageIndex(example()), ['e_1', 'e_2'])!;
    const group = grouped.page.elements[0];
    grouped.page.elements.push({
      id: 'e_4',
      kind: 'connector',
      from: { id: group.id, port: 'top' },
      to: { point: [0, -80] },
      route: 'straight',
      via: [],
    });
    const split = splitGroup(new PageIndex(grouped.page), group)!;
    assert.deepEqual(split.selected, ['e_1', 'e_2', 'e_3']);
    const wire = split.page.elements.at(-1)!;
    assert.equal(wire.kind, 'connector');
    assert.deepEqual(wire.from, { point: portPoint(group, 'top') });
    assert.ok(isScene({ schema: 1, pages: [split.page] }));
  });
  it('keeps line ends attached on rotation, detached when one endpoint disappears', () => {
    const page = example();
    const index = new PageIndex(page);
    const box = index.boxes.get('e_1')!;
    const rotated = editPage(page, transform(index, ['e_1'], box, box, 90));
    const next = new PageIndex(rotated);
    assert.deepEqual(next.paths.get('e_3')![0], [80, 120]);
    const removed = removeFrom(rotated, ['e_1']);
    const wire = removed.elements.find((s) => s.kind === 'connector')!;
    assert.deepEqual(wire.from, { point: [80, 120] });
    assert.deepEqual(resolveEnd(wire.to, removed), [320, 40]);
    assert.equal(removeFrom(page, ['e_1', 'e_2']).elements.length, 0);
  });
  it('preserves stacking order and page-local relationships when copying, aligning and reordering', () => {
    const page = example();
    page.elements.push({ kind: 'image', id: 'e_img', assetId: 'asset_1', alt: '添付画像', box: [0, 100, 160, 80], locked: true });
    const copy = duplicatePage(page);
    assert.ok(isScene({ schema: 1, pages: [page, copy] }));
    const image = copy.elements.at(-1)!;
    assert.equal(image.kind, 'image');
    assert.equal(image.assetId, 'asset_1');
    assert.equal(image.locked, true);
    const aligned = align(new PageIndex(page), ['e_1', 'e_2'], 0, 0.5);
    const a = aligned.elements[0],
      b = aligned.elements[1];
    assert.ok('box' in a && 'box' in b);
    assert.equal(a.box[0], b.box[0]);
    assert.deepEqual(
      reorder(new PageIndex(page), ['e_2', 'e_1'], true).elements.map((s) => s.id),
      ['e_img', 'e_1', 'e_2', 'e_3']
    );
    assert.equal(page.elements[0].id, 'e_1');
  });
  it('wraps visible elements in a frame and restores children when it is removed', () => {
    const page = example();
    page.elements.push({ kind: 'rect', id: 'e_lock', box: [70, 20, 100, 30], locked: true });
    const frame: Shape = { kind: 'frame', id: 'e_frame', box: [-80, -40, 690, 330] };
    const framed = insertShape(new PageIndex(page), frame);
    assert.equal(framed.elements[0], frame);
    assert.equal(framed.elements[1].parentId, frame.id);
    assert.equal(framed.elements.at(-1)!.parentId, undefined);
    const added = insertShape(new PageIndex(framed), { kind: 'note', id: 'e_n', box: [80, 88, 100, 80] });
    assert.equal(added.elements.at(-1)!.parentId, frame.id);
    const released = splitGroup(new PageIndex(added), frame)!;
    assert.ok(released.page.elements.every((s) => !s.parentId));
  });
  it('imports a TSV selection as notes without interpreting HTML or dropping blank columns', () => {
    const notes = noteGrid('受付\t\t審査\r\n<span>保留</span>\t完了', [32, 48]);
    assert.equal(notes.length, 4);
    const a = notes[1],
      b = notes[2];
    assert.equal(a.kind, 'note');
    assert.equal(b.kind, 'note');
    assert.deepEqual(a.box, [352, 48, 144, 144]);
    assert.equal(b.text, '<span>保留</span>');
    assert.throws(() => noteGrid('a\t'.repeat(501), [0, 0]));
  });
  it('restores one immutable transaction per drag and discards redo after divergent edits', () => {
    const page = example();
    const scene: Scene = { schema: 1, pages: [page] };
    const initial = { scene, pageId: page.id, selected: ['e_1'] };
    const history = editorHistory(2);
    const moved = editPage(page, moveSelection(page, initial.selected, [24, 7]));
    const next = { ...initial, scene: updatePage(scene, moved) };
    history.record(initial);
    assert.equal(history.undo(next), initial);
    assert.equal(history.redo(initial), next);
    assert.equal(history.undo(next), initial);
    history.record(initial);
    assert.equal(history.canRedo, false);
    history.clear();
    assert.equal(history.canUndo, false);
    assert.equal(history.undo(next), undefined);
  });
});
