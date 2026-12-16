import { expect, test } from 'bun:test';
import { buildDiagramIcons } from '../../scripts/diagram-icons.ts';
import { isScene, parseScene, type Scene } from '../../spec/diagrams/scene.ts';
import { newRoomDocument, readRoomScene, writeRoomScene } from '../../spec/diagrams/collaboration.ts';
import { architectureIcon, iconPresets, iconSearchMatcher } from '../../src/diagrams/icon-presets.ts';
import { iconPlacement } from '../../src/diagrams/editor-commands.ts';
import { overlaps, PageIndex } from '../../src/diagrams/editor-geometry.ts';
import { copySelection } from '../../spec/diagrams/commands.ts';

function scene(icon: string): Scene {
  return {
    schema: 1,
    pages: [{ id: 'p_1', name: 'Architecture', elements: [{ id: 'e_1', kind: 'rect', box: [1, 2, 100, 80], text: 'サービス', icon }] }],
  };
}

test('offline icon names resolve uniquely across the four bundled fonts, including Japanese and service aliases', () => {
  const rows = buildDiagramIcons();
  const ids = new Set(rows.map(([id]) => id));
  expect(ids.size).toBe(rows.length);
  expect(new Set(rows.map(([id, glyph]) => id.split(':')[0] + glyph)).size).toBe(rows.length);
  expect(rows.find(([id]) => id === 'tabler:auth-2fa')?.[3]).toBe('2fa');
  expect([...new Set(rows.map(([id]) => id.split(':')[0]))].sort()).toEqual(['bi', 'mdi', 'simple', 'tabler']);
  expect(rows.every(([id, glyph]) => Array.from(glyph).length === 1 && /^[a-z]+:[a-z0-9][a-z0-9_-]{0,90}$/.test(id))).toBe(true);
  for (const [key] of iconPresets) expect(ids.has(key)).toBe(true);
  expect(architectureIcon('Amazon ECS on Fargate')?.key).toBe('tabler:packages');
  expect(architectureIcon('ＡＬＢ')?.key).toBe('tabler:load-balancer');
  expect(architectureIcon('AWS Lambda')?.key).toBe('mdi:lambda');
  expect(architectureIcon('在庫データベース')?.key).toBe('tabler:database');
  expect(architectureIcon('Web browser')?.key).toBe('tabler:browser');
  expect(architectureIcon('Amazon CloudFront')?.key).toBe('mdi:earth');
  expect(architectureIcon('Google Cloud')?.key).toBe('simple:googlecloud');
  expect(architectureIcon('Docker Container')?.key).toBe('simple:docker');
  expect(architectureIcon('Dockerコンテナ')?.key).toBe('simple:docker');
  expect(architectureIcon('本人確認')?.key).toBe('mdi:clipboard-check-outline');
  expect(architectureIcon('法人')).toBeUndefined();
  expect(architectureIcon('Amazon Elastic Container Service')?.key).toBe('tabler:packages');
  expect(architectureIcon('Mobile Service')?.key).toBe('tabler:device-mobile');
  expect(architectureIcon('specs')).toBeUndefined();
  expect(iconSearchMatcher('ＤＢ')('rds db')).toBe(true);
  expect(iconSearchMatcher('ECS')('simple:purgecss')).toBe(false);
  expect(iconSearchMatcher('データベース')('bi:database-fill')).toBe(true);
});

test('icons survive scene imports, duplication, room edits and removal without overwriting the caption', () => {
  const original = parseScene(JSON.stringify(scene('mdi:database')));
  expect(copySelection(original.pages[0], ['e_1'])[0]).toMatchObject({ icon: 'mdi:database', text: 'サービス' });
  const room = newRoomDocument(original);
  expect(readRoomScene(room)).toEqual(original);
  const changed = scene('tabler:load-balancer');
  writeRoomScene(room, changed);
  expect(readRoomScene(room)).toEqual(changed);
  const shape = changed.pages[0].elements[0];
  if (shape.kind === 'rect') delete shape.icon;
  writeRoomScene(room, changed);
  expect(readRoomScene(room)).toEqual(changed);
  room.destroy();
  for (const value of ['https://example.com/file', 'mdi:<svg>', 'mdi:../path', 'x:database', 'mdi:' + 'x'.repeat(150)]) {
    expect(isScene(scene(value))).toBe(false);
  }
});

test('inserting a new icon avoids existing shapes and previously inserted icons', () => {
  const page = scene('mdi:database').pages[0];
  const index = new PageIndex(page);
  const first = iconPlacement(index, [51, 42], 'Docker');
  expect(overlaps(first, index.boxes.get('e_1')!)).toBe(false);
  page.elements.push({ id: 'e_2', kind: 'rect', icon: 'simple:docker', box: first });
  const second = iconPlacement(new PageIndex(page), [51, 42], 'Chrome');
  expect(overlaps(first, second)).toBe(false);
  expect(overlaps(second, index.boxes.get('e_1')!)).toBe(false);
});
