import { api, esc, state, type ApiData } from '../api.ts';
import { bindMemoryActions, memoryCard, openHandoff } from './memory-ui.ts';

const TABS = [
  ['approved', '承認済み'],
  ['proposed', '候補'],
  ['superseded', '置換済み'],
  ['revoked', '失効'],
];

export async function renderMemories(container: HTMLElement, projectKey: string | null) {
  const guest = state.user?.role === 'guest' || state.projectMeta?.project?.my_role === 'guest';
  let status = 'approved';
  container.innerHTML = `<div class="memory-page">
    <div class="bl-section-head">
      <strong style="font-size:15px;">共有メモリ</strong>
      ${projectKey ? '<button type="button" class="btn-pill" id="memory-new-btn">+ メモリを登録</button>' : ''}
    </div>
    <p class="text-sm text-muted">次の担当や AI が引ける短い記録です。承認済みの現行版だけが AI チャットと AI 連携の検索に使われます。</p>
    <form class="memory-search card card-body">
      <input class="form-control" name="q" placeholder="例: 今の集計日は？" aria-label="共有メモリに質問">
      <label class="text-sm"><input type="checkbox" name="history"> 過去の版も含める</label>
      <button type="submit" class="btn btn-dark btn-sm">検索</button>
    </form>
    <div class="memory-result" aria-live="polite"></div>
    <div class="memory-tabs" role="tablist">${TABS.map(([id, label]) => `<button type="button" class="bl-chip" role="tab" data-status="${id}">${label}</button>`).join('')}</div>
    <div class="memory-list" id="memory-list"></div>
  </div>`;
  const list = container.querySelector<HTMLElement>('#memory-list')!;
  const result = container.querySelector<HTMLElement>('.memory-result')!;
  const form = container.querySelector<HTMLFormElement>('.memory-search')!;

  async function load() {
    container
      .querySelectorAll<HTMLElement>('[data-status]')
      .forEach((b) => b.setAttribute('aria-selected', String(b.dataset.status === status)));
    const { memories } = await api(
      '/api/memories?' + new URLSearchParams({ ...(projectKey ? { project: projectKey } : {}), status, include_expired: 'true' })
    );
    list.innerHTML = memories.length
      ? memories.map((m: ApiData) => memoryCard(m, !guest)).join('')
      : '<div class="card"><div class="empty-state">該当するメモリはありません。課題の「次回に引き継ぐ」から登録できます。</div></div>';
  }

  container.querySelectorAll<HTMLElement>('[data-status]').forEach((b) => {
    b.onclick = () => {
      status = b.dataset.status!;
      void load();
    };
  });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const q = form.q.value.trim();
    if (!q) return;
    const params = {
      q,
      ...(projectKey ? { project: projectKey } : {}),
      limit: '10',
      ...(form.history.checked ? { include_history: 'true' } : {}),
    };
    const found = await api('/api/memories/recall?' + new URLSearchParams(params));
    const notes = [
      found.insufficient_evidence && '出典のある記録が見つかりません。根拠不足として扱ってください。',
      found.degraded.ai_search && 'AI Search に接続できなかったため、Tasklog 内の検索だけで探しました。',
    ].filter(Boolean);
    result.innerHTML = `<div class="card card-body">
      <strong class="text-sm">検索結果 ${found.memories.length} 件 ・ 独立した出典 ${found.independent_evidence_count} 件</strong>
      ${notes.map((n) => `<p class="memory-flag">${esc(n)}</p>`).join('')}
      ${found.memories.map((m: ApiData) => memoryCard(m)).join('')}
    </div>`;
  };
  const create = container.querySelector<HTMLButtonElement>('#memory-new-btn');
  if (create && projectKey) create.onclick = () => openHandoff({ projectKey, guest }, () => void load());
  bindMemoryActions(list, load);
  await load();
}
