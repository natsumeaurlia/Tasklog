import { describe, expect, test } from 'bun:test';
import { transform } from '../../src/diagrams/editor-commands.ts';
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

  test('single point pen remains a valid scene shape for review', () => {
    const pen = { id: 'e_pen', kind: 'pen', points: [[12, 34]] } as Shape;
    expect(new PageIndex(page([pen])).byId.get('e_pen')).toBe(pen);
  });
});
