import { api, esc, state, toast, type ApiData } from '../api.ts';
import { bindMemoryActions, memoryCard, openHandoff } from './memory-ui.ts';

const PAGE_SIZE = 50;

const TABS = [
  ['approved', '承認済み'],
  ['proposed', '候補'],
  ['superseded', '置換済み'],
  ['revoked', '失効'],
];

export async function renderMemories(container: HTMLElement, projectKey: string | null) {
  const guest = state.user?.role === 'guest' || state.projectMeta?.project?.my_role === 'guest';
  let status = 'approved';
  let loadSeq = 0;
  let searchSeq = 0;
  let loadedItems: ApiData[] = [];
  let totalItems = 0;

  container.innerHTML = `<div class="memory-page">
    <div class="bl-section-head">
      <div>
        <strong style="font-size:15px;">共有ナレッジ・メモリ</strong>
        <p class="text-sm text-muted" style="margin:2px 0 0;">次の担当や AI が引ける出典つきの記録です。承認済みの現行版だけが AI と外部連携の検索に使われます。</p>
      </div>
      ${projectKey ? '<button type="button" class="btn-pill" id="memory-new-btn">+ ナレッジを登録</button>' : ''}
    </div>
    <form class="memory-search card card-body">
      <input class="form-control" name="q" placeholder="例: 請求書の集計日は？" aria-label="ナレッジを検索">
      <label class="text-sm"><input type="checkbox" name="history"> 過去の版も含める</label>
      <button type="submit" class="btn btn-dark btn-sm">検索</button>
    </form>
    <div class="memory-result" aria-live="polite"></div>
    <div class="memory-tabs" role="tablist">${TABS.map(([id, label]) => `<button type="button" class="bl-chip" role="tab" data-status="${id}">${label}</button>`).join('')}</div>
    <div class="memory-list" id="memory-list"></div>
    <div class="memory-pager" id="memory-pager"></div>
  </div>`;

  const list = container.querySelector<HTMLElement>('#memory-list')!;
  const pager = container.querySelector<HTMLElement>('#memory-pager')!;
  const result = container.querySelector<HTMLElement>('.memory-result')!;
  const form = container.querySelector<HTMLFormElement>('.memory-search')!;

  function renderList() {
    list.innerHTML = loadedItems.length
      ? loadedItems.map((m) => memoryCard(m)).join('')
      : '<div class="card"><div class="empty-state">該当するナレッジはありません。課題や Wiki の「次回に引き継ぐ」から登録できます。</div></div>';
    pager.innerHTML =
      loadedItems.length < totalItems
        ? `<button type="button" class="btn btn-sm" id="memory-load-more">さらに読み込む（${loadedItems.length} / ${totalItems} 件）</button>`
        : totalItems > 0
          ? `<span class="text-xs text-muted">全 ${totalItems} 件を表示中</span>`
          : '';
    const more = pager.querySelector<HTMLButtonElement>('#memory-load-more');
    if (more) {
      more.onclick = () => {
        more.disabled = true;
        void load(true);
      };
    }
  }

  async function load(append = false) {
    const seq = ++loadSeq;
    const requestedStatus = status;
    const offset = append ? loadedItems.length : 0;
    container
      .querySelectorAll<HTMLElement>('[data-status]')
      .forEach((b) => b.setAttribute('aria-selected', String(b.dataset.status === requestedStatus)));
    try {
      const res = await api(
        '/api/memories?' +
          new URLSearchParams({
            ...(projectKey ? { project: projectKey } : {}),
            status: requestedStatus,
            include_expired: 'true',
            limit: String(PAGE_SIZE),
            offset: String(offset),
          })
      );
      if (seq !== loadSeq || container.isConnected === false) return;
      loadedItems = append ? [...loadedItems, ...res.memories] : res.memories;
      totalItems = Number(res.total ?? loadedItems.length);
      renderList();
    } catch (err) {
      if (seq !== loadSeq || container.isConnected === false) return;
      toast((err as Error).message, 'error');
      const more = pager.querySelector<HTMLButtonElement>('#memory-load-more');
      if (more) more.disabled = false;
    }
  }

  container.querySelectorAll<HTMLElement>('[data-status]').forEach((b) => {
    b.onclick = () => {
      status = b.dataset.status!;
      void load(false);
    };
  });

  form.onsubmit = async (e) => {
    e.preventDefault();
    const q = form.q.value.trim();
    if (!q) return;
    const seq = ++searchSeq;
    result.innerHTML = '<p class="text-sm text-muted">検索中...</p>';
    const params = {
      q,
      ...(projectKey ? { project: projectKey } : {}),
      limit: '10',
      ...(form.history.checked ? { include_history: 'true' } : {}),
    };
    try {
      const found = await api('/api/memories/recall?' + new URLSearchParams(params));
      if (seq !== searchSeq || container.isConnected === false) return;
      const notes = [
        found.insufficient_evidence && '出典のある記録が見つかりません。根拠不足として扱ってください。',
        found.degraded.privacy_hold && '個人情報の可能性がある検索語のため、外部の検索には送らず Tasklog 内だけで探しました。',
        (found.degraded.ai_search || found.degraded.vector || found.degraded.agent_memory) &&
          '外部の検索に接続できなかったため、Tasklog 内の検索で補いました。',
      ].filter(Boolean);
      result.innerHTML = `<div class="card card-body">
        <strong class="text-sm">検索結果 ${found.memories.length} 件 ・ 独立した出典 ${found.independent_evidence_count} 件</strong>
        ${notes.map((n) => `<p class="memory-flag">${esc(n)}</p>`).join('')}
        <div class="memory-list">${found.memories.map((m: ApiData) => memoryCard(m)).join('')}</div>
      </div>`;
    } catch (err) {
      if (seq !== searchSeq || container.isConnected === false) return;
      result.innerHTML = `<div class="card card-body"><p class="memory-flag">${esc((err as Error).message)}</p></div>`;
    }
  };

  const reloadAll = async () => {
    await load(false);
    if (form.q.value.trim()) form.requestSubmit();
  };
  const create = container.querySelector<HTMLButtonElement>('#memory-new-btn');
  if (create && projectKey) create.onclick = () => openHandoff({ projectKey, guest }, () => void load(false));
  bindMemoryActions(list, () => load(false));
  bindMemoryActions(result, reloadAll);
  await load(false);
}
