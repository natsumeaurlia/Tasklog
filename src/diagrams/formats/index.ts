import { parseScene, type Scene } from '../../../spec/diagrams/scene.ts';
import { checkSize, formatOf, type DiagramImport, type ImportResponse } from './types.ts';

export { renderMermaidPreview, MermaidSourceError } from './mermaid.ts';
export type { DiagramFormat, DiagramImport, ImportManifest, ImportWarning, ImportedAsset, ImportedPage } from './types.ts';

/** A dedicated worker lets cancellation interrupt XML parsing and inflation as well as file reads. */
export async function importDiagram(file: File, signal?: AbortSignal): Promise<DiagramImport> {
  signal?.throwIfAborted();
  const format = formatOf(file.name);
  checkSize(format, file.size);
  const worker = new Worker(new URL('./import.worker.ts', import.meta.url), { type: 'module' });
  let abort: (() => void) | undefined;
  try {
    return await new Promise<DiagramImport>((resolve, reject) => {
      abort = () => reject(signal?.reason ?? new DOMException('中止しました', 'AbortError'));
      signal?.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<ImportResponse>) => {
        if ('error' in data) reject(new Error(data.error));
        else resolve(data.result);
      };
      worker.onerror = (error) => reject(new Error(error.message || '図の読み込みに失敗しました'));
      worker.onmessageerror = () => reject(new Error('図の読み込み結果を取得できませんでした'));
      worker.postMessage({ file, format });
    });
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    worker.terminate();
  }
}

/** Bind the extracted images only to asset ids the server issued for the destination diagram. */
export function remapImportedAssets(scene: Scene, ids: ReadonlyMap<string, string>): Scene {
  const pages = scene.pages.map((page) => ({
    ...page,
    elements: page.elements.map((shape) => {
      if (shape.kind !== 'image') return shape;
      const assetId = ids.get(shape.assetId);
      if (!assetId) throw new Error('画像の保存が完了していません');
      return { ...shape, assetId };
    }),
  }));
  return parseScene({ schema: 1, pages });
}

export function exportScene(scene: Scene) {
  return new Blob([JSON.stringify(parseScene(scene))], { type: 'application/json;charset=utf-8' });
}
