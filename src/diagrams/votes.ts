import { api } from '../api.ts';

type VoteTarget = { id: string; rev: number; anchor: string; canEdit: boolean };

/** Load only when the signed-in user opens the vote panel on a saved team/project diagram. */
export function mountDiagramVotes(host: HTMLElement, { id, rev, anchor, canEdit }: VoteTarget) {
  const path = `/api/diagrams/${encodeURIComponent(id)}/revisions/${rev}/votes/${encodeURIComponent(anchor)}`;
  const panel = document.createElement('div');
  const status = document.createElement('output');
  const buttons: HTMLButtonElement[] = [];
  let disposed = false;
  async function submit(voted?: boolean) {
    for (const b of buttons) b.disabled = true;
    status.textContent = '確認中…';
    try {
      const options = voted === undefined ? {} : { method: 'PUT', headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { voted } };
      const result: { count: number } = await api(path, options);
      if (!disposed) status.textContent = `第${rev}版：${result.count}票`;
    } catch (err) {
      if (!disposed) status.textContent = err instanceof Error ? err.message : '投票を確認できませんでした';
    } finally {
      if (!disposed) for (const b of buttons) b.disabled = false;
    }
  }
  function action(label: string, voted?: boolean) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm';
    button.textContent = label;
    button.onclick = () => void submit(voted);
    buttons.push(button);
  }
  if (canEdit) {
    action('この版に投票', true);
    action('自分の票を取り消す', false);
  }
  action('票数を更新');
  panel.append(status, ...buttons);
  host.replaceChildren(panel);
  void submit();
  return () => {
    disposed = true;
    panel.remove();
  };
}
