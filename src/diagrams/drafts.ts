import type { DiagramBlobs } from './client.ts';
import { parseScene, type Scene } from '../../spec/diagrams/scene.ts';

export interface DiagramDraft {
  scene: Scene;
  title: string;
  base: number;
  epoch: number;
  changed: number;
  /** When present, replay the same immutable snapshot with the same server request key. */
  pending?: { scene: Scene; title: string; key: string; purpose: 'manual' | 'auto'; blobs?: DiagramBlobs };
  createKey?: string;
}

function openDrafts(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('tasklog-diagram-drafts', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('drafts');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('下書きの保存先を開けません'));
    req.onblocked = () => reject(new Error('別タブで下書きの保存先が使用中です'));
  });
}

export async function transact<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDrafts();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('drafts', mode);
      const req = run(tx.objectStore('drafts'));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error ?? new Error('下書きを保存できません'));
      tx.onerror = () => reject(tx.error ?? new Error('下書きを保存できません'));
    });
  } finally {
    db.close();
  }
}

export function draftKey(userId: number, diagram: string): string {
  return JSON.stringify([location.origin, userId, diagram]);
}

export async function readDiagramDraft(key: string): Promise<DiagramDraft | undefined> {
  const draft: DiagramDraft | undefined = await transact('readonly', (store) => store.get(key));
  if (!draft) return;
  return {
    ...draft,
    scene: parseScene(draft.scene),
    pending: draft.pending ? { ...draft.pending, scene: parseScene(draft.pending.scene) } : undefined,
  };
}

export async function writeDiagramDraft(key: string, draft: DiagramDraft): Promise<void> {
  await transact('readwrite', (store) => store.put(draft, key));
}

export async function clearDiagramDraft(key: string): Promise<void> {
  await transact('readwrite', (store) => store.delete(key));
}
