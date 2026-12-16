import { parseScene } from '../../spec/diagrams/scene.ts';
import { api } from '../api.ts';
import { blobPath, diagramsPath, loadOriginal, readDiagram, revisionBody, revisionUpload, uploadDiagramPreviews } from './client.ts';
import { PageIndex } from './editor-geometry.ts';
import { renderPreview } from './editor-paint.ts';

/** Render only the committed scene. A null sequence denotes a server-composed revision. */
export async function finishRevisionPreview(id: string, rev: number, seq: number | null, signal: AbortSignal): Promise<void> {
  const current = await readDiagram(id, rev);
  const revision = current.revision;
  if (!revision?.preview_pending || !current.capabilities.can_edit) return;
  if (revision.rev !== rev || revision.room_seq !== seq || !revision.sha256) throw new Error('保存版のプレビューを照合できません。');
  signal.throwIfAborted();
  const scene = parseScene(await (await loadOriginal(id, revision, signal)).json());
  const assets = new Map<string, Blob>();
  const load = async (asset: string) => {
    if (assets.has(asset)) return assets.get(asset)!;
    const response = await fetch(blobPath(id, rev, asset), { signal, credentials: 'same-origin' });
    if (!response.ok) throw new Error('保存版の画像を読み込めません。');
    const file = await response.blob();
    assets.set(asset, file);
    return file;
  };
  const pages = [];
  const upload = revisionUpload(id);
  for (const page of scene.pages) {
    signal.throwIfAborted();
    const { blob, width, height, bounds, elements } = await renderPreview(new PageIndex(page), load);
    signal.throwIfAborted();
    const { preview_blob, thumbnail_blob } = await uploadDiagramPreviews(id, { blob, width, height }, upload);
    pages.push({
      pageId: page.id,
      name: page.name,
      worldBounds: bounds,
      pixelWidth: width,
      pixelHeight: height,
      previewId: preview_blob,
      thumbnailId: thumbnail_blob,
      elements: Object.entries(elements).map(([elementId, bounds]) => ({ id: elementId, bounds })),
    });
  }
  signal.throwIfAborted();
  const manifest_blob = await upload.add('manifest', new Blob([JSON.stringify({ schema: 1, pages })], { type: 'application/json' }));
  signal.throwIfAborted();
  try {
    await api(diagramsPath(id) + '/preview', {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: revisionBody({ rev, through_seq: seq, source_sha256: revision.sha256, manifest_blob }, await upload.finish()),
    });
  } catch (err) {
    // A reconnect or another authorized editor can finish the same immutable revision first.
    if (err instanceof Error && 'status' in err && err.status === 409) {
      const final = await readDiagram(id, rev);
      if (final.revision?.rev === rev && final.revision.preview_pending === false) return;
    }
    throw err;
  }
}
