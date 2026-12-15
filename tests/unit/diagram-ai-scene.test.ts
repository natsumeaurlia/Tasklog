import { expect, test } from 'bun:test';
import * as v from 'valibot';
import { diagramPlanSchema, diagramKinds, type DiagramPlan } from '../../spec/diagrams/ai-plan.ts';
import { isScene, type Connector } from '../../spec/diagrams/scene.ts';
import { linkLabel } from '../../spec/diagrams/geometry.ts';
import { iconBoxes, PageIndex, overlaps } from '../../src/diagrams/editor-geometry.ts';
import { planFromSteps, sceneFromPlan } from '../../src/diagrams/ai-scene.ts';

const tree: DiagramPlan = {
  title: 'チーム構成',
  kind: 'organization',
  nodes: [
    { id: 'a', label: '部長' },
    { id: 'b', label: '商品企画' },
    { id: 'c', label: '開発' },
    { id: 'd', label: '品質管理' },
    { id: 'e', label: '基盤' },
  ],
  edges: [
    { from: 'a', to: 'b' },
    { from: 'a', to: 'c' },
    { from: 'c', to: 'd' },
    { from: 'c', to: 'e' },
  ],
};
for (const kind of diagramKinds) {
  test('generates native, individually editable shapes and attached connectors for ' + kind, () => {
    const plan = { ...tree, kind };
    const scene = sceneFromPlan(plan);
    expect(isScene(scene)).toBe(true);
    const page = scene.pages[0];
    const again = sceneFromPlan(plan).pages[0];
    const index = new PageIndex(page);
    expect(page.elements.length).toBe(tree.nodes.length + tree.edges.length);
    const ids = new Set(again.elements.map((e) => e.id));
    expect(page.id).not.toBe(again.id);
    expect(page.elements.every((e) => !ids.has(e.id))).toBe(true);
    const boxes = page.elements.filter((e) => 'box' in e);
    for (const [i, node] of boxes.entries()) {
      expect(node).toMatchObject({ text: tree.nodes[i].label });
      const [x, y, w, h] = node.box;
      for (const other of boxes.slice(i + 1)) {
        const [a, b, c, d] = other.box;
        expect(x + w < a || a + c < x || y + h < b || b + d < y).toBe(true);
      }
    }
    const lines = page.elements.filter((s): s is Connector => s.kind === 'connector');
    expect(
      lines.every((line) => 'id' in line.from && 'id' in line.to && index.boxes.has(line.from.id) && index.boxes.has(line.to.id))
    ).toBe(true);
    if (kind === 'mindmap') {
      expect(boxes[0].kind).toBe('ellipse');
      expect(lines[0].from).toMatchObject({ port: 'right' });
      expect(lines[1].from).toMatchObject({ port: 'left' });
    }
    if (kind === 'organization') expect(boxes[2].box[1]).toBeGreaterThan(boxes[0].box[1]);
    if (kind === 'architecture') expect(boxes[2].box[0]).toBeGreaterThan(boxes[0].box[0]);
  });
}

test('a decision and a return path are preserved without accepting a cycle as a hierarchy', () => {
  const nodes: DiagramPlan['nodes'] = [
    { id: 'a', label: '申請', shape: 'terminal' },
    { id: 'b', label: '承認？', shape: 'decision' },
    { id: 'c', label: '公開' },
    { id: 'd', label: '修正' },
  ];
  const edges = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c', label: 'はい' },
    { from: 'b', to: 'd', label: 'いいえ' },
    { from: 'd', to: 'a' },
  ];
  const plan = { kind: 'flow', title: '申請フロー', nodes, edges };
  const page = sceneFromPlan(v.parse(diagramPlanSchema, plan)).pages[0];
  expect(page.elements.filter((e) => e.kind === 'diamond')).toHaveLength(1);
  const lines = page.elements.filter((e) => e.kind === 'connector');
  expect(lines[1].text).toBe('はい');
  expect(lines[2].text).toBe('いいえ');
  expect(lines[3].to).toMatchObject({ port: 'right' });
  for (const kind of ['mindmap', 'organization']) {
    expect(v.safeParse(diagramPlanSchema, { ...plan, kind }).success).toBe(false);
    expect(v.safeParse(diagramPlanSchema, { ...tree, kind, edges: [...tree.edges, { from: 'b', to: 'd' }] }).success).toBe(false);
  }
});

test('a space without AI can turn literal steps into a flow within the same model limits', () => {
  const plan = planFromSteps('受付 → 調査\n確認 -> 回答');
  expect(v.safeParse(diagramPlanSchema, plan).success).toBe(true);
  expect(plan.nodes.map((n) => n.label)).toEqual(['受付', '調査', '確認', '回答']);
  expect(plan.edges).toHaveLength(3);
  expect(() => planFromSteps('単独の手順')).toThrow('区切って');
  expect(() => planFromSteps('受付→' + '文'.repeat(49))).toThrow('48文字');
  expect(() => planFromSteps('受付→'.repeat(25))).toThrow('24個');
});

test('a database reply stays clear of the request and notification labels', () => {
  const plan: DiagramPlan = {
    kind: 'architecture',
    title: '予約システム',
    nodes: [
      { id: 'a', label: 'ブラウザ' },
      { id: 'b', label: '予約API' },
      { id: 'c', label: 'データベース' },
      { id: 'd', label: 'メールサービス' },
    ],
    edges: [
      { from: 'a', to: 'b', label: '予約' },
      { from: 'b', to: 'c', label: '照会' },
      { from: 'c', to: 'b', label: '結果' },
      { from: 'b', to: 'd', label: '通知' },
    ],
  };
  const page = sceneFromPlan(plan).pages[0];
  const index = new PageIndex(page);
  const labels = page.elements.filter((n) => n.kind === 'connector').map((line) => linkLabel(line, index.paths.get(line.id)!));
  for (const [i, box] of labels.entries()) {
    for (const other of labels.slice(i + 1)) expect(overlaps(box, other)).toBe(false);
  }
});

test('ECS fan-out and the reverse request keep captions off services, other labels and crossing lines', () => {
  const plan: DiagramPlan = {
    kind: 'architecture',
    title: 'ECS',
    nodes: ['EC2', 'ECS', 'RDS', 'ELB', 'CloudWatch'].map((label, i) => ({ id: String(i), label })),
    edges: [
      { from: '0', to: '1' },
      { from: '1', to: '2', label: 'DB' },
      { from: '1', to: '3', label: 'トラフィック' },
      { from: '3', to: '1', label: 'リクエスト' },
      { from: '1', to: '4', label: 'ログ' },
    ],
  };
  const page = sceneFromPlan(plan).pages[0];
  const index = new PageIndex(page);
  const lines = page.elements.filter((e) => e.kind === 'connector');
  const nodes = page.elements.filter((e) => e.kind === 'rect');
  for (const line of lines) {
    if (!line.text) continue;
    const label = linkLabel(line, index.paths.get(line.id)!);
    for (const node of nodes) expect(overlaps(label, node.box)).toBe(false);
    for (const other of lines) {
      if (other === line) continue;
      const path = index.paths.get(other.id)!;
      if (other.text) expect(overlaps(label, linkLabel(other, path))).toBe(false);
      for (let i = 1; i < path.length; i++) {
        const [x, y] = path[i - 1],
          [tx, ty] = path[i];
        expect(overlaps(label, [Math.min(x, tx), Math.min(y, ty), Math.abs(tx - x), Math.abs(ty - y)])).toBe(false);
      }
    }
  }
  expect(nodes.map((n) => n.icon)).toEqual(['mdi:server', 'tabler:packages', 'mdi:database', 'tabler:load-balancer', 'mdi:chart-line']);
  expect(sceneFromPlan({ ...plan, kind: 'flow' }).pages[0].elements.some((e) => 'icon' in e)).toBe(false);
});

test('a full-length Japanese service label fits below its icon', () => {
  const plan: DiagramPlan = {
    kind: 'architecture',
    title: '長いサービス名',
    nodes: [
      { id: 'a', label: 'ユーザー' },
      { id: 'b', label: 'リレーショナルデータベース'.padStart(48, 'あ') },
    ],
    edges: [{ from: 'a', to: 'b' }],
  };
  const shape = sceneFromPlan(plan).pages[0].elements.find((e) => e.kind === 'rect' && e.icon === 'tabler:database');
  if (shape?.kind !== 'rect') throw new Error('missing database icon');
  const { caption } = iconBoxes(shape.box, true, 16);
  expect(Math.floor(caption[3] / (16 * 1.3)) * Math.floor((caption[2] - 10) / 16)).toBeGreaterThanOrEqual(48);
});
