import { api, toast } from '../api.ts';
import { diagramsPath, type DiagramInfo } from './client.ts';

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

export function mountVotingSettings(
  panel: HTMLElement,
  diagram: DiagramInfo,
  settings: HTMLButtonElement,
  votes: HTMLButtonElement | null,
  signal: AbortSignal
) {
  panel.classList.add('diagram-voting-settings');
  panel.innerHTML = `<label><strong>この図で投票を使う</strong>
    <input type="checkbox" role="switch" aria-describedby="vote-description" ${diagram.voting_enabled ? 'checked' : ''}></label>
    <p id="vote-description">複数の案を比べたいときに使います。編集者は各版に1人1票を入れられ、閲覧者も票数を確認できます。</p>
    <output aria-live="polite"></output>`;
  const toggle = panel.querySelector('input')!;
  const status = panel.querySelector('output')!;
  const state = () => (diagram.voting_enabled ? 'オン' : 'オフ');
  status.textContent = '現在は' + state() + 'です。変更は自動で保存されます。';
  toggle.onchange = async () => {
    settings.disabled = toggle.disabled = true;
    status.textContent = '保存中…';
    try {
      const result: { diagram: DiagramInfo } = await api(diagramsPath(diagram.id), {
        method: 'PATCH',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: { voting_enabled: toggle.checked, expected_updated_at: diagram.updated_at, base_rev: diagram.head, epoch: diagram.epoch },
      });
      if (signal.aborted) return;
      diagram.voting_enabled = result.diagram.voting_enabled;
      diagram.updated_at = result.diagram.updated_at;
      if (votes) votes.hidden = !diagram.voting_enabled;
      status.textContent = '投票を' + state() + 'にして保存しました。';
    } catch (err) {
      if (signal.aborted) return;
      const message =
        err instanceof Error && 'status' in err && err.status === 409
          ? '図が更新されました。再読み込みしてから設定してください。'
          : err instanceof Error
            ? err.message
            : '投票の設定を保存できませんでした。';
      status.textContent = message;
      if (!panel.isConnected) toast(message, 'error');
    } finally {
      toggle.checked = diagram.voting_enabled;
      settings.disabled = toggle.disabled = false;
    }
  };
}
