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
  createTitle?: string;
  assets?: Map<string, Blob>;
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

export type StoredDraft = DiagramDraft & { key: string; version: string };

/** Each editor owns a unique slot, including tabs cloned from the same browser
 * session. The session pointer is just a hint for resuming after a reload. */
export function sceneDrafts(user: number, diagram: string) {
  const prefix = draftKey(user, diagram) + ':';
  const key = prefix + crypto.randomUUID();
  function previousKey() {
    try {
      return window.sessionStorage.getItem(prefix);
    } catch (err) {
      console.warn('Could not look up the last diagram tab', err instanceof Error ? err.name : 'Error');
      return null;
    }
  }

  async function list() {
    const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
    const rows: StoredDraft[] = await transact('readonly', (store) => store.getAll(range));
    return rows.filter((row) => row.key.startsWith(prefix)).sort((a, b) => b.changed - a.changed);
  }

  async function write(draft: DiagramDraft) {
    const row = { ...draft, key, version: crypto.randomUUID() };
    await transact('readwrite', (store) => store.put(row, key));
    try {
      window.sessionStorage.setItem(prefix, key);
    } catch (err) {
      // The draft can still be selected explicitly when storage is disabled.
      console.warn('Could not remember the current diagram tab', err instanceof Error ? err.name : 'Error');
    }
  }

  async function clear() {
    await transact('readwrite', (store) => store.delete(key));
  }

  return { key, previousKey, list, write, clear };
}

/** Removing a restored copy must not erase edits made in its original tab. */
export async function removeDraftVersion(draft: StoredDraft) {
  let removed = false;
  await transact('readwrite', (store) => {
    const read: IDBRequest<StoredDraft | undefined> = store.get(draft.key);
    read.onsuccess = () => {
      if (read.result?.version !== draft.version) return;
      store.delete(draft.key);
      removed = true;
    };
    return read;
  });
  return removed;
}

export function checkedDraft(row: StoredDraft): StoredDraft {
  return {
    ...row,
    scene: parseScene(row.scene),
    pending: row.pending ? { ...row.pending, scene: parseScene(row.pending.scene) } : undefined,
  };
}
