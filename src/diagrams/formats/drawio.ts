import {
  createId,
  MAX_COORDINATE,
  MAX_PAGE_ELEMENTS,
  parseScene,
  type Box,
  type BoxShape as Vertex,
  type End,
  type Page,
  type Point,
  type Port,
  type Shape,
} from '../../../spec/diagrams/scene.ts';
import { cellLabel, cellStyle, readRaster, styleMap, vertexKind, type Warn } from './drawio-style.ts';
import { child, drawioPages, type XmlNode } from '../../../spec/diagrams/drawio-xml.ts';
import { checkSize, type ImportedAsset, type ImportedPage, type ImportWarning } from './types.ts';

type Cell = {
  id: string;
  attrs: XmlNode['attrs'];
  style: Map<string, string>;
  geometry?: XmlNode;
  label: string;
  warn: Warn;
};
type Placement = { origin: Point; parentId?: string; hidden?: boolean; locked?: boolean };

function readCells(root: XmlNode, pageId: string, warnings: ImportWarning[]) {
  const cells = new Map<string, Cell>();
  for (const node of root.children) {
    const cell = node.name === 'mxCell' ? node : child(node, 'mxCell');
    const id = node.attrs.id ?? cell?.attrs.id ?? '';
    const warn = (reason: string) => warnings.push({ pageId, cellId: id, reason });
    if (!cell) {
      warn('mxCell がない要素を省略しました');
      continue;
    }
    if (!id || id.length > 512 || cells.has(id)) throw new Error('セル ID が未指定、不正、または重複しています');
    const attrs = cell.attrs;
    const style = styleMap(attrs.style ?? '');
    const label = cellLabel(node.attrs.label ?? attrs.value ?? '', style);
    cells.set(id, { id, attrs, style, label, geometry: child(cell, 'mxGeometry'), warn });
  }
  return cells;
}

function number(value: string | undefined, fallback = 0) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_COORDINATE) throw new Error('座標が範囲外です');
  return parsed;
}

function point(node: XmlNode, [x, y]: Point): Point {
  return [number(node.attrs.x) + x, number(node.attrs.y) + y];
}

function vertexBox(cell: Cell, origin: Point, parent?: Vertex): Box {
  const { geometry } = cell;
  const g = geometry?.attrs ?? {};
  if (!geometry || !g.width || !g.height || Number(g.width) <= 0 || Number(g.height) <= 0) cell.warn('不足している幅や高さを補いました');
  let x = number(g.x);
  let y = number(g.y);
  if (parent && geometry && g.relative === '1') {
    const offset = child(geometry, 'mxPoint', 'offset');
    x = x * parent.box[2] + number(offset?.attrs.x);
    y = y * parent.box[3] + number(offset?.attrs.y);
  }
  return [x + origin[0], y + origin[1], Math.max(1, number(g.width, 100)), Math.max(1, number(g.height, 48))];
}

function flags(cell: Cell, parent?: Placement): Omit<Placement, 'origin'> {
  return {
    ...(cell.attrs.visible === '0' || parent?.hidden ? { hidden: true } : {}),
    ...(cell.style.get('locked') === '1' || parent?.locked ? { locked: true } : {}),
  };
}

function makeVertex(cell: Cell, placement: Placement, cache: Map<string, ImportedAsset>, parent?: Vertex): Vertex {
  const { origin, ...base } = placement;
  const box = vertexBox(cell, origin, parent);
  const rotation = number(cell.style.get('rotation')) % 360;
  const props = { ...base, box, id: createId('e'), style: cellStyle(cell.style, cell.warn, box), ...(rotation ? { rotation } : {}) };
  if (cell.style.has('image') || cell.style.get('shape') === 'image') {
    const asset = readRaster(cell.style.get('image') ?? '', cache);
    if (asset) return { ...props, kind: 'image', assetId: asset.id, alt: cell.label };
    cell.warn('外部画像または未対応の画像を読み込まず、矩形を配置しました');
    return { ...props, kind: 'rect', text: cell.label || '画像' };
  }
  const kind = vertexKind(cell.style, cell.warn);
  return { ...props, kind, ...(cell.label ? { text: cell.label } : {}) };
}

function center(vertex: Vertex): Point {
  const [x, y, w, h] = vertex.box;
  return [x + w / 2, y + h / 2];
}

function side(dx: number, dy: number): Port {
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'left' : 'right';
  return dy < 0 ? 'top' : 'bottom';
}

function end(cell: Cell, start: boolean, vertex: Vertex | undefined, fixed: Point | undefined, towards?: Point): End | undefined {
  if (!vertex) {
    if (fixed && cell.attrs[start ? 'source' : 'target']) cell.warn(start ? '始点を座標に固定しました' : '終点を座標に固定しました');
    return fixed && { point: fixed };
  }
  const prefix = start ? 'exit' : 'entry';
  const x = cell.style.get(prefix + 'X');
  const y = cell.style.get(prefix + 'Y');
  let port: Port = start ? 'right' : 'left';
  if (x !== undefined && y !== undefined) {
    port = side(number(x) - 0.5, number(y) - 0.5);
  } else if (towards) {
    const [cx, cy] = center(vertex);
    port = side((towards[0] - cx) / vertex.box[2], (towards[1] - cy) / vertex.box[3]);
  }
  return { id: vertex.id, port };
}

function makeEdge(cell: Cell, placement: Placement, vertices: Map<string, Vertex>): Shape | undefined {
  const { origin, ...base } = placement;
  const { geometry, attrs, style } = cell;
  const fixed = (role: string) => {
    const node = geometry && child(geometry, 'mxPoint', role);
    return node && point(node, origin);
  };
  const array = geometry && child(geometry, 'Array', 'points');
  const via = (array?.children ?? []).filter((item) => item.name === 'mxPoint').map((node) => point(node, origin));
  const src = vertices.get(attrs.source ?? '');
  const dst = vertices.get(attrs.target ?? '');
  const sourcePoint = fixed('sourcePoint');
  const targetPoint = fixed('targetPoint');
  const from = end(cell, true, src, sourcePoint, via.at(0) ?? (dst ? center(dst) : targetPoint));
  const to = end(cell, false, dst, targetPoint, via.at(-1) ?? (src ? center(src) : sourcePoint));
  if (!from || !to) {
    cell.warn('接続先と端点座標の両方が不明なため、線を省略しました');
    return;
  }
  const edgeStyle = style.get('edgeStyle') ?? '';
  const orthogonal = /^(?:orthogonalEdgeStyle|elbowEdgeStyle|entityRelationEdgeStyle|segmentEdgeStyle)$/.test(edgeStyle);
  if (edgeStyle && !orthogonal && edgeStyle !== 'none') cell.warn('未対応の経路を近似しました');
  const route = style.get('curved') === '1' ? 'curve' : orthogonal ? 'orthogonal' : 'straight';
  return {
    ...base,
    id: createId('e'),
    kind: 'connector',
    from,
    to,
    route,
    via,
    style: cellStyle(style, cell.warn),
    ...(cell.label ? { text: cell.label } : {}),
  };
}

function convertPage(cells: Map<string, Cell>, page: Page, mapping: ImportedPage, cache: Map<string, ImportedAsset>) {
  const vertices = new Map<string, Vertex>();
  const placements = new Map<string, Placement>();
  const visiting = new Set<string>();

  // Layers have no Tasklog element. Resolve each parent's absolute position once, even when children occur first.
  function place(cell: Cell): Placement {
    const done = placements.get(cell.id);
    if (done) return done;
    if (visiting.has(cell.id) || visiting.size >= 128) throw new Error('図形の親子関係が循環しているか深すぎます');
    visiting.add(cell.id);
    const parent = cells.get(cell.attrs.parent ?? '');
    if (cell.attrs.parent && !parent) cell.warn('親が見つからないためページ直下に配置しました');
    const inherited = parent && place(parent);
    const parentVertex = parent && vertices.get(parent.id);
    const placement: Placement = {
      origin: inherited?.origin ?? [0, 0],
      ...(inherited?.parentId ? { parentId: inherited.parentId } : {}),
      ...flags(cell, inherited),
    };
    if (cell.attrs.vertex === '1') {
      if (parent?.attrs.edge === '1') {
        if (cell.label && !placement.hidden) {
          parent.label = [parent.label, cell.label].filter(Boolean).join('\n');
          cell.warn('線上のラベルを線のテキストにまとめました');
        }
      } else {
        const vertex = makeVertex(cell, placement, cache, parentVertex);
        vertices.set(cell.id, vertex);
        placement.origin = [vertex.box[0], vertex.box[1]];
        if (vertex.kind === 'group' || vertex.kind === 'frame') placement.parentId = vertex.id;
        if (parentVertex && parentVertex.kind !== 'frame' && parentVertex.kind !== 'group') cell.warn('グループ以外の親から独立させました');
      }
    }
    placements.set(cell.id, placement);
    visiting.delete(cell.id);
    return placement;
  }

  for (const cell of cells.values()) place(cell);
  for (const cell of cells.values()) {
    const shape = cell.attrs.edge === '1' ? makeEdge(cell, place(cell), vertices) : vertices.get(cell.id);
    if (!shape) continue;
    page.elements.push(shape);
    mapping.cells.push({ cellId: cell.id, elementId: shape.id });
  }
}

export async function convertDrawio(source: Uint8Array<ArrayBuffer>) {
  checkSize('drawio', source.byteLength);
  const pages: Page[] = [];
  const mappings: ImportedPage[] = [];
  const warnings: ImportWarning[] = [];
  const cache = new Map<string, ImportedAsset>();
  for await (const { root, name, sourcePageId } of drawioPages(source)) {
    const id = createId('p');
    const page: Page = { id, name, elements: [] };
    const mapping: ImportedPage = { sourcePageId, pageId: id, name, cells: [] };
    const cells = readCells(root, sourcePageId || id, warnings);
    if ([...cells.values()].filter((cell) => cell.attrs.vertex === '1' || cell.attrs.edge === '1').length > MAX_PAGE_ELEMENTS)
      throw new Error('1 ページの図形が 20,000 個を超えています');
    convertPage(cells, page, mapping, cache);
    pages.push(page);
    mappings.push(mapping);
  }
  return { scene: parseScene({ schema: 1, pages }), mappings, warnings, assets: [...cache.values()] };
}
