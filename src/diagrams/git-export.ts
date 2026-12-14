import { MAX_SCENE_BYTES, parseScene } from '../../spec/diagrams/scene.ts';

const extension = { scene: 'json', drawio: 'drawio', mermaid: 'mmd' } as const;

/** Persist the same filename across revisions so Git can show a line diff. */
export async function diagramGitFile(id: string, format: keyof typeof extension, original: Blob) {
  if (!/^d_[a-f0-9-]{36}$/.test(id)) throw new Error('図のIDが正しくありません');
  let file = original;
  if (format === 'scene') {
    const scene = parseScene(await original.text());
    const formatted = new Blob([JSON.stringify(scene, null, 2) + '\n'], { type: 'application/json' });
    // Keep the result importable at the scene size limit.
    if (formatted.size <= MAX_SCENE_BYTES) file = formatted;
  }
  return { filename: id + '.' + extension[format], file };
}
