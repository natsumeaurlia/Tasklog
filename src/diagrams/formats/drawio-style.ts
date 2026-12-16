import { arrowheads, MAX_COORDINATE, type Box, type Shape, type Style } from '../../../spec/diagrams/scene.ts';
import { decodeBase64, plainLabel } from '../../../spec/diagrams/drawio-xml.ts';
import type { ImportedAsset } from './types.ts';

type VertexKind = Exclude<Shape['kind'], 'pen' | 'connector' | 'image'>;
export type Warn = (reason: string) => void;

export function styleMap(value: string) {
  const map = new Map<string, string>();
  // draw.io also writes data:image/png,<base64> in mxCell style attributes.
  const tokens = value.replace(/(image=data:image\/(?:png|jpeg|webp));base64,/gi, '$1,').split(';');
  for (const token of tokens) {
    if (!token) continue;
    const equal = token.indexOf('=');
    if (equal === -1) map.set('shape', token);
    else map.set(token.slice(0, equal), token.slice(equal + 1));
  }
  return map;
}

export function cellLabel(value: string, style: Map<string, string>) {
  return style.get('html') === '1' ? plainLabel(value) : value;
}

export function vertexKind(style: Map<string, string>, warn: Warn): VertexKind {
  const shape = style.get('shape');
  switch (shape) {
    case undefined:
    case 'rect':
    case 'rectangle':
      return 'rect';
    case 'text':
    case 'ellipse':
    case 'note':
    case 'group':
    case 'diamond':
      return shape;
    case 'rhombus':
      return 'diamond';
    case 'swimlane':
      warn('レーンをフレームに置き換えました');
      return 'frame';
    default:
      warn('未対応の図形を矩形に置き換えました: ' + shape.slice(0, 64));
      return 'rect';
  }
}

function corners(style: Map<string, string>, box: Box | undefined, omitted: string[]) {
  const rounded = style.get('rounded');
  if (!rounded || rounded === '0') return;
  const shape = style.get('shape') ?? 'rect';
  if (rounded !== '1' || (box && !['rect', 'rectangle', 'diamond', 'rhombus'].includes(shape))) {
    omitted.push('rounded');
    return;
  }
  // A relative arc is a percentage of the shorter side. Absolute arcs and bends use a diameter.
  const absolute = !box || style.get('absoluteArcSize') === '1';
  const size = Number(style.get('arcSize') ?? (absolute ? 20 : 15));
  if (!Number.isFinite(size) || size < 0 || size > MAX_COORDINATE) {
    omitted.push('arcSize');
    return;
  }
  if (!box) return size / 2;
  const side = Math.min(box[2], box[3]);
  return Math.min(side / 2, absolute ? size / 2 : (side * size) / 100);
}

function arrows(style: Map<string, string>, result: Style, omitted: string[]) {
  for (const end of ['start', 'end'] as const) {
    const key = `${end}Arrow` as const;
    const value = style.get(key);
    if (!value) continue;
    const arrow = arrowheads.find((item) => item === value);
    if (!arrow) {
      omitted.push(key);
      continue;
    }
    result[key] = arrow;
    const fill = `${end}Fill` as const;
    if (style.get(fill) === '0') result[fill] = false;
  }
}

export function cellStyle(style: Map<string, string>, warn: Warn, box?: Box) {
  const result: Style = {};
  for (const [key, property] of [
    ['fillColor', 'fill'],
    ['strokeColor', 'stroke'],
  ] as const) {
    const color = style.get(key);
    if (!color) continue;
    if (color === 'none') result[property] = 'transparent';
    else if (/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) result[property] = color;
    else warn('未対応の色指定: ' + key);
  }
  for (const [key, property] of [
    ['strokeWidth', 'width'],
    ['fontSize', 'fontSize'],
  ] as const) {
    if (!style.has(key)) continue;
    const size = Number(style.get(key));
    if (size >= (property === 'fontSize' ? 1 : 0) && size <= 1024) result[property] = size;
    else warn('範囲外のサイズ指定: ' + key);
  }
  const align = style.get('align');
  if (align === 'left' || align === 'right' || align === 'center')
    result.align = align === 'left' ? 'start' : align === 'right' ? 'end' : 'center';
  const omitted = ['shadow', 'dashed', 'gradientColor', 'fontStyle', 'fontColor', 'fontFamily', 'opacity', 'sketch'].filter(
    (key) => style.has(key) && style.get(key) !== (key === 'opacity' ? '100' : '0')
  );
  const radius = corners(style, box, omitted);
  if (radius) result.cornerRadius = radius;
  if (!box) arrows(style, result, omitted);
  if (omitted.length) warn('再現できない装飾: ' + omitted.join(', '));
  return result;
}

export function isPng(bytes: Uint8Array) {
  return [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n);
}

function matchesRaster(mime: string, bytes: Uint8Array) {
  if (mime === 'image/png') return isPng(bytes);
  if (mime === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  return String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
}

/** Never resolve a URL or store SVG markup as an image. The blob API validates each raster again at upload. */
export function readRaster(value: string, cache: Map<string, ImportedAsset>) {
  const known = cache.get(value);
  if (known) return known;
  const header = /^data:(image\/(?:png|jpeg|webp)),/i.exec(value);
  if (!header) return;
  const mime = header[1].toLowerCase();
  try {
    const bytes = decodeBase64(value.slice(header[0].length));
    if (bytes.length > 10 * 1024 * 1024 || !matchesRaster(mime, bytes)) return;
    const asset = { id: 'b_' + crypto.randomUUID(), mime, bytes };
    cache.set(value, asset);
    return asset;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'InvalidCharacterError')) throw error;
    return;
  }
}
