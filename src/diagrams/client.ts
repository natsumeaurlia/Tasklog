import { MAX_BUNDLE_BYTES } from '../../spec/diagrams/bundle.ts';
import { api } from '../api-request.ts';
import type { Box, Scene } from '../../spec/diagrams/scene.ts';
import { thumbnailPng, type PreviewPng } from './thumbnail.ts';

export type DiagramFormat = 'scene' | 'drawio' | 'mermaid';

export interface DiagramInfo {
  id: string;
  title: string;
  format: DiagramFormat;
  head: number;
  epoch: number;
  write_mode: 'single' | 'room';
  voting_enabled: boolean;
  space_id: string;
  kind?: 'personal' | 'team' | 'project';
  project_id?: number | null;
  updated_at: string;
  archived_at?: string | null;
  can_edit?: boolean;
  can_manage?: boolean;
}

export interface PreviewPage {
  page_id: string;
  name: string;
  preview_url?: string;
  previous_preview?: { url: string; rev: number };
  preview_blob?: string;
  thumbnail_blob?: string;
  world_bounds: Box;
  pixel_width: number;
  pixel_height: number;
  elements?: Record<string, Box>;
}

export interface DiagramRevision {
  rev: number;
  room_seq?: number | null;
  preview_pending?: boolean;
  sha256?: string;
  source_blob?: string;
  source_url?: string;
  manifest_url?: string;
  manifest_blob?: string;
  purpose?: string;
  created_at?: string;
}

export interface DiagramDetail {
  diagram: DiagramInfo;
  revision: DiagramRevision | null;
  pages: PreviewPage[];
  drawio_editor?: { actor_id: number };
  seen_rev?: number | null;
  capabilities: { can_edit: boolean; can_comment: boolean; can_manage: boolean; can_read_source: boolean };
  write_mode?: 'single' | 'room';
  epoch?: number;
}

export interface RevisionEntry {
  rev: number;
  purpose: string;
  created_at: string;
}

export function diagramsPath(id: string): string {
  return '/api/diagrams/' + encodeURIComponent(id);
}

export function blobPath(id: string, rev: number, blob: string): string {
  return diagramsPath(id) + '/revisions/' + rev + '/blobs/' + encodeURIComponent(blob);
}

export async function listDiagrams(
  path: string,
  query: URLSearchParams
): Promise<{ items: DiagramInfo[]; next_cursor?: string | null; rooms_enabled?: boolean }> {
  return api(`${path}?${query}`);
}

export async function reserveDiagram(
  title: string,
  format: DiagramFormat,
  projectId?: number,
  room = false,
  requestKey: string = crypto.randomUUID()
): Promise<DiagramInfo> {
  const result: { diagram: DiagramInfo } = await api('/api/diagrams', {
    method: 'POST',
    headers: { 'Idempotency-Key': requestKey },
    body: projectId
      ? { project_id: projectId, title, format, write_mode: room ? 'room' : 'single' }
      : { personal: true, title, format, write_mode: room ? 'room' : 'single' },
  });
  return result.diagram;
}

export async function readDiagram(id: string, rev?: number, archived = false): Promise<DiagramDetail> {
  const query = new URLSearchParams();
  if (rev) query.set('rev', String(rev));
  if (archived) query.set('archived', '1');
  return api(diagramsPath(id) + (query.size ? '?' + query : ''));
}

// Room checkpoints persist the shared canvas. The title belongs to the catalog
// and may have been changed by a different editor since the room was opened.
export async function saveRoomTitle(
  diagram: Pick<DiagramInfo, 'id' | 'epoch'>,
  previous: string,
  title: string,
  signal?: AbortSignal
): Promise<void> {
  const path = diagramsPath(diagram.id);
  const { diagram: current }: DiagramDetail = await api(path, { signal });
  if (current.epoch !== diagram.epoch || current.write_mode !== 'room')
    throw new Error('編集モードが変更されました。再読み込みしてください。');
  if (current.title === title) return;
  if (current.title !== previous) throw new Error('別の人が図の名前を変更しました。再読み込みして確認してください。');
  await api(path, {
    method: 'PATCH',
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: { title, expected_updated_at: current.updated_at, epoch: diagram.epoch, base_rev: current.head },
    signal,
  });
}

export async function loadOriginal(id: string, version: DiagramRevision, signal?: AbortSignal): Promise<Response> {
  const path = version.source_blob ? blobPath(id, version.rev, version.source_blob) : version.source_url;
  if (!path || !path.startsWith(diagramsPath(id) + '/revisions/')) throw new Error('原本の場所を確認できません');
  const res = await fetch(path, { credentials: 'same-origin', signal });
  if (!res.ok) throw new Error('保存版の原本を読み込めません（' + res.status + '）');
  return res;
}

type SnapshotPart = 'source' | 'preview' | 'manifest';

async function fileDigest(file: Blob) {
  const sha = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(sha), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function uploadDiagramBlob(id: string, purpose: SnapshotPart | 'asset', file: Blob): Promise<string> {
  const digest = await fileDigest(file);
  const res = await fetch(diagramsPath(id) + '/blobs?' + new URLSearchParams({ purpose, sha256: digest }), {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'Idempotency-Key': crypto.randomUUID(),
      'X-Content-SHA256': digest,
    },
    body: file,
  });
  if (!res.ok) throw new Error('図のデータを保存できません（' + res.status + '）');
  const data: { blob_id?: string } = await res.json();
  if (typeof data.blob_id !== 'string') throw new Error('図の保存先が返りませんでした');
  return data.blob_id;
}

/** A small revision travels in one request. Stop buffering as soon as it needs the staged upload path. */
export function revisionUpload(id: string) {
  const parts = new Map<string, { purpose: SnapshotPart; file: Blob }>();
  let bytes = 0;
  return {
    async add(purpose: SnapshotPart, file: Blob): Promise<string> {
      bytes += file.size;
      if (bytes > MAX_BUNDLE_BYTES) return uploadDiagramBlob(id, purpose, file);
      const key = 'b_' + purpose[0] + '_' + (await fileDigest(file));
      parts.set(key, { purpose, file });
      return key;
    },
    async finish() {
      if (bytes <= MAX_BUNDLE_BYTES) return new Map(Array.from(parts, ([key, part]) => [key, part.file]));
      for (const [key, { purpose, file }] of parts) {
        if ((await uploadDiagramBlob(id, purpose, file)) !== key) throw new Error('図の保存先が一致しません。');
      }
      return undefined;
    },
  };
}

export function revisionBody(metadata: object, files?: Map<string, Blob>) {
  if (!files) return metadata;
  const form = new FormData();
  form.set('metadata', JSON.stringify(metadata));
  for (const [key, file] of files) form.set(key, file, key);
  return form;
}

/** Only the full preview is required to save. A small preview needs one upload. */
export async function uploadDiagramPreviews(
  id: string,
  data: PreviewPng,
  upload?: ReturnType<typeof revisionUpload>
): Promise<{ preview_blob: string; thumbnail_blob?: string }> {
  const add = (file: Blob) => (upload ? upload.add('preview', file) : uploadDiagramBlob(id, 'preview', file));
  const preview_blob = await add(data.blob);
  try {
    const small = await thumbnailPng(data);
    if (small) {
      const thumbnail_blob = small === data.blob ? preview_blob : await add(small);
      return { preview_blob, thumbnail_blob };
    }
  } catch (err) {
    console.warn('図の縮小画像を準備できないため通常のプレビューを使用します', err);
  }
  return { preview_blob };
}

export interface DiagramBlobs {
  source_blob: string;
  manifest_blob: string;
  files?: Map<string, Blob>;
}

export async function prepareDiagramBlobs(
  id: string,
  scene: Scene,
  pages: PreviewPage[],
  original?: Blob,
  importManifest?: unknown,
  upload?: ReturnType<typeof revisionUpload>
): Promise<DiagramBlobs> {
  const add = (purpose: SnapshotPart, file: Blob) => (upload ? upload.add(purpose, file) : uploadDiagramBlob(id, purpose, file));
  const source = original ?? new Blob([JSON.stringify(scene)], { type: 'application/json' });
  const source_blob = await add('source', source);
  const manifest_blob = await add(
    'manifest',
    new Blob(
      [
        JSON.stringify({
          schema: 1,
          import: importManifest,
          pages: pages.map((page) => ({
            pageId: page.page_id,
            name: page.name,
            worldBounds: page.world_bounds,
            pixelWidth: page.pixel_width,
            pixelHeight: page.pixel_height,
            previewId: page.preview_blob,
            thumbnailId: page.thumbnail_blob,
            elements: Object.entries(page.elements ?? {}).map(([id, bounds]) => ({ id, bounds })),
          })),
        }),
      ],
      { type: 'application/json' }
    )
  );
  return { source_blob, manifest_blob, files: await upload?.finish() };
}

export async function commitDiagramRevision(
  id: string,
  base_rev: number,
  epoch: number,
  title: string | undefined,
  key: string,
  purpose: 'auto' | 'manual' | 'import',
  blobs: DiagramBlobs,
  signal?: AbortSignal
): Promise<number> {
  const result: { rev: number } = await api(diagramsPath(id) + '/revisions', {
    method: 'POST',
    signal,
    headers: { 'Idempotency-Key': key },
    body: revisionBody(
      { base_rev, epoch, purpose, title, source_blob: blobs.source_blob, manifest_blob: blobs.manifest_blob },
      blobs.files
    ),
  });
  return result.rev;
}

export async function publishDiagramRevision(
  id: string,
  scene: Scene,
  base: number,
  epoch: number,
  title: string,
  key: string,
  pages: PreviewPage[],
  purpose: 'auto' | 'manual' | 'import',
  original?: Blob,
  importManifest?: unknown
): Promise<number> {
  return commitDiagramRevision(id, base, epoch, title, key, purpose, await prepareDiagramBlobs(id, scene, pages, original, importManifest));
}

export async function cloneDiagram(
  id: string,
  title: string,
  rev: number,
  destination: { destination_space_id?: string; destination_project_id?: number },
  key: string = crypto.randomUUID(),
  progress?: (copied: number, total: number) => void,
  signal?: AbortSignal
): Promise<{ diagram: DiagramInfo }> {
  let last = 0;
  for (;;) {
    const result: { diagram: DiagramInfo } | { pending: true; copied: number; total: number } = await api(diagramsPath(id) + '/copy', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: { title, rev, ...destination },
      signal,
    });
    if ('diagram' in result) return result;
    if (!Number.isSafeInteger(result.copied) || result.copied <= last || result.copied >= result.total)
      throw new Error('複製を続行できません。もう一度お試しください。');
    last = result.copied;
    progress?.(last, result.total);
  }
}
