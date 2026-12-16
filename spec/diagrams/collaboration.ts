import * as Y from 'yjs';
import { isRecord } from '../values.ts';
import { MAX_COORDINATE, parseScene, type Scene, type Shape, type Point } from './scene.ts';

export const OP_LIMIT = 256 * 1024;
export const SYNC_LIMIT = 24 * 1024 * 1024;
export const RETRY_WINDOW = 7 * 24 * 60 * 60 * 1000;
export const SYNC = 1;
export const UPDATE = 2;

export interface Presence {
  pageId: string;
  point: Point;
  selectedIds: string[];
}

export function validPresence(p: Partial<Record<keyof Presence, unknown>>): p is Presence {
  return (
    typeof p.pageId === 'string' &&
    p.pageId.length <= 128 &&
    Array.isArray(p.point) &&
    p.point.length === 2 &&
    p.point.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_COORDINATE) &&
    Array.isArray(p.selectedIds) &&
    p.selectedIds.length <= 100 &&
    p.selectedIds.every((id) => typeof id === 'string' && id.length <= 128)
  );
}

export const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value);
export const validSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export const LOCAL = Symbol('local edit');
export const REMOTE = Symbol('room sync');
export type RoomBytes = Uint8Array<ArrayBuffer>;

type Frame = { epoch: number; seq: number; opId?: string };
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const HEADER_LIMIT = 1024;

export function packFrame(kind: typeof SYNC | typeof UPDATE, header: Frame, payload: Uint8Array): ArrayBuffer {
  const bytes = encoder.encode(JSON.stringify(header));
  if (bytes.length > HEADER_LIMIT || payload.length > (kind === SYNC ? SYNC_LIMIT : OP_LIMIT))
    throw new RangeError('Diagram frame is too large');
  const buffer = new ArrayBuffer(5 + bytes.length + payload.length);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  view.setUint32(1, bytes.length, false);
  const data = new Uint8Array(buffer);
  data.set(bytes, 5);
  data.set(payload, 5 + bytes.length);
  return buffer;
}

function validHeader(header: unknown, kind: typeof SYNC | typeof UPDATE): header is Frame {
  return (
    isRecord(header) &&
    validSeq(header.epoch) &&
    header.epoch > 0 &&
    validSeq(header.seq) &&
    (kind === UPDATE ? validId(header.opId) : header.opId === undefined || typeof header.opId === 'string')
  );
}

export function unpackFrame(buffer: ArrayBuffer, fromClient = false) {
  if (buffer.byteLength < 6) throw new Error('Incomplete diagram frame');
  const view = new DataView(buffer);
  const kind = view.getUint8(0);
  const size = view.getUint32(1, false);
  const remaining = buffer.byteLength - 5 - size;
  if (
    (kind !== SYNC && kind !== UPDATE) ||
    size > HEADER_LIMIT ||
    remaining < 1 ||
    remaining > (kind === SYNC && !fromClient ? SYNC_LIMIT : OP_LIMIT)
  )
    throw new Error('Invalid diagram frame');
  const header: unknown = JSON.parse(decoder.decode(new Uint8Array(buffer, 5, size)));
  if (!validHeader(header, kind)) throw new Error('Invalid diagram header');
  return { kind, header, bytes: new Uint8Array(buffer, 5 + size) };
}

type RecordMap = Y.Map<unknown>;
const shapeKeys = [
  'kind',
  'box',
  'rotation',
  'points',
  'via',
  'from',
  'to',
  'route',
  'labelAt',
  'icon',
  'assetId',
  'alt',
  'parentId',
  'locked',
  'hidden',
];
const styleKeys = ['fill', 'stroke', 'width', 'fontSize', 'align'];
const shapeFields = new Set(['order', 'deleted', 'style', 'text', 'hasText', ...shapeKeys]);
const pageFields = new Set(['name', 'elements', 'deleted', 'order']);
const styleFields = new Set(styleKeys);

function record(value: unknown): RecordMap {
  if (!(value instanceof Y.Map)) throw new Error('Expected a diagram map');
  return value;
}

function checkFields(item: RecordMap, fields: Set<string>) {
  for (const key of item.keys()) if (!fields.has(key)) throw new Error('Unknown diagram attribute');
}

function sorted(collection: RecordMap, fields: Set<string>) {
  const entries: { id: string; item: RecordMap; order: number }[] = [];
  for (const [id, value] of collection) {
    const item = record(value);
    checkFields(item, fields);
    const order = item.get('order');
    if (typeof order !== 'number' || !Number.isFinite(order) || (item.has('deleted') && item.get('deleted') !== true))
      throw new Error('Invalid diagram ordering');
    if (!item.has('deleted')) entries.push({ id, item, order });
  }
  return entries.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function readAttributes(item: RecordMap, keys: string[]) {
  const result: Record<string, unknown> = {};
  for (const key of keys) if (item.has(key)) result[key] = item.get(key);
  return result;
}

/** The projection is the same schema the single-editor path and checkpoint API accept. */
export function readRoomScene(doc: Y.Doc): Scene {
  const pages = doc.getMap('pages');
  if (doc.share.size !== 1 || doc.store.pendingDs || doc.store.pendingStructs) throw new Error('Incomplete or unrelated diagram data');
  const result = sorted(pages, pageFields).map(({ id, item }) => {
    const elements = sorted(record(item.get('elements')), shapeFields).map(({ id, item }) => {
      const props = readAttributes(item, shapeKeys);
      const style = record(item.get('style'));
      checkFields(style, styleFields);
      if (style.size) props.style = readAttributes(style, styleKeys);
      const text = item.get('text');
      if (!(text instanceof Y.Text) || (item.has('hasText') && item.get('hasText') !== true)) throw new Error('Invalid diagram text');
      if (text.length || item.has('hasText')) props.text = text.toJSON();
      return { id, ...props };
    });
    return { id, name: item.get('name'), elements };
  });
  return parseScene({ schema: 1, pages: result });
}

function writeAttributes(target: RecordMap, source: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = source[key];
    if (value === undefined) {
      if (target.has(key)) target.delete(key);
    } else if (JSON.stringify(value) !== JSON.stringify(target.get(key))) {
      target.set(key, structuredClone(value));
    }
  }
}

// Edit the changed range only. Y.Text and JavaScript both count UTF-16 code units.
function editText(text: Y.Text, next: string) {
  const prev = text.toJSON();
  if (prev === next) return;
  const common = Math.min(prev.length, next.length);
  let start = 0;
  let end = 0;
  while (start < common && prev[start] === next[start]) start++;
  if (start > 0 && /[\uD800-\uDBFF]/.test(prev[start - 1])) start--;
  while (start + end < common && prev[prev.length - end - 1] === next[next.length - end - 1]) end++;
  if (end && /[\uDC00-\uDFFF]/.test(prev[prev.length - end])) end--;
  if (prev.length - start > end) text.delete(start, prev.length - start - end);
  if (next.length - start > end) text.insert(start, next.slice(start, next.length - end));
}

function writeShape(item: RecordMap, shape: Shape) {
  if (!item.has('style')) item.set('style', new Y.Map());
  if (!item.has('text')) item.set('text', new Y.Text());
  writeAttributes(item, shape, shapeKeys);
  writeAttributes(record(item.get('style')), shape.style ?? {}, styleKeys);
  const next = 'text' in shape ? shape.text : undefined;
  if (next !== undefined && !item.has('hasText')) item.set('hasText', true);
  if (next === undefined && item.has('hasText')) item.delete('hasText');
  const text = item.get('text');
  if (!(text instanceof Y.Text)) throw new Error('Invalid diagram text');
  editText(text, next ?? '');
}

function writeCollection<T extends { id: string }>(collection: RecordMap, values: T[], write: (item: RecordMap, value: T) => void) {
  const keep = new Set(values.map((value) => value.id));
  for (const [id, value] of collection) {
    const item = record(value);
    if (!keep.has(id) && !item.has('deleted')) item.set('deleted', true);
  }
  let last = -Infinity;
  let reorder = false;
  for (const value of values) {
    if (!collection.has(value.id)) collection.set(value.id, new Y.Map());
    const item = record(collection.get(value.id));
    // A concurrent drag or text edit must not resurrect another collaborator's deletion.
    if (item.has('deleted')) continue;
    const order = item.get('order');
    if (typeof order !== 'number' || order <= last) reorder = true;
    else last = order;
    write(item, value);
  }
  if (reorder)
    values.forEach(({ id }, i) => {
      const item = record(collection.get(id));
      if (!item.has('deleted') && item.get('order') !== i) item.set('order', i);
    });
}

/** Called after a committed edit (e.g. pointerup), not for every live pointer sample. */
export function writeRoomScene(doc: Y.Doc, scene: Scene, origin: unknown = LOCAL) {
  const parsed = parseScene(scene);
  doc.transact(() => {
    writeCollection(doc.getMap('pages'), parsed.pages, (page, value) => {
      if (page.get('name') !== value.name) page.set('name', value.name);
      if (!page.has('elements')) page.set('elements', new Y.Map());
      writeCollection(record(page.get('elements')), value.elements, writeShape);
    });
  }, origin);
}

export function newRoomDocument(scene?: Scene) {
  const doc = new Y.Doc();
  doc.getMap('pages');
  if (scene) writeRoomScene(doc, scene, REMOTE);
  return doc;
}

export function stageRoomUpdate(doc: Y.Doc, bytes: RoomBytes) {
  const candidate = newRoomDocument();
  Y.applyUpdate(candidate, Y.encodeStateAsUpdate(doc), REMOTE);
  Y.applyUpdate(candidate, bytes, REMOTE);
  const scene = readRoomScene(candidate);
  if (Y.encodeStateAsUpdate(candidate).length > SYNC_LIMIT) throw new Error('Diagram too large to sync');
  return { candidate, scene };
}
