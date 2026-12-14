import { createBlankScene, parseScene } from '../../../spec/diagrams/scene.ts';
import { convertDrawio } from './drawio.ts';
import { checkSize, type DiagramFormat, type DiagramImport, type ImportManifest } from './types.ts';

async function hexDigest(source: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', source));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function readText(format: 'mermaid' | 'scene', source: Uint8Array<ArrayBuffer>) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(source);
  if (!text.trim()) throw new Error('図の内容が空です');
  // Mermaid is rendered by the existing strict renderer. Its generated SVG ids must not become persistent anchors.
  const scene = format === 'scene' ? parseScene(text) : createBlankScene('Mermaid');
  const mappings = scene.pages.map(({ id, name, elements }) => ({
    sourcePageId: format === 'scene' ? id : '',
    pageId: id,
    name,
    cells: elements.map(({ id: elementId }) => ({ cellId: elementId, elementId })),
  }));
  return { scene, mappings, warnings: [], assets: [] };
}

/** Keep the exact input, including any UTF-8 BOM, independent of the preview or converted copy. */
export async function readDiagramSource(format: DiagramFormat, source: Uint8Array<ArrayBuffer>): Promise<DiagramImport> {
  checkSize(format, source.byteLength);
  const sha256 = await hexDigest(source);
  const { scene, mappings, warnings, assets } = format === 'drawio' ? await convertDrawio(source) : readText(format, source);
  const counts = { pages: scene.pages.length, elements: 0, connectors: 0, assets: assets.length, warnings: warnings.length };
  for (const page of scene.pages) {
    counts.elements += page.elements.length;
    for (const element of page.elements) if (element.kind === 'connector') counts.connectors++;
  }
  const manifest: ImportManifest = { schema: 1, format, sha256, pages: mappings, counts, warnings };
  return { format, source, sha256, scene, warnings, assets, manifest };
}
