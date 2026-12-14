import { MAX_PUBLIC_SOURCE_PIXELS } from '../../../spec/diagrams/public-region.ts';
import {
  blobPath,
  commitDiagramRevision,
  prepareDiagramBlobs,
  uploadDiagramBlob,
  type DiagramBlobs,
  type DiagramInfo,
  type DiagramRevision,
  type PreviewPage,
} from '../client.ts';
import { isPng } from './drawio-style.ts';
import { DRAWIO_LIMIT, type DiagramImport, type ImportedPage, type ImportManifest } from './types.ts';

export interface DrawioPreview {
  blob: Blob;
  width: number;
  height: number;
}

/** draw.io can place the entire file inside a PNG. Only re-encoded pixels may reach preview-only readers. */
export async function drawioPreview(file: Blob): Promise<DrawioPreview> {
  if (file.size < 57 || file.size > DRAWIO_LIMIT) throw new Error('10 MiB以下のPNG画像を選択してください。');
  const header = new Uint8Array(await file.slice(0, 24).arrayBuffer());
  const view = new DataView(header.buffer);
  if (!isPng(header) || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) throw new Error('PNG画像を選択してください。');
  const w = view.getUint32(16);
  const h = view.getUint32(20);
  if (!w || !h || w > 32768 || h > 32768 || w * h > 16_777_216) throw new Error('PNGは合計1677万画素までです。');
  const bitmap = await createImageBitmap(file.slice(0, file.size, 'image/png'));
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, 4096 / w, 4096 / h, Math.sqrt(MAX_PUBLIC_SOURCE_PIXELS / (w * h)));
    const width = (canvas.width = Math.max(1, Math.floor(w * scale)));
    const height = (canvas.height = Math.max(1, Math.floor(h * scale)));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('プレビューを作成できません。');
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((value) => (value ? resolve(value) : reject(new Error('PNGを作成できません。'))), 'image/png')
    );
    if (blob.size > DRAWIO_LIMIT) throw new Error('プレビューを10 MiB以下に縮小してください。');
    return { blob, width, height };
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

function uniquePages(pages: ImportedPage[]) {
  const map = new Map<string, ImportedPage | undefined>();
  for (const p of pages) if (p.sourcePageId) map.set(p.sourcePageId, map.has(p.sourcePageId) ? undefined : p);
  return map;
}

/** Keep only unambiguous source identities. A title or page position is never enough to move a pinned comment. */
export function drawioMapping(next: ImportManifest, prior?: ImportManifest): ImportManifest {
  if (prior?.format !== 'drawio') return next;
  const previous = uniquePages(prior.pages);
  const current = uniquePages(next.pages);
  const pages = next.pages.map((page) => {
    const old = current.get(page.sourcePageId) && previous.get(page.sourcePageId);
    if (!old) return page;
    const cells = new Map(old.cells.map((cell) => [cell.cellId, cell.elementId]));
    return {
      ...page,
      pageId: old.pageId,
      cells: page.cells.map(({ cellId, elementId }) => ({ cellId, elementId: cells.get(cellId) ?? elementId })),
    };
  });
  return { ...next, pages };
}

export async function priorDrawioMapping(id: string, revision: DiagramRevision, signal: AbortSignal): Promise<ImportManifest | undefined> {
  if (!revision.manifest_blob || !/^b_m_[a-f0-9]{64}$/.test(revision.manifest_blob)) return;
  const response = await fetch(blobPath(id, revision.rev, revision.manifest_blob), {
    credentials: 'same-origin',
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw new Error('保存済みのページ情報を取得できません。');
  const manifest: { import?: ImportManifest } = await response.json();
  if (manifest.import?.format === 'drawio' && manifest.import.sha256 === revision.sha256) return manifest.import;
}

/** Stage pages separately to avoid retaining every exported PNG. The final POST is the only publication step. */
export function drawioVersion(
  diagram: DiagramInfo,
  imported: DiagramImport,
  purpose: 'manual' | 'import',
  signal: AbortSignal,
  prior?: ImportManifest
) {
  if (diagram.format !== 'drawio' || diagram.write_mode !== 'single' || diagram.archived_at || imported.format !== 'drawio')
    throw new Error('draw.ioの編集可能な図を選択してください。');
  const { id, head, epoch } = diagram;
  const manifest = drawioMapping(imported.manifest, prior);
  const pages: PreviewPage[] = [];
  const key = crypto.randomUUID();
  let blobs: DiagramBlobs | undefined;
  async function addPreview(index: number, image: DrawioPreview) {
    signal.throwIfAborted();
    const page = manifest.pages.at(index);
    if (!page || index !== pages.length || blobs) throw new Error('プレビューの順序が正しくありません。');
    const preview = await uploadDiagramBlob(id, 'preview', image.blob);
    // XML coordinates and the exported raster have no reliable element-level correspondence.
    // Only page and pixel-region anchors are advertised for an original-format diagram.
    pages.push({
      page_id: page.pageId,
      name: page.name,
      preview_blob: preview,
      world_bounds: [0, 0, image.width, image.height],
      pixel_width: image.width,
      pixel_height: image.height,
    });
  }
  async function commit() {
    signal.throwIfAborted();
    if ((purpose === 'manual' || pages.length) && pages.length !== manifest.pages.length) throw new Error('各ページのPNGが必要です。');
    blobs ??= await prepareDiagramBlobs(id, imported.scene, pages, new Blob([imported.source], { type: 'application/xml' }), manifest);
    signal.throwIfAborted();
    const saved = blobs;
    const post = () => commitDiagramRevision(id, head, epoch, undefined, key, purpose, saved);
    try {
      return await post();
    } catch (error) {
      // A lost final response does not justify a second version. Replay exactly the immutable request.
      if (!(error instanceof TypeError) && !(error instanceof Error && 'status' in error && Number(error.status) >= 500)) throw error;
      signal.throwIfAborted();
      return post();
    }
  }
  return { manifest, addPreview, commit };
}
