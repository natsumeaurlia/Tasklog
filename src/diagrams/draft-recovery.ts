import { commitDiagramRevision, type DiagramInfo } from './client.ts';
import { checkedDraft, removeDraftVersion, type StoredDraft } from './drafts.ts';

/** A newer head rules out a new commit at the old base. Replaying the exact
 * receipt distinguishes a lost acknowledgement from somebody else's edit. */
export async function reconcileDraft(row: StoredDraft, info: DiagramInfo): Promise<StoredDraft | undefined> {
  const saved = row.pending;
  if (row.epoch !== info.epoch || row.base >= info.head || !saved?.blobs) return row;
  const rev = await commitDiagramRevision(info.id, row.base, row.epoch, saved.title, saved.key, saved.purpose, saved.blobs);
  if (JSON.stringify(row.scene) === JSON.stringify(saved.scene) && (row.title.trim() || saved.title) === saved.title) {
    await removeDraftVersion(row);
    return;
  }
  return { ...row, pending: undefined, base: rev };
}

export function showOtherDrafts(
  host: HTMLElement,
  rows: StoredDraft[],
  base: number,
  epoch: number,
  restore: (draft: StoredDraft) => void,
  download: (draft: StoredDraft) => void
) {
  if (!rows.length) return;
  const list = document.createElement('details');
  list.className = 'diagram-menu';
  const summary = document.createElement('summary');
  summary.className = 'btn';
  summary.textContent = '端末の下書き';
  const panel = document.createElement('div');
  panel.className = 'diagram-menu-panel diagram-drafts';
  list.append(summary, panel);
  for (const row of rows) {
    const same = row.base === base && row.epoch === epoch;
    const item = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = row.title || '無題の図';
    const description = document.createElement('small');
    description.textContent = new Date(row.changed).toLocaleString('ja-JP') + (same ? '' : ' ・ 別の版から編集');
    const actions = document.createElement('div');
    actions.className = 'diagrams-bar';
    const button = (label: string, action: () => void) => {
      const b = document.createElement('button');
      b.className = 'btn btn-sm';
      b.type = 'button';
      b.textContent = label;
      b.onclick = action;
      actions.append(b);
    };
    if (same)
      button('編集を再開', () => {
        try {
          restore(checkedDraft(row));
        } catch (err) {
          console.warn('Invalid local diagram draft', err instanceof Error ? err.name : 'Error');
          description.textContent = '下書きを読み込めません。JSONを取得してください。';
        }
      });
    button('JSONを取得', () => download(row));
    button('破棄', () => {
      if (!window.confirm('この端末の下書きだけを破棄しますか？')) return;
      void removeDraftVersion(row)
        .then((removed) => {
          if (!removed) {
            description.textContent = '別の画面で下書きが更新されました。開き直してください。';
            return;
          }
          item.remove();
          if (!panel.childElementCount) list.remove();
        })
        .catch(() => {
          description.textContent = '下書きを削除できませんでした。';
        });
    });
    item.append(title, description, actions);
    panel.append(item);
  }
  host.prepend(list);
}
