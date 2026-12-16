import { describe, expect, test } from 'bun:test';
import { copySelection, removeSelection } from '../../spec/diagrams/commands.ts';
import { layoutGrid } from '../../src/diagrams/layout.ts';
import { arrangeSelection, transform } from '../../src/diagrams/editor-commands.ts';
import { PageIndex } from '../../src/diagrams/editor-geometry.ts';
import type { Page, Shape } from '../../spec/diagrams/scene.ts';

const rect = (id: string, box: [number, number, number, number], extra: Partial<Shape> = {}) =>
  ({ id, kind: 'rect', box, ...extra }) as Shape;

function page(elements: Shape[]): Page {
  return { id: 'p_review', name: 'review', elements };
}

describe('diagram editor review regressions', () => {
  test('transform never changes locked descendants after selection expansion', () => {
    const group = rect('e_group', [0, 0, 100, 100], { kind: 'group' });
    const locked = rect('e_locked', [10, 10, 20, 20], { parentId: 'e_group', locked: true });
    const free = rect('e_free', [40, 10, 20, 20], { parentId: 'e_group' });
    const index = new PageIndex(page([group, locked, free]));
    const changes = transform(index, ['e_group'], [0, 0, 100, 100], [0, 0, 200, 200]);
    expect(changes.map((s) => s.id)).toEqual(['e_group', 'e_free']);
    expect(changes.find((s) => s.id === 'e_locked')).toBeUndefined();
  });

  test('detaches ports at a valid point after copying or removing a shape near the coordinate limit', () => {
    const link: Shape = {
      id: 'e_link',
      kind: 'connector',
      route: 'straight',
      from: { id: 'e_right', port: 'right' },
      to: { point: [0, 30] },
      via: [],
    };
    const source = page([rect('e_right', [9999990, 0, 20, 20]), link]);
    expect(removeSelection(source, ['e_right']).upsert[0]).toMatchObject({ from: { point: [10000000, 10] } });
    expect(copySelection(source, ['e_link'])[0]).toMatchObject({ from: { point: [10000000, 26] }, to: { point: [16, 46] } });
    expect(copySelection(source, ['e_link'], [-40, 0])[0]).toMatchObject({ from: { point: [9999970, 10] } });
  });

  test('scales children and waypoints along the axes of a rotated frame', () => {
    const frame = rect('e_f', [0, 0, 100, 100], { kind: 'frame', rotation: 90 });
    const child = rect('e_a', [45, 20, 10, 10], { parentId: 'e_f' });
    const line: Shape = {
      id: 'e_line',
      kind: 'connector',
      route: 'straight',
      parentId: 'e_f',
      from: { point: [0, 0] },
      to: { point: [20, 20] },
      via: [[50, 25]],
    };
    const scaled = transform(new PageIndex(page([frame, child, line])), ['e_f'], [0, 0, 100, 100], [-50, 0, 200, 100]);
    expect(scaled[1]).toMatchObject({ box: [45, -10, 10, 20] });
    expect(scaled[2]).toMatchObject({ via: [[50, 0]] });
  });

  test('keeps cross-group waypoints fixed and shifts an entire grid inside the coordinate limit', () => {
    const a = rect('e_a', [9999000, 0, 2000, 100], { kind: 'group' });
    const b = rect('e_b', [9999100, 10, 100, 100]);
    const line: Shape = {
      id: 'e_l',
      kind: 'connector',
      route: 'straight',
      parentId: 'e_a',
      from: { id: 'e_a', port: 'right' },
      to: { id: 'e_b', port: 'left' },
      via: [[9999080, 0]],
    };
    const index = new PageIndex(page([a, b, line]));
    const result = arrangeSelection(index, ['e_a', 'e_b'], layoutGrid);
    expect(result.elements[0]).toMatchObject({ box: [9997968, 0, 2000, 100] });
    expect(result.elements[1]).toMatchObject({ box: [10000000, 0, 100, 100] });
    expect(result.elements[2]).toEqual(line);
    expect(() =>
      arrangeSelection(index, ['e_a', 'e_b'], (items) => {
        items[1].delta = [30000000, 0];
      })
    ).toThrow(/座標/);
  });

  test('selects a one-point pen stroke only within the hit tolerance', () => {
    const pen = { id: 'e_pen', kind: 'pen', points: [[12, 34]] } as Shape;
    const index = new PageIndex(page([pen]));
    expect(index.hit([12, 34], 3)).toBe(pen);
    expect(index.hit([14, 34], 3)).toBe(pen);
    expect(index.hit([19, 34], 3)).toBeUndefined();
  });
});
