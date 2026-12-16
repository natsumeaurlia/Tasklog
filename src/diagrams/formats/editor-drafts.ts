import { draftKey, transact } from '../drafts.ts';

export interface DrawioDraft {
  key: string;
  base: number;
  epoch: number;
  changed: number;
  xml: string;
}

/** A tab can only clear its own recovery entry. Old versions remain downloadable, not silently rebased. */
export function editorDrafts(actor: number, id: string) {
  const prefix = draftKey(actor, 'drawio:' + id) + ':';
  const createKey = () => prefix + crypto.randomUUID();
  async function list(): Promise<DrawioDraft[]> {
    const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
    const rows: DrawioDraft[] = await transact('readonly', (store) => store.getAll(range));
    return rows.filter((row) => row.key.startsWith(prefix) && typeof row.xml === 'string').sort((a, b) => b.changed - a.changed);
  }
  async function remove(key: string) {
    if (!key.startsWith(prefix)) throw new Error('退避データの保存先が違います。');
    await transact('readwrite', (store) => store.delete(key));
  }
  // A restored snapshot can have come from another, still active tab. Never remove its newer work.
  async function removeRestored(row: DrawioDraft) {
    if (!row.key.startsWith(prefix)) throw new Error('退避データの保存先が違います。');
    let removed = false;
    await transact('readwrite', (store) => {
      const read: IDBRequest<DrawioDraft | undefined> = store.get(row.key);
      read.onsuccess = () => {
        const current = read.result;
        if (current?.changed === row.changed && current.xml === row.xml && current.base === row.base && current.epoch === row.epoch) {
          store.delete(row.key);
          removed = true;
        }
      };
      return read;
    });
    return removed;
  }
  async function write(row: DrawioDraft) {
    if (!row.key.startsWith(prefix)) throw new Error('退避データの保存先が違います。');
    await transact('readwrite', (store) => store.put(row, row.key));
  }
  return { createKey, list, write, remove, removeRestored };
}
