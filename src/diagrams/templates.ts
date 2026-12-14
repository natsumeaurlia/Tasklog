import { createBlankScene, type Page, type Scene, type Shape } from '../../spec/diagrams/scene.ts';

export const diagramTemplates = [
  ['flow', '業務フロー'],
  ['seats', '座席表'],
  ['organization', '組織図'],
  ['wireframe', 'ワイヤーフレーム'],
  ['ideas', 'アイデア整理'],
] as const;

export type TemplateName = (typeof diagramTemplates)[number][0];

export function diagramFromTemplate(name: TemplateName): Scene {
  const scene = createBlankScene();
  const page: Page = scene.pages[0];
  page.name = diagramTemplates.find(([id]) => id === name)![1];
  const shape = (kind: 'rect' | 'note' | 'ellipse' | 'diamond', text: string, x: number, y: number, w = 160, h = 72): string => {
    const id = 'e_' + crypto.randomUUID();
    page.elements.push({ id, kind, box: [x, y, w, h], text, style: { fill: kind === 'note' ? '#fef3c7' : '#e0f2fe' } });
    return id;
  };
  const link = (from: string, to: string, vertical = false): Shape => ({
    id: 'e_' + crypto.randomUUID(),
    kind: 'connector',
    route: 'orthogonal',
    via: [],
    from: { id: from, port: vertical ? 'bottom' : 'right' },
    to: { id: to, port: vertical ? 'top' : 'left' },
  });
  switch (name) {
    case 'flow': {
      const a = shape('rect', '受付', 40, 100);
      const b = shape('diamond', '内容確認', 285, 100);
      const c = shape('rect', '完了', 530, 100);
      page.elements.push(link(a, b), link(b, c));
      break;
    }
    case 'seats':
      shape('rect', 'ステージ', 105, 30, 430, 65);
      for (let row = 0; row < 4; row++) {
        for (let seat = 0; seat < 6; seat++) shape('rect', `${row + 1}-${seat + 1}`, 105 + seat * 72, 125 + row * 70, 56, 48);
      }
      break;
    case 'organization': {
      const a = shape('rect', 'プロジェクト責任者', 305, 25, 180);
      for (const [n, title] of ['企画', '設計', '運用'].entries())
        page.elements.push(link(a, shape('rect', title, 60 + 245 * n, 180), true));
      break;
    }
    case 'wireframe':
      shape('rect', 'ヘッダー / ナビゲーション', 60, 50, 630, 55);
      shape('rect', 'メニュー', 60, 118, 150, 320);
      shape('rect', 'メインコンテンツ', 225, 118, 465, 234);
      shape('rect', 'ボタン', 480, 365, 145, 50);
      break;
    case 'ideas':
      for (const [n, title] of ['いま起きていること', '解決案', '次に試すこと'].entries()) {
        shape('note', title, 55 + 230 * n, 90, 194, 130);
      }
      break;
  }
  return scene;
}

/** A stable, non-mutating alignment command for visible box-shaped elements. */
export function alignPageSelection(page: Page, ids: ReadonlySet<string>, edge: 'left' | 'top'): Page {
  const selected = page.elements.filter((element) => ids.has(element.id) && !element.locked && !element.hidden && 'box' in element);
  if (selected.length < 2) return page;
  const axis = edge === 'left' ? 0 : 1;
  const limit = Math.min(...selected.map((element) => ('box' in element ? element.box[axis] : Infinity)));
  const eligible = new Set(selected.map((element) => element.id));
  return {
    ...page,
    elements: page.elements.map((element) => {
      if (!eligible.has(element.id) || !('box' in element)) return element;
      const box = [...element.box] as typeof element.box;
      box[axis] = limit;
      return { ...element, box };
    }),
  };
}
