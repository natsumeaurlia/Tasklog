import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import * as v from 'valibot';
import { containsBounds, parseAnchorTarget, resolveAnchor, type AnchorTarget } from '../../spec/diagrams/anchor.ts';
import {
  applyCommand,
  copyScene,
  copySelection,
  duplicateDiagram,
  moveSelection,
  removeSelection,
  SceneHistory,
  type EditCommand,
} from '../../spec/diagrams/commands.ts';
import {
  connectorIndex,
  GeometryGrid,
  isSelectable,
  linkLabel,
  measurePage,
  pageBounds,
  portPoint,
  resolveEnd,
  RouteGenerations,
  routeConnector,
  screenToWorld,
  shapeBounds,
  worldToScreen,
} from '../../spec/diagrams/geometry.ts';
import {
  createBlankScene,
  createId,
  DEFAULT_STYLE,
  isScene,
  MAX_PAGE_ELEMENTS,
  MAX_PAGES,
  MAX_SCENE_BYTES,
  parseScene,
  sceneSchema,
  UnsupportedSceneVersionError,
  type BoxShape,
  type Connector,
  type Page,
  type Point,
  type Scene,
  type Shape,
} from '../../spec/diagrams/scene.ts';

const left: BoxShape = { id: 'e_1', kind: 'rect', box: [0, 0, 160, 80], text: '申込', style: { fill: '#e0f2fe' } };
const right: BoxShape = { id: 'e_2', kind: 'rect', box: [320, 0, 160, 80], text: '確認' };
const line: Connector = {
  id: 'e_3',
  kind: 'connector',
  from: { id: left.id, port: 'right' },
  to: { id: right.id, port: 'left' },
  route: 'orthogonal',
  via: [],
};
const page: Page = { id: 'p_1', name: '受付', elements: [left, right, line] };
const fixture: Scene = { schema: 1, pages: [page] };
const second: Page = { id: 'p_2', name: '次', elements: [] };
const group: BoxShape = { id: 'e_group', kind: 'group', box: [-10, -10, 500, 100] };
const child: BoxShape = { ...left, parentId: group.id };
const grouped: Page = { ...page, elements: [group, child, { ...right, parentId: group.id }, { ...line, via: [[210, 90]] }] };

function inputOf(...elements: unknown[]) {
  return { schema: 1, pages: [{ ...page, elements }] };
}

function edit(upsert: Shape[], remove: string[] = [], order?: string[]): EditCommand {
  return { id: createId('c'), pageId: page.id, upsert, remove, order };
}

describe('shared scene contract', () => {
  test('round trips the two-node Japanese fixture without baking view state or defaults into the source', () => {
    expect(parseScene(JSON.stringify(fixture))).toStrictEqual(fixture);
    expect(v.parse(sceneSchema, fixture)).toStrictEqual(fixture);
    expect(isScene(fixture)).toBe(true);
    expect(DEFAULT_STYLE).toEqual({
      fill: 'transparent',
      stroke: '#334155',
      width: 2,
      fontSize: 16,
      align: 'center',
      cornerRadius: 0,
      startArrow: 'none',
      endArrow: 'open',
      startFill: true,
      endFill: true,
    });
    const blank = createBlankScene();
    expect(blank.pages[0].id).toMatch(/^p_[0-9a-f-]{36}$/);
    expect(createBlankScene().pages[0].id).not.toBe(blank.pages[0].id);
    expect(parseScene(blank)).toStrictEqual(blank);
    expect(pageBounds(page)).toEqual([-40, -40, 560, 160]);
  });

  test('rejects invalid corner radii, arrow shapes and fill flags', () => {
    for (const style of [{ cornerRadius: -1 }, { cornerRadius: Infinity }, { endArrow: 'unknown' }, { startFill: '1' }, { endFill: 0 }]) {
      expect(isScene(inputOf(left, right, { ...line, style }))).toBe(false);
    }
  });

  test('future versions are never normalized down to a writable scene', () => {
    expect(() => parseScene({ ...fixture, schema: 2 })).toThrow(UnsupportedSceneVersionError);
    expect(isScene({ ...fixture, zoom: 1 })).toBe(false);
    expect(isScene({ ...fixture, pages: [] })).toBe(false);
    expect(isScene({ ...fixture, pages: [page, page] })).toBe(false);
    expect(isScene({ ...fixture, pages: [page, { ...second, elements: [left] }] })).toBe(false);
    expect(
      isScene({
        ...fixture,
        pages: [
          { ...page, elements: [left, line] },
          { ...second, elements: [right] },
        ],
      })
    ).toBe(false);
  });

  test('rejects invalid graph relations, including non-box ports and cyclic or missing parents', () => {
    const pen = { id: right.id, kind: 'pen', points: [[1, 2]] };
    const cycle = [
      { ...group, parentId: left.id },
      { ...child, kind: 'frame' },
    ];
    for (const elements of [[left, left], [child], [child, { ...group, kind: 'rect' }], cycle, [left, pen, line], [left, line]]) {
      const input = inputOf(...elements);
      expect(v.safeParse(sceneSchema, input).success).toBe(false);
      expect(() => parseScene(input)).toThrow();
    }
  });

  test('only finite, positive dimensions, strict tuples, valid styles and asset identifiers are accepted', () => {
    const image = { id: 'e_img', kind: 'image', box: [1, 2, 3, 4], assetId: 'b_1', alt: '会場' };
    expect(isScene(inputOf(image, { ...right, rotation: 45, style: { width: 0, fill: 'transparent', stroke: '#abf8' } }))).toBe(true);
    for (const invalid of [
      { ...left, box: [1, 0, -1, 2] },
      { ...left, box: [0, 1, 2, 0] },
      { ...left, box: [1, 2, 3, 4, 5] },
      { ...left, box: [NaN, 0, 10, 10] },
      { ...left, box: [1e7 + 1, 0, 20, 10] },
      { ...left, rotation: Infinity },
      { ...left, style: { fontSize: 0 } },
      { ...left, style: { width: -1 } },
      { ...left, style: { fill: 'invalid' } },
      { ...left, unknown: 3 },
      { ...image, assetId: 'not an id' },
      { id: 'e_pen', kind: 'pen', points: [] },
    ])
      expect(isScene(inputOf(invalid))).toBe(false);
  });

  test('enforces page, element and UTF-8 limits and validates deep parent chains iteratively', () => {
    const pages = Array.from({ length: MAX_PAGES }, (_, i) => ({ ...second, id: 'p_' + i }));
    expect(isScene({ schema: 1, pages })).toBe(true);
    expect(isScene({ schema: 1, pages: [...pages, { ...second, id: 'p_over' }] })).toBe(false);
    const elements = Array.from({ length: MAX_PAGE_ELEMENTS }, (_, i) => ({
      ...group,
      id: 'e_g' + i,
      ...(i + 1 < MAX_PAGE_ELEMENTS ? { parentId: 'e_g' + (i + 1) } : {}),
    }));
    expect(isScene(inputOf(...elements))).toBe(true);
    expect(isScene(inputOf(...elements, left))).toBe(false);
    const large = '図'.repeat(Math.ceil(MAX_SCENE_BYTES / 3));
    expect(() => parseScene(inputOf({ ...left, text: large }))).toThrow();
    expect(() => parseScene(large)).toThrow(RangeError);
  });
});

describe('geometry, port routing and anchors', () => {
  test('round trips world coordinates to within 0.01 CSS px for the full zoom range', () => {
    const distance = fc.integer({ min: -10_000_000, max: 10_000_000 });
    const point = fc.tuple(distance, distance);
    fc.assert(
      fc.property(point, point, fc.integer({ min: 5, max: 3200 }), (world, pan, percent) => {
        const zoom = percent / 100;
        const [x, y] = screenToWorld(worldToScreen(world, zoom, pan), zoom, pan);
        return Math.hypot(world[0] - x, world[1] - y) < 0.01;
      }),
      { seed: 42, numRuns: 500 }
    );
    expect(() => screenToWorld([1, 2], 0, [0, 0])).toThrow(RangeError);
  });

  test('ports and anchors track translation and clockwise rotation around the center', () => {
    const rotated: BoxShape = { ...left, box: [10, 20, 160, 80], rotation: 90 };
    const revision: Scene = { ...fixture, pages: [{ ...page, elements: [rotated, right, line] }] };
    expect(portPoint(rotated, 'right')).toEqual([90, 140]);
    expect(shapeBounds(rotated)).toEqual([50, -20, 80, 160]);
    expect(resolveEnd(line.from, revision.pages[0])).toEqual([90, 140]);
    expect(connectorIndex(page).get(left.id)).toEqual(new Set([line.id]));
    const target = parseAnchorTarget({ kind: 'element', pageId: page.id, elementId: left.id }, fixture);
    expect(resolveAnchor(fixture, target)?.bounds).toEqual(left.box);
    expect(resolveAnchor(revision, target)?.bounds).toEqual(shapeBounds(rotated));
    const removed = applyCommand(revision, removeSelection(revision.pages[0], [left.id]));
    expect(resolveAnchor(removed, target)).toBeNull();
    expect(() => parseAnchorTarget(target, removed)).toThrow();
    expect(resolveAnchor(fixture, target)?.bounds).toEqual(left.box);
  });

  test('regions retain world bounds and must refer to the intended page', () => {
    const region: AnchorTarget = { kind: 'region', pageId: page.id, bounds: [0, 0, 80, 40] };
    expect(containsBounds(pageBounds(page), region.bounds)).toBe(true);
    expect(containsBounds(left.box, right.box)).toBe(false);
    expect(resolveAnchor(fixture, parseAnchorTarget(region, fixture))?.bounds).toEqual(region.bounds);
    expect(() => parseAnchorTarget({ ...region, pageId: second.id }, fixture)).toThrow();
    expect(() => parseAnchorTarget({ ...region, bounds: [0, 0, 0, 0] })).toThrow();
    const border: AnchorTarget = { ...region, bounds: [10_000_060, 0, 10, 10] };
    expect(parseAnchorTarget(border)).toEqual(border);
    expect(containsBounds([9_999_940, -40, 160, 160], [10_000_060, 0, 10, 10])).toBe(true);
    expect(() => parseAnchorTarget({ ...region, bounds: [50_000_001, 0, 10, 10] })).toThrow();
    expect(() =>
      parseAnchorTarget({ kind: 'element', elementId: left.id, pageId: second.id }, { ...fixture, pages: [page, second] })
    ).toThrow();
    expect(resolveAnchor(fixture, { kind: 'whole' })).toEqual({ pageId: page.id, bounds: pageBounds(page) });
  });

  test('orthogonal paths clear obstacles by eight units and keep explicit waypoints', () => {
    const obstacle: BoxShape = { id: 'e_wall', kind: 'rect', box: [220, 0, 40, 80] };
    const blocked = { ...page, elements: [...page.elements, obstacle] };
    const route = routeConnector(line, blocked);
    expect(route.needsReview).toBe(false);
    expect(route.points[0]).toEqual([160, 40]);
    expect(route.points.at(-1)).toEqual([320, 40]);
    expect(route.points.some(([, y]) => y <= -8 || y >= 88)).toBe(true);
    for (let i = 1; i < route.points.length; i++) {
      const [a, b] = route.points[i - 1],
        [x, y] = route.points[i];
      expect(a === x || b === y).toBe(true);
      expect(Math.max(a, x) <= 212 || Math.min(a, x) >= 268 || Math.max(b, y) <= -8 || Math.min(b, y) >= 88).toBe(true);
    }
    const via: Point[] = [
      [208, -40],
      [280, -40],
    ];
    for (const route of ['straight', 'orthogonal', 'curve'] as const) {
      const result = routeConnector({ ...line, via, route }, blocked);
      expect(result.needsReview).toBe(false);
      for (const p of via) expect(result.points).toContainEqual(p);
    }
    const impossible = routeConnector({ ...line, via: [[240, 40]] }, blocked);
    expect(impossible).toEqual({
      points: [
        [160, 40],
        [240, 40],
        [320, 40],
      ],
      needsReview: true,
    });
    expect(routeConnector(line, blocked, false)).toEqual({
      points: [
        [160, 40],
        [320, 40],
      ],
      needsReview: false,
    });
  });

  test('flags blocked port segments including the final segment, and ignores inherited hidden obstacles', () => {
    for (const x of [158, 320]) {
      const wall: BoxShape = { id: 'e_wall', kind: 'rect', box: [x, 35, 2, 10] };
      const blocked = { ...page, elements: [...page.elements, wall] };
      expect(routeConnector(line, blocked).needsReview).toBe(true);
      expect(measurePage(blocked).needsReview.has(line.id)).toBe(true);
      const invisible = { ...page, elements: [...page.elements, { ...group, hidden: true }, { ...wall, parentId: group.id }] };
      expect(routeConnector(line, invisible).needsReview).toBe(false);
      expect(measurePage(invisible).needsReview.has(line.id)).toBe(false);
    }
  });

  test('short connector labels leave room for arrowheads without moving a manually positioned label', () => {
    const link: Connector = { ...line, text: 'いいえ', style: { endArrow: 'block' } };
    const horizontal: Point[] = [
      [0, 0],
      [70, 0],
    ];
    const [, y, , h] = linkLabel(link, horizontal);
    expect(y + h).toBeLessThan(0);
    expect(linkLabel({ ...link, labelAt: 0.5 }, horizontal)[1]).toBe(-h / 2);
    expect(linkLabel({ ...link, style: { endArrow: 'none' } }, horizontal)[1]).toBe(-h / 2);
    expect(
      linkLabel({ ...link, style: { startArrow: 'block', endArrow: 'none' } }, [
        [0, 0],
        [0, 40],
      ])[0]
    ).toBeGreaterThan(0);
  });

  test('visible manifests share routed bounds with the editor, including labels and inherited visibility', () => {
    const wall: Shape = { id: 'e_wall', kind: 'rect', box: [220, 0, 40, 80] };
    const label = { ...line, text: '確認後に送信' };
    const distant = Array.from({ length: 100 }, (_, i): Shape => ({ ...left, id: 'e_far' + i, box: [800 + i * 100, 1000, 80, 80] }));
    const local: Page = { ...page, elements: [left, right, wall, label, ...distant] };
    const measured = measurePage(local);
    const path = measured.paths.get(label.id)!;
    expect(measured.needsReview.size).toBe(0);
    expect(path.some(([, y]) => y <= -8 || y >= 88)).toBe(true);
    expect(containsBounds(measured.boxes.get(label.id)!, linkLabel(label, path))).toBe(true);
    expect(measured.elements[3].bounds).toEqual(measured.boxes.get(label.id)!);
    const target: AnchorTarget = { kind: 'element', pageId: page.id, elementId: label.id };
    expect(resolveAnchor({ schema: 1, pages: [local] }, target)?.bounds).toEqual(measured.boxes.get(label.id));
    const hidden: Page = { ...page, elements: [child, { ...group, hidden: true, locked: true }, right] };
    const reduced = measurePage(hidden);
    expect(reduced.hidden.has(child.id)).toBe(true);
    expect(reduced.locked.has(child.id)).toBe(true);
    expect(reduced.elements).toEqual([{ id: right.id, bounds: right.box }]);
    expect(reduced.worldBounds).toEqual([280, -40, 240, 160]);
    expect(resolveAnchor({ schema: 1, pages: [hidden] }, { ...target, elementId: child.id })).toBeNull();
  });

  test('spatial queries preserve stacking order, deduplicate cells and retain large objects', () => {
    const grid = new GeometryGrid();
    grid.add([-1e6, -1e6, 2e6, 2e6], 2);
    grid.add([0, 0, 800, 800], 0);
    grid.add([400, 0, 40, 50], 1);
    expect(grid.query([0, 0, 800, 800], page.elements)).toEqual(page.elements);
    expect(grid.query([0, 0, 2, 2], page.elements)).toEqual([left, line]);
    expect(grid.query([-1e7, -1e7, 2e7, 2e7], page.elements)).toEqual(page.elements);
  });

  test('a 294-bucket viewport is selective without expanding route or object indexing limits', () => {
    const grid = new GeometryGrid();
    const viewport: [number, number, number, number] = [-640, -640, 7680, 4880];
    grid.add(viewport, 2);
    grid.add([20_000, 0, 160, 80], 1);
    grid.add([0, 0, 800, 800], 0);
    expect(grid.query(viewport, page.elements)).toEqual([left, line]);
    expect(grid.query([1e6, 1e6, 10, 10], page.elements)).toEqual([line]);
    expect([...grid.candidates(viewport, page.elements)]).toEqual([0, 1, 2]);
    const all = grid.query([-1e7, -1e7, 2e7, 2e7], page.elements);
    expect(all).toEqual(page.elements);
    expect(all).not.toBe(page.elements);
  });

  test('a dense corridor is explicitly flagged for review without dropping the endpoints', () => {
    const walls = Array.from({ length: 50 }, (_, i): Shape => ({ ...left, id: 'e_dense_' + i, box: [180 + i, 20, 20, 20] }));
    const measured = measurePage({ ...page, elements: [...page.elements, ...walls] });
    expect(measured.needsReview.has(line.id)).toBe(true);
    expect(measured.paths.get(line.id)).toEqual([
      [160, 40],
      [320, 40],
    ]);
  });

  test('stale asynchronous routes cannot replace newer or invalidated routes', async () => {
    const generations = new RouteGenerations();
    const route = routeConnector(line, page);
    const old = generations.calculate(line.id, async () => route);
    const current = generations.calculate(line.id, async () => route);
    expect(await old).toBeUndefined();
    expect(await current).toEqual(route);
    const stale = generations.calculate(line.id, async () => route);
    generations.invalidate();
    expect(await stale).toBeUndefined();
  });
});

describe('edits, copies and bounded history', () => {
  test('a selected parent and child move only once, including internal line waypoints', () => {
    const moved = moveSelection(grouped, [group.id, left.id], [12, -4]);
    expect(moved[1]).toMatchObject({ box: [12, -4, 160, 80] });
    expect(moved[3]).toMatchObject({ via: [[222, 86]], from: line.from });
    expect(child.box).toEqual([0, 0, 160, 80]);
    expect(isSelectable(child, new Map([[group.id, { ...group, locked: true }]]))).toBe(false);
    const pen: Shape = {
      kind: 'pen',
      id: 'e_pen',
      points: [
        [2, 4],
        [3, 6],
      ],
    };
    const free: Connector = { ...line, to: { point: [20, 40] } };
    const movedFree = moveSelection({ ...page, elements: [left, pen, free] }, [pen.id, line.id], [10, 10]);
    expect(movedFree).toEqual([
      {
        ...pen,
        points: [
          [12, 14],
          [13, 16],
        ],
      },
      { ...free, to: { point: [30, 50] } },
    ]);
  });

  test('selection copies preserve internal bindings and freeze outside references', () => {
    const clones = copySelection(grouped, [group.id, child.id], [20, 10]);
    expect(clones).toHaveLength(4);
    expect(clones[1]).toMatchObject({ parentId: clones[0].id, box: [20, 10, 160, 80] });
    expect(clones[3]).toMatchObject({ from: { id: clones[1].id }, to: { id: clones[2].id }, via: [[230, 100]] });
    expect(isScene(inputOf(...grouped.elements, ...clones))).toBe(true);
    const subset = copySelection(grouped, [left.id, line.id], [30, 40]);
    expect(subset[0].parentId).toBeUndefined();
    expect(subset[1]).toMatchObject({ from: { id: subset[0].id }, to: { point: [350, 80] } });
    expect(isScene(inputOf(...subset))).toBe(true);
  });

  test('whole copies reissue all diagram, page, element and anchor ids without mutating original assets', () => {
    const image: Shape = { id: 'e_image', kind: 'image', assetId: 'b_1', box: [1, 2, 3, 4], alt: '資料' };
    const original: Scene = { schema: 1, pages: [grouped, { ...second, elements: [image] }] };
    const anchor: AnchorTarget = { kind: 'element', pageId: second.id, elementId: image.id };
    const result = duplicateDiagram(original, new Map([['a_original', anchor]]));
    expect(result.id).toStartWith('d_');
    expect(result.scene.pages[1].id).not.toBe(second.id);
    expect(result.scene.pages[1].elements[0]).toMatchObject({ assetId: image.assetId });
    expect(result.anchors.get(result.ids.get('a_original')!)).toEqual({
      kind: 'element',
      pageId: result.scene.pages[1].id,
      elementId: result.scene.pages[1].elements[0].id,
    });
    expect(anchor.pageId).toBe(second.id);
    expect(isScene(result.scene)).toBe(true);
    expect(isScene(copyScene(result.scene))).toBe(true);
  });

  test('deletion preserves dangling ports, and undo restores both endpoints and z-order', () => {
    const history = new SceneHistory(fixture);
    const deleted = history.commit(removeSelection(page, [left.id]));
    expect(deleted.pages[0].elements).toEqual([right, { ...line, from: { point: [160, 40] } }]);
    expect(history.undo()).toEqual(fixture);
    expect(history.redo()).toEqual(deleted);
    expect(() => history.commit(edit([left]))).toThrow();
    expect(history.current).toEqual(deleted);
    expect(removeSelection(grouped, [group.id]).remove).toEqual(grouped.elements.map((s) => s.id));
  });

  test('history evicts only the oldest command and keeps the two remaining redos in order', () => {
    const history = new SceneHistory(fixture, 2);
    const states = [10, 20, 30].map((dx) => history.commit(edit(moveSelection(page, [left.id], [dx, 0]))));
    expect(history.undo()).toEqual(states[1]);
    expect(history.undo()).toEqual(states[0]);
    expect(history.canUndo).toBe(false);
    expect(history.undo()).toEqual(states[0]);
    expect(history.redo()).toEqual(states[1]);
    expect(history.redo()).toEqual(states[2]);
    expect(history.canRedo).toBe(false);
  });

  test('a gesture is one reversible command, and a divergent edit clears redo', () => {
    const history = new SceneHistory(fixture, 2);
    const moved = history.commit(edit(moveSelection(page, [left.id], [40, 10])));
    expect(resolveEnd(line.from, moved.pages[0])).toEqual([200, 50]);
    expect(history.undo()).toEqual(fixture);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(true);
    history.commit(edit([group], [], [line.id, group.id, left.id, right.id]));
    expect(history.canRedo).toBe(false);
    expect(history.undo()).toEqual(fixture);
    const ordered = history.redo();
    expect(ordered.pages[0].elements.map((s) => s.id)).toEqual([line.id, group.id, left.id, right.id]);
  });

  test('invalid edits are rejected atomically', () => {
    const history = new SceneHistory(fixture);
    for (const command of [
      edit([right, right]),
      edit([left], [left.id]),
      edit([], [right.id]),
      edit([], [], [left.id, left.id, line.id]),
      { ...edit([]), pageId: 'p_absent' },
    ])
      expect(() => history.commit(command)).toThrow();
    expect(history.current).toEqual(fixture);
    expect(history.canUndo).toBe(false);
  });
});
