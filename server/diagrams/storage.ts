import * as v from 'valibot';
import { drawioPages } from '../../spec/diagrams/drawio-xml.ts';
import { MAX_PAGES, MAX_PAGE_ELEMENTS, MAX_SCENE_BYTES, parseScene, type Scene } from '../../spec/diagrams/scene.ts';
import type { Diagram } from './access.ts';
import { DiagramError, invalid, missingObject, tooLarge } from './errors.ts';
import type { Revision } from './revisions.ts';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DIMENSION = 32768;
const MAX_PIXELS = 67_108_864;
const kinds = { source: 's', preview: 'p', manifest: 'm', asset: 'a' } as const;
export type BlobPurpose = keyof typeof kinds;
export function blobPurpose(input: unknown): BlobPurpose {
  if (input === 'source' || input === 'preview' || input === 'manifest' || input === 'asset') return input;
  return invalid('ファイルの用途が正しくありません');
}

const dimension = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(MAX_DIMENSION));
const coordinate = v.pipe(v.number(), v.finite(), v.minValue(-50_000_000), v.maxValue(50_000_000));
const extent = v.pipe(coordinate, v.gtValue(0));
const boundsSchema = v.strictTuple([coordinate, coordinate, extent, extent]);
const handle = v.pipe(v.string(), v.minLength(1), v.maxLength(256));
const preview = v.pipe(v.string(), v.regex(/^b_p_[0-9a-f]{64}$/));
const pageSchema = v.strictObject({
  pageId: handle,
  name: v.pipe(v.string(), v.nonEmpty()),
  worldBounds: boundsSchema,
  pixelWidth: dimension,
  pixelHeight: dimension,
  previewId: v.nullable(preview),
  thumbnailId: v.optional(preview),
  elements: v.pipe(v.array(v.strictObject({ id: handle, bounds: boundsSchema })), v.maxLength(MAX_PAGE_ELEMENTS)),
});
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const importSchema = v.strictObject({
  schema: v.literal(1),
  format: v.picklist(['drawio', 'mermaid', 'scene']),
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
  pages: v.pipe(
    v.array(
      v.strictObject({
        sourcePageId: v.string(),
        pageId: handle,
        name: v.string(),
        cells: v.pipe(v.array(v.strictObject({ cellId: v.string(), elementId: handle })), v.maxLength(MAX_PAGE_ELEMENTS)),
      })
    ),
    v.maxLength(MAX_PAGES)
  ),
  counts: v.strictObject({ pages: count, elements: count, connectors: count, assets: count, warnings: count }),
  warnings: v.array(v.strictObject({ pageId: v.string(), cellId: v.string(), reason: v.string() })),
});
const manifestSchema = v.strictObject({
  schema: v.literal(1),
  import: v.optional(importSchema),
  pages: v.pipe(v.array(pageSchema), v.maxLength(MAX_PAGES)),
});
export type DiagramManifest = v.InferOutput<typeof manifestSchema>;
export type ManifestPage = DiagramManifest['pages'][number];

export function parseManifest(input: unknown, allowPending = false): DiagramManifest {
  const parsed = v.safeParse(manifestSchema, input, { abortEarly: true });
  if (!parsed.success) return invalid('図の表示データが正しくありません');
  const pages = new Set<string>();
  for (const page of parsed.output.pages) {
    if (
      pages.has(page.pageId) ||
      (!page.previewId && (!allowPending || page.thumbnailId)) ||
      page.pixelWidth * page.pixelHeight > MAX_PIXELS
    )
      return invalid();
    pages.add(page.pageId);
    if (new Set(page.elements.map((e) => e.id)).size !== page.elements.length) return invalid('表示データの図形IDが重複しています');
  }
  return parsed.output;
}

export async function sha256(input: Uint8Array | string): Promise<string> {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const result = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(result), (x) => x.toString(16).padStart(2, '0')).join('');
}

export function blobId(purpose: BlobPurpose, hash: string) {
  if (!/^[0-9a-f]{64}$/.test(hash)) return invalid('ファイルのハッシュが正しくありません');
  return `b_${kinds[purpose]}_${hash}`;
}
export function verifiedBlobId(input: unknown, purpose: BlobPurpose): string {
  if (typeof input !== 'string' || input !== blobId(purpose, input.slice(4))) return invalid('ファイルIDが正しくありません');
  return input;
}
export function objectKey(id: string, blob: string) {
  const parts = /^b_([spam])_([0-9a-f]{64})$/.exec(blob);
  if (!parts || !/^d_[A-Za-z0-9_-]{1,126}$/.test(id)) return invalid('ファイルIDが正しくありません');
  const [, kind, sha] = parts;
  const path =
    kind === 's' ? `sources/${sha}` : kind === 'p' ? `previews/${sha}.png` : kind === 'm' ? `manifests/${sha}.json` : `assets/${sha}`;
  return `diagrams/v1/${id}/${path}`;
}
export function blobUrl(id: string, rev: number, blob: string) {
  return `/api/diagrams/${encodeURIComponent(id)}/revisions/${rev}/blobs/${encodeURIComponent(blob)}`;
}

function maxBytes(purpose: BlobPurpose) {
  return purpose === 'asset' || purpose === 'preview' ? MAX_IMAGE_BYTES : MAX_SCENE_BYTES;
}

/** Enforce actual bytes even for chunked requests or an inaccurate Content-Length. */
export function uploadBytes(request: Request, purpose: BlobPurpose) {
  return limitedBytes(request, maxBytes(purpose));
}

export async function limitedBytes(request: Request, limit: number) {
  const length = request.headers.get('content-length');
  if (length !== null && Number(length) > limit) return tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return invalid();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return tooLarge();
    }
    chunks.push(value);
  }
  if (!size || (length !== null && Number(length) !== size)) return invalid('ファイルサイズが一致しません');
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

function decode(input: Uint8Array) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(input);
  } catch (err) {
    if (err instanceof TypeError) return invalid('UTF-8のファイルを選択してください');
    throw err;
  }
}
function jsonValue(input: Uint8Array): unknown {
  try {
    return JSON.parse(decode(input));
  } catch (err) {
    if (err instanceof SyntaxError) return invalid('JSONが正しくありません');
    throw err;
  }
}
export function sceneValue(input: unknown): Scene {
  try {
    return parseScene(input);
  } catch (err) {
    if (err instanceof Error) return invalid('対応するバージョンの図を選択してください');
    throw err;
  }
}
export async function sourceScene(bytes: Uint8Array, format: Diagram['format']): Promise<Scene | null> {
  if (format === 'scene') return sceneValue(jsonValue(bytes));
  if (bytes.length > (format === 'drawio' ? 10 * 1024 * 1024 : 200_000)) return tooLarge();
  if (format === 'drawio') {
    if (bytes.includes(0)) return invalid();
    try {
      for await (const _page of drawioPages(bytes)) {
        // Consume the bounded parser through the last page without retaining the expanded file.
      }
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      return invalid('draw.io の原本を確認してください');
    }
  } else {
    const text = decode(bytes).trim();
    if (!text || text.includes('\u0000')) return invalid();
  }
  return null;
}

const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const readTag = (bytes: Uint8Array, start: number) => String.fromCharCode(...bytes.subarray(start, start + 4));
function checkImageSize(width: number, height: number) {
  if (width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS)
    return invalid('画像の寸法が上限を超えています');
  return { width, height };
}
/** Read the actual PNG header and chunk boundaries, not the filename or content type. */
export function pngSize(bytes: Uint8Array) {
  if (bytes.length < 57 || !pngSignature.every((b, i) => bytes[i] === b)) return invalid('PNG画像が必要です');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || readTag(bytes, 12) !== 'IHDR' || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1)
    return invalid('PNGのヘッダーが正しくありません');
  const dims = checkImageSize(view.getUint32(16), view.getUint32(20));
  let data = false;
  for (let i = 33; i + 12 <= bytes.length;) {
    const size = view.getUint32(i);
    const tag = readTag(bytes, i + 4);
    i += size + 12;
    if (tag === 'IHDR' || i > bytes.length) break;
    if (tag === 'IDAT' && size > 0) data = true;
    if (tag === 'IEND' && data && size === 0 && i === bytes.length) return dims;
  }
  return invalid('PNGのデータが正しくありません');
}
export function imageType(bytes: Uint8Array): string {
  if (bytes[0] === 137) {
    pngSize(bytes);
    return 'image/png';
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 30 && readTag(bytes, 0) === 'RIFF' && readTag(bytes, 8) === 'WEBP' && view.getUint32(4, true) + 8 === bytes.length) {
    const tag = readTag(bytes, 12);
    if (tag === 'VP8X') checkImageSize((view.getUint32(24, true) & 0xffffff) + 1, (view.getUint32(26, true) >>> 8) + 1);
    else if (tag === 'VP8L' && bytes[20] === 47)
      checkImageSize((view.getUint32(21, true) & 16383) + 1, ((view.getUint32(21, true) >>> 14) & 16383) + 1);
    else if (tag === 'VP8 ' && bytes[23] === 157 && bytes[24] === 1 && bytes[25] === 42)
      checkImageSize(view.getUint16(26, true) & 16383, view.getUint16(28, true) & 16383);
    else return invalid();
    return 'image/webp';
  }
  if (bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217) {
    for (let i = 2; i + 9 < bytes.length && bytes[i] === 255;) {
      const marker = bytes[i + 1],
        size = view.getUint16(i + 2);
      if (size < 2 || i + 2 + size > bytes.length) break;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && size >= 8) {
        checkImageSize(view.getUint16(i + 7), view.getUint16(i + 5));
        return 'image/jpeg';
      }
      i += 2 + size;
    }
  }
  return invalid('素材は PNG・JPEG・WebP に対応しています');
}

export async function validateBlob(bytes: Uint8Array, purpose: BlobPurpose, format: Diagram['format']) {
  if (!bytes.length) return invalid();
  if (bytes.length > maxBytes(purpose)) return tooLarge();
  if (purpose === 'source') await sourceScene(bytes, format);
  if (purpose === 'manifest') parseManifest(jsonValue(bytes));
  if (purpose === 'preview') pngSize(bytes);
  if (purpose === 'asset') imageType(bytes);
}

export async function storeBlob(storage: R2Bucket, id: string, blob: string, bytes: Uint8Array) {
  const key = objectKey(id, blob);
  try {
    const existing = await storage.head(key);
    if (existing?.size === bytes.length) return;
    const written = await storage.put(key, bytes, { httpMetadata: { contentType: 'application/octet-stream' } });
    if (written.size !== bytes.length) return missingObject();
  } catch (err) {
    if (err instanceof DiagramError) throw err;
    throw new DiagramError('ファイルを保存できません。下書きを残したまま再試行してください', 503, 'DIAGRAM_STORAGE_UNAVAILABLE');
  }
}

export async function readBlob(storage: R2Bucket, id: string, blob: string, rev?: number) {
  const key = objectKey(id, blob);
  try {
    const object = await storage.get(key);
    if (!object || object.size > MAX_SCENE_BYTES) return missingObject(rev);
    const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
    if (bytes.length !== object.size || (await sha256(bytes)) !== blob.slice(4)) return missingObject(rev);
    return bytes;
  } catch (err) {
    if (err instanceof DiagramError) throw err;
    return missingObject(rev);
  }
}

export function manifestId(revision: Revision) {
  const hash = /\/manifests\/([0-9a-f]{64})\.json$/.exec(revision.manifest_key)?.[1];
  if (!hash) return missingObject(revision.rev);
  const blob = blobId('manifest', hash);
  if (objectKey(revision.diagram_id, blob) !== revision.manifest_key) return missingObject(revision.rev);
  return blob;
}

export async function readManifest(storage: R2Bucket, revision: Revision) {
  const bytes = await readBlob(storage, revision.diagram_id, manifestId(revision), revision.rev);
  return parseManifest(jsonValue(bytes), !!revision.preview_pending);
}

export function sceneAssets(scene: Scene) {
  const ids = new Set<string>();
  for (const page of scene.pages) for (const e of page.elements) if (e.kind === 'image') ids.add(verifiedBlobId(e.assetId, 'asset'));
  if (ids.size > 10000) return tooLarge();
  return [...ids];
}

/** Grant a staged source/manifest only to its uploader. Prior published content
 * of this diagram can be reused without retransmitting an unchanged page. */
export async function validateGrants(db: D1Database, id: string, actor: number, blobs: string[], room = false) {
  if (!blobs.length) return;
  const missing = await db
    .prepare(
      `SELECT 1 FROM json_each(?) j
    WHERE NOT EXISTS(SELECT 1 FROM diagram_blob_uploads b WHERE b.diagram_id=? AND b.blob_id=j.value AND (b.actor_id=? OR (?=1 AND b.blob_id GLOB 'b_a_*')))
    AND NOT EXISTS(SELECT 1 FROM diagram_revision_blobs r WHERE r.diagram_id=? AND r.blob_id=j.value)
    LIMIT 1`
    )
    .bind(JSON.stringify(blobs), id, actor, room ? 1 : 0, id)
    .first();
  if (missing) return invalid('この図に保存していないファイルが含まれています');
}
export async function validateSceneAssets(db: D1Database, diagramId: string, actor: number, scene: Scene) {
  await validateGrants(db, diagramId, actor, sceneAssets(scene), true);
}

export const manifestValue = (bytes: Uint8Array) => parseManifest(jsonValue(bytes));
