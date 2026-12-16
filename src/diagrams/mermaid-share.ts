import type { DiagramImport } from './formats/types.ts';
import { renderMermaidPreview } from './formats/mermaid.ts';
import { commitDiagramRevision, prepareDiagramBlobs, type DiagramBlobs, type PreviewPage, uploadDiagramPreviews } from './client.ts';

export interface MermaidSnapshot {
  imported: DiagramImport;
  original: Blob;
  png: Blob;
  width: number;
  height: number;
  prepared?: { key: string; diagramId: string; baseRev: number; epoch: number; title: string; blobs: DiagramBlobs };
}

/** Render the same sanitized image as Markdown. Do not reserve or commit anything on invalid source. */
export async function prepareMermaidSnapshot(imported: DiagramImport, host: HTMLElement): Promise<MermaidSnapshot> {
  if (imported.format !== 'mermaid') throw new Error('Mermaid の原本を選択してください。');
  const original = new Blob([imported.source], { type: 'text/plain;charset=utf-8' });
  await renderMermaidPreview(host, new TextDecoder().decode(imported.source));
  const image = host.querySelector<HTMLImageElement>('img.mermaid-diagram');
  if (!image || !image.src.startsWith('data:image/svg+xml,')) throw new Error('Mermaid のプレビューを作成できません。');
  await image.decode();
  const { naturalWidth: iw, naturalHeight: ih } = image;
  if (iw <= 0 || ih <= 0) throw new Error('Mermaid の寸法を読み取れません。');
  const scale = Math.min(1, 1600 / Math.max(iw, ih));
  const width = Math.max(1, Math.floor(iw * scale));
  const height = Math.max(1, Math.floor(ih * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Mermaid を PNG に変換できません。');
  context.drawImage(image, 0, 0, width, height);
  const png = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Mermaid を PNG に変換できません。'))), 'image/png');
  });
  return { imported, original, png, width, height };
}

export async function publishMermaidSnapshot(
  diagramId: string,
  baseRev: number,
  epoch: number,
  title: string,
  key: string,
  snapshot: MermaidSnapshot
): Promise<number> {
  if (snapshot.prepared?.key === key) {
    const saved = snapshot.prepared;
    return commitDiagramRevision(saved.diagramId, saved.baseRev, saved.epoch, saved.title, key, 'import', saved.blobs);
  }
  const { imported, original, png, width, height } = snapshot;
  // Keep the first page's stable logical ID across Mermaid revisions. SVG ids are generated
  // by the renderer and deliberately not used as persistent ids or anchors.
  const pageId = 'p_mermaid';
  const scene = { ...imported.scene, pages: imported.scene.pages.map((page) => ({ ...page, id: pageId })) };
  const manifest = { ...imported.manifest, pages: imported.manifest.pages.map((page) => ({ ...page, pageId })) };
  const previews = await uploadDiagramPreviews(diagramId, { blob: png, width, height });
  const pages: PreviewPage[] = [
    { page_id: pageId, name: 'Mermaid', ...previews, world_bounds: [0, 0, width, height], pixel_width: width, pixel_height: height },
  ];
  const blobs = await prepareDiagramBlobs(diagramId, scene, pages, original, manifest);
  // A thumbnail is optional. Keep its initial presence or absence on replay.
  snapshot.prepared = { diagramId, baseRev, epoch, title, key, blobs };
  return commitDiagramRevision(diagramId, baseRev, epoch, title, key, 'import', blobs);
}
