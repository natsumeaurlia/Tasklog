import { createId, type Box, type Page, type Port, type Point, type Style, type BoxShape } from '../scene.ts';

export const ink = '#324663',
  paper = '#ffffff',
  mist = '#f0f4fa',
  blue = '#bedbff',
  mint = '#abecd8',
  gold = '#ffe29a',
  lilac = '#d8ceff',
  rose = '#ffcbd6',
  peach = '#ffdbb8';
export const tones = [blue, mint, gold, lilac, rose, peach];
export function tone(index: number) {
  return tones[index % tones.length];
}

type ShapeKind = Exclude<BoxShape['kind'], 'image' | 'group'>;

export function drawing(page: Page) {
  function box(text: string, area: Box, fill = paper, kind: ShapeKind = 'rect', style: Style = {}) {
    const id = createId('e');
    page.elements.push({ id, kind, box: area, text, style: { fill, stroke: ink, width: 1.25, fontSize: 16, ...style } });
    return id;
  }
  function label(text: string, area: Box, size = 18, color = ink, align: Style['align'] = 'center') {
    return box(text, area, 'transparent', 'text', { fontSize: size, stroke: color, align, width: 0 });
  }
  function arrow(
    from: string,
    to: string,
    start: Port = 'right',
    end: Port = 'left',
    text?: string,
    route: 'orthogonal' | 'straight' = 'orthogonal',
    via: Point[] = []
  ) {
    page.elements.push({
      id: createId('e'),
      kind: 'connector',
      from: { id: from, port: start },
      to: { id: to, port: end },
      route,
      via,
      text,
      style: { stroke: ink, width: 1.7, fontSize: 14 },
    });
  }
  function path(points: Point[], stroke = ink, width = 2) {
    page.elements.push({ id: createId('e'), kind: 'pen', points, style: { stroke, width } });
  }
  return { box, label, arrow, path };
}
export type Drawing = ReturnType<typeof drawing>;
export type Layout = (d: Drawing) => void;
export type Category = '設計・開発' | '会議・発想' | '業務と計画' | '図解・分析' | '画面・調査';
export type Blueprint = readonly [id: string, name: string, category: Category, description: string, layout: Layout, keywords?: string];
