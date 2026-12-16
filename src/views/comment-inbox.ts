import '../css/comment-inbox.css';
import { REACTIONS, isReaction, type Reaction } from '../../spec/comment-reactions.ts';
import {
  api,
  avatarHtml,
  esc,
  formatDateTime,
  formatMonthDayJa,
  navigate,
  toast,
  formatRelativeTimeJa,
  icon,
  openModal,
  safeColor,
  setUnreadNotifications,
  beginUnreadRequest,
  type ApiError,
  state,
} from '../api.ts';
import { projectSelect, refreshPersonalWork } from './personal-work.ts';
import { commentSnippet } from './comment-snippet.ts';
import { isImeComposing } from '../ime.ts';
import { reactionChoices, saveReaction } from './comment-reactions.ts';

type View = 'cards' | 'list';
type Filter = 'unread' | 'attention' | 'read' | 'responses';
type ReceivedResponse = {
  comment_id: number;
  issue_key: string;
  issue_summary: string;
  content: string;
  is_internal: number;
  sender_name: string;
  sender_color: string;
  responded_at: string;
  emoji: Reaction;
};
type Card = {
  id: number;
  issue_id: number | null;
  project_name: string | null;
  project_key: string | null;
  due_date: string | null;
  pinned: number;
  completed: number;
  work_version: number;
  reply_id: number | null;
  comment_id: number | null;
  my_reaction: Reaction | null;
  reason: string;
  review_requested: number;
  is_read: number;
  read_version: number;
  swipeRequestId?: string;
  content: string;
  is_internal: number;
  guest_author_name: string;
  sender_name: string | null;
  via_connector: number | null;
  sender_color: string | null;
  created_at: string;
  issue_key: string;
  issue_summary: string;
  status_name: string | null;
  status_color: string | null;
  has_ball: number;
};
type Counts = { unreadCount: number; attentionCount: number; unreadNotifications: number };
type Page = Counts & { notifications: Card[]; nextBefore: number | null };

function reasonLabel(card: Card) {
  if (card.reason === 'mention') return 'メンション';
  if (card.review_requested && card.reason === 'assign') return '担当・確認依頼';
  if (card.reason === 'review' || card.review_requested) return '確認依頼';
  if (card.reason === 'assign') return '担当に追加';
  if (card.reason === 'create') return '新規作成';
  if (card.has_ball) return '自分の番';
  return card.comment_id ? 'コメント' : '更新';
}

function inboxBody(projectKey?: string) {
  return `
    <div class="notif-tabs" role="group" aria-label="通知の絞り込み">
      <button type="button" class="notif-tab" data-filter="unread">未読 <span class="notif-tab-badge"></span></button>
      <button type="button" class="notif-tab" data-filter="attention">要確認 <span class="notif-tab-badge"></span></button>
      <button type="button" class="notif-tab" data-filter="read">既読</button>
      <button type="button" class="notif-tab" data-filter="responses">応答</button>
    </div>
    <div class="inbox-stage">
      <div class="inbox-toolbar">
        <span class="inbox-project">${projectKey ? esc(state.currentProject?.name || projectKey) : projectSelect('お知らせをプロジェクトで絞り込む', document.querySelector<HTMLSelectElement>('#personal-work select')?.value)}</span>
        <span class="inbox-scope" hidden>メンション・確認依頼・自分のボール</span>
        <span class="inbox-remaining"></span>
        <button type="button" class="inbox-back" title="既読・未読とピン留め、応答を戻します。送信した返信は残ります" disabled>${icon('undo', 15)} ひとつ戻る</button>
      </div>
      <div class="inbox-responses" hidden></div>
      <div class="inbox-list" hidden></div>
      <button type="button" class="inbox-read-all" hidden>${icon('check', 15)} <span></span></button>
      <div class="inbox-stack" aria-live="polite" aria-atomic="true"></div>
      <div class="inbox-error" role="alert" hidden></div>
      <div class="inbox-controls" hidden>
        <div class="inbox-response-row">
        <div class="inbox-reactions" role="group" aria-label="右スワイプで送る応答">
          ${reactionChoices()}
        </div>
        <button type="button" class="btn" data-reply>${icon('comment')} 返信</button></div>
        <div class="inbox-actions">
          <button type="button" class="btn" data-unread>${icon('chevronLeft')} <span></span></button>
          <button type="button" class="btn" data-pin>${icon('arrowUp')} ピン留め</button>
          <button type="button" class="btn btn-primary" data-read><span></span> ${icon('chevronRight')}</button>
        </div>
      </div>
      <div class="inbox-result" role="status"></div>
      <form class="inbox-reply" hidden>
        <label for="inbox-text"></label>
        <textarea class="form-control" rows="3" id="inbox-text" required></textarea>
        <div class="flex items-center justify-between gap-2">
          <button type="button" class="btn" data-cancel>キャンセル</button>
          <button type="submit" class="btn btn-primary">${icon('send', 15)} 返信して既読にする</button>
        </div>
      </form>
    </div>`;
}

function inboxUrl(dialog: HTMLDialogElement, query: string) {
  const key = dialog.querySelector('select')?.value;
  return '/api/notifications/inbox?' + query + (key ? '&project=' + encodeURIComponent(key) : '');
}

function issueUrl(card: Card) {
  return card.issue_key
    ? '/view/' + encodeURIComponent(card.issue_key) + (card.comment_id ? '?comment=' + Number(card.comment_id) : '')
    : card.project_key
      ? '/projects/' + encodeURIComponent(card.project_key)
      : '/';
}
function changeSummary(card: Card) {
  if (card.review_requested && card.reason === 'assign') return '担当者に追加され、確認を依頼されました。';
  if (card.reason === 'assign') return '担当者に追加されました。';
  if (card.reason === 'review') return '確認を依頼されました。';
  if (card.reason === 'ball') return 'あなたにボールが渡されました。';
  if (card.reason === 'create') return '課題が作成されました。';
  return card.issue_key ? '課題が更新されました。' : '新しいお知らせが届きました。';
}

export function toggleGlobalInbox(view: View, manage: () => void) {
  const existing = document.querySelector<HTMLDialogElement>('dialog.global-inbox[open]');
  if (existing) {
    if (existing.dataset.view === view) existing.close();
    else existing.querySelector<HTMLButtonElement>(`[data-mode="${view}"]`)?.click();
    return;
  }
  const dialog = document.createElement('dialog');
  dialog.className = 'global-inbox comment-inbox';
  dialog.tabIndex = -1;
  dialog.setAttribute('aria-label', 'お知らせ');
  dialog.dataset.view = view;
  dialog.innerHTML = `<div class="inbox-title"><h2>お知らせ</h2>
 <div class="inbox-modes"><button type="button" data-mode="list">${icon('list', 15)} 一覧</button>
 <button type="button" data-mode="cards">${icon('cards', 16)} カード</button></div>
 <button type="button" class="icon-btn" data-manage aria-label="通知設定・スヌーズ・一括既読" title="通知設定・スヌーズ・一括既読">${icon('sliders', 16)}</button>
 <button type="button" class="icon-btn" data-close aria-label="お知らせを閉じる">${icon('close', 18)}</button></div>
 ${inboxBody()}`;
  document.querySelector('.app-shell')!.append(dialog);
  dialog.show();
  dialog.querySelector<HTMLButtonElement>('[data-close]')!.onclick = () => dialog.close();
  dialog.querySelector<HTMLButtonElement>('[data-manage]')!.onclick = (event) => {
    event.stopPropagation();
    dialog.close();
    manage();
  };
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (!document.querySelector('dialog.global-inbox[open]'))
      document.querySelectorAll('.notification-switch button[aria-expanded]').forEach((btn) => btn.setAttribute('aria-expanded', 'false'));
  });
  let generation = 0;
  async function fetchPage(query: string): Promise<Page> {
    const current = ++generation;
    const order = beginUnreadRequest();
    const page: Page = await api(inboxUrl(dialog, query));
    if (current === generation) {
      setUnreadNotifications(page.unreadNotifications, order);
      if (dialog.open && dialog.isConnected) update(page);
    }
    return page;
  }
  async function refresh() {
    try {
      await fetchPage('limit=0');
    } catch (err) {
      toast(`未読件数を更新できませんでした（${(err as Error).message}）`, 'error');
    }
    document.getElementById('comment-inbox-trigger')?.dispatchEvent(new window.Event('refresh'));
  }
  const update = bindInbox(dialog, '', fetchPage, refresh);
}

export function mountCommentInbox(actions: HTMLElement, projectKey: string) {
  const project = `/api/projects/${encodeURIComponent(projectKey)}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'comment-inbox-trigger';
  button.className = 'btn-pill';
  button.setAttribute('aria-haspopup', 'dialog');
  button.innerHTML = `${icon('comment')} コメント通知 <span class="notif-count-pill" hidden></span>`;
  actions.prepend(button);
  const badge = button.querySelector('span')!;
  let revision = 0;
  let onCounts: ((counts: Counts) => void) | undefined;
  async function fetchPage(query: string): Promise<Page> {
    const current = ++revision;
    const order = beginUnreadRequest();
    const page: Page = await api(`${project}/comment-notifications?${query}`);
    if (current === revision && button.isConnected && setUnreadNotifications(page.unreadNotifications, order)) {
      button.removeAttribute('title');
      badge.hidden = page.unreadCount === 0;
      badge.textContent = String(page.unreadCount);
      button.setAttribute('aria-label', `コメント通知、未読${page.unreadCount}件`);
      onCounts?.(page);
    }
    return page;
  }

  async function refresh() {
    if (!button.isConnected) {
      document.getElementById('comment-inbox-trigger')?.dispatchEvent(new window.Event('refresh'));
      return;
    }
    const current = revision + 1;
    try {
      await fetchPage('limit=0');
    } catch (err) {
      if (current !== revision) return;
      badge.hidden = true;
      button.removeAttribute('aria-label');
      button.title = `未読件数の取得に失敗しました。開いて再試行します（${(err as Error).message}）`;
    }
  }
  button.addEventListener('refresh', refresh);
  void refresh();
  button.onclick = () =>
    openModal('コメント通知', inboxBody(projectKey), (dialog) => {
      const update = bindInbox(dialog, project, fetchPage, refresh);
      onCounts = update;
      dialog.addEventListener('close', () => {
        if (onCounts === update) onCounts = undefined;
      });
    });
}

function bindInbox(dialog: HTMLDialogElement, project: string, fetchPage: (query: string) => Promise<Page>, refresh: () => Promise<void>) {
  const responses = dialog.querySelector<HTMLElement>('.inbox-responses')!;
  dialog.classList.add('comment-inbox');
  dialog.dataset.projectTheme = state.currentProject?.theme || 'indigo';
  const list = dialog.querySelector<HTMLElement>('.inbox-list')!;
  const scope = dialog.querySelector('select');
  const pin = dialog.querySelector<HTMLButtonElement>('[data-pin]')!;
  const readAll = dialog.querySelector<HTMLButtonElement>('.inbox-read-all')!;
  const remainingLabel = dialog.querySelector<HTMLElement>('.inbox-remaining')!;
  let view: View = dialog.dataset.view === 'list' ? 'list' : 'cards';
  const stack = dialog.querySelector<HTMLElement>('.inbox-stack')!;
  const error = dialog.querySelector<HTMLElement>('.inbox-error')!;
  const controls = dialog.querySelector<HTMLElement>('.inbox-controls')!;
  const form = dialog.querySelector<HTMLFormElement>('.inbox-reply')!;
  const text = form.querySelector('textarea')!;
  const back = dialog.querySelector<HTMLButtonElement>('.inbox-back')!;
  const reply = controls.querySelector<HTMLButtonElement>('[data-reply]')!;
  const choices = controls.querySelector<HTMLElement>('.inbox-reactions')!;
  const responseRow = choices.parentElement!;
  const result = dialog.querySelector<HTMLElement>('.inbox-result')!;
  const readButton = controls.querySelector<HTMLButtonElement>('[data-read]')!;
  const tabs = dialog.querySelectorAll<HTMLButtonElement>('[data-filter]');
  let filter: Filter = 'unread';
  let cards: Card[] = [];
  let before: number | null = null;
  const operationId = () => crypto.getRandomValues(new Uint32Array(4)).join('-');
  let replyRequestId = '';
  let last: { card: Card; changed: boolean; sent?: Reaction; undoId?: string; index: number; workVersion?: number } | null = null;
  let selected: Reaction | undefined;
  let unread = 0;
  let attention = 0;
  let skipped = 0;
  let busy = false;
  const pendingWork = new Set<number>();
  let renderMarkdown: typeof import('../markdown.ts').renderMarkdown;

  function updateCounts(counts: Counts) {
    unread = counts.unreadCount;
    attention = counts.attentionCount;
    dialog.querySelector('[data-filter="unread"] span')!.textContent = String(unread);
    dialog.querySelector('[data-filter="attention"] span')!.textContent = String(attention);
    if (!cards.length && (stack.querySelector('[data-refresh]') || list.querySelector('[data-refresh]'))) draw();
    updateRemaining();
  }
  function updateRemaining() {
    const count = filter === 'attention' ? attention : filter === 'unread' ? unread : 0;
    const remaining = before === null ? Math.min(count, cards.length) : Math.max(0, count - skipped);
    remainingLabel.textContent = view === 'cards' && remaining && cards.length ? `残り ${remaining}件` : '';
    readAll.hidden = view !== 'list' || !count || !cards.length;
    readAll.querySelector('span')!.textContent =
      `${scope?.value ? 'このプロジェクトの' : ''}${filter === 'attention' ? '要確認' : '未読'} ${count}件をすべて既読にする`;
  }

  function refreshChangedWork() {
    if (busy || !form.hidden || !pendingWork.size) return;
    const affected = cards.some((card) => card.issue_id !== null && pendingWork.has(card.issue_id));
    pendingWork.clear();
    if (affected && dialog.open && dialog.isConnected) void load();
  }

  function updateControls() {
    const showingResponses = filter === 'responses';
    const listing = view === 'list' && !showingResponses && form.hidden;
    const locked = busy || !form.hidden;
    const isGlobal = !project;
    if (scope) scope.disabled = locked;
    dialog.querySelector<HTMLElement>('.inbox-project')!.hidden = !isGlobal && filter === 'attention';
    dialog.querySelector<HTMLElement>('.inbox-scope')!.hidden = isGlobal || filter !== 'attention';
    dialog.querySelector<HTMLElement>('.inbox-toolbar')!.hidden = showingResponses && !isGlobal;
    dialog.dataset.view = view;
    dialog.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((option) => {
      option.disabled = locked;
      option.setAttribute('aria-pressed', String(option.dataset.mode === view));
    });
    if (isGlobal && dialog.isConnected && dialog.open) {
      document.getElementById('nav-card-btn')?.setAttribute('aria-expanded', String(view === 'cards'));
      document.getElementById('nav-notif-btn')?.setAttribute('aria-expanded', String(view === 'list'));
      dialog.querySelector<HTMLButtonElement>('[data-manage]')!.disabled = locked;
    }
    stack.hidden = showingResponses || listing;
    list.hidden = !listing;
    list.inert = busy;
    readAll.disabled = locked;
    updateRemaining();
    responses.hidden = !showingResponses;
    responses.inert = busy;
    back.disabled = locked || !last;
    back.hidden = showingResponses;
    tabs.forEach((tab) => {
      tab.disabled = locked;
      tab.classList.toggle('active', tab.dataset.filter === filter);
      tab.setAttribute('aria-pressed', String(tab.dataset.filter === filter));
    });
    controls.hidden = !cards.length || !form.hidden || listing;
    controls.inert = busy;
    responseRow.inert = busy;
    responseRow.hidden = !form.hidden || !cards[0]?.comment_id;
    form.inert = busy;
    if (
      !busy &&
      dialog.open &&
      dialog.isConnected &&
      (!dialog.contains(document.activeElement) || document.activeElement === document.body)
    ) {
      (form.hidden ? dialog : text).focus({ preventScroll: true });
    }
    refreshChangedWork();
  }

  function message(content = '') {
    error.textContent = content;
    error.hidden = !content;
  }

  function selectReaction(emoji?: Reaction) {
    const card = cards[0];
    selected = emoji;
    choices.hidden = Boolean(card.is_read || !card.comment_id);
    reply.hidden = !card.comment_id;
    responseRow.hidden = !card.comment_id || !form.hidden;
    pin.disabled = !card.issue_id;
    pin.innerHTML = icon('arrowUp', 15) + (card.pinned && !card.completed ? ' ピン済み' : ' ピン留め');
    pin.title = card.issue_id ? '既読にして自分の仕事だけに保存' : '課題のないお知らせです';
    for (const option of choices.querySelectorAll('button')) {
      option.setAttribute('aria-pressed', String(option.dataset.emoji === emoji));
    }
    const send = emoji && emoji !== card.my_reaction;
    const action = send ? emoji : card.is_read ? '次へ' : '既読';
    stack.querySelector('article')!.dataset.right = action;
    readButton.querySelector('span')!.textContent = send ? `${emoji} 送って既読` : card.is_read ? '次へ' : '既読にする';
    if (send) readButton.setAttribute('aria-label', `${REACTIONS[emoji]}を送って既読にする`);
    else readButton.removeAttribute('aria-label');
  }

  choices.onclick = (event) => {
    const option = (event.target as Element).closest('button');
    if (!option || busy || !cards[0]?.comment_id) return;
    const emoji = option.dataset.emoji;
    selectReaction(isReaction(emoji) && emoji !== selected ? emoji : undefined);
  };

  function drawList() {
    const scroll = list.scrollTop;
    list.innerHTML =
      cards
        .map((card, index) => {
          const author = card.guest_author_name || card.sender_name || 'システム';
          const link = issueUrl(card);
          const saved = card.pinned && !card.completed;
          return `<div class="inbox-item ${card.is_read ? '' : 'unread'}">
       ${avatarHtml(author, safeColor(card.sender_color))}
       <div><a href="${link}" data-nav="${link}" data-open="${index}">
       <div class="inbox-author"><strong>${esc(author)}</strong>${card.via_connector ? '<span>AI連携</span>' : ''}<span>${esc(reasonLabel(card))}</span><time>${esc(formatRelativeTimeJa(card.created_at))}</time></div>
       <b>${esc(card.issue_key || card.project_name || '')}　${esc(card.issue_summary || reasonLabel(card))}</b>
       <p>${card.is_internal ? '社内メモ · ' : ''}${esc(card.content ? commentSnippet(card.content) : changeSummary(card))}</p></a>
       <div class="inbox-item-buttons">
       <button type="button" data-toggle="${index}">${icon('mail', 13)} ${card.is_read ? '未読に戻す' : '既読にする'}</button>
       ${card.issue_id ? `<button type="button" data-save="${index}">${icon(saved ? 'pinOff' : 'pin', 13)} ${saved ? 'ピンを外す' : 'ピン留め'}</button>` : ''}
       ${card.comment_id ? `<button type="button" data-answer="${index}">${icon('comment', 13)} 返信</button>` : ''}
       </div></div></div>`;
        })
        .join('') + (before !== null ? '<button type="button" data-more class="btn">さらに表示</button>' : '');
    if (!cards.length && before === null) {
      list.innerHTML = `<div class="inbox-empty">${icon('check', 22)}${filter === 'read' ? '既読' : filter === 'attention' ? '要確認' : '未読'}のお知らせはありません<button data-refresh class="btn">再読み込み</button></div>`;
    }
    list.scrollTop = scroll;
  }

  function draw() {
    const card = cards.at(0);
    updateRemaining();
    if (view === 'list' && form.hidden) return drawList();
    const next = cards.at(1);
    stack.dataset.next = next ? `${next.issue_key}\n${next.issue_summary}` : '';
    stack.classList.toggle('has-more', cards.length > 1 || before !== null);
    if (!card) {
      const remaining = filter === 'attention' ? attention : filter === 'unread' ? unread : 0;
      const noun = project ? 'コメント' : 'お知らせ';
      const label = filter === 'attention' ? '要確認の未読' + noun : filter === 'read' ? '既読の' + noun : '未読の' + noun;
      stack.innerHTML = `<div class="inbox-empty">
        ${icon('check', 28)}
        <strong>${remaining || last ? 'ここまで確認しました' : `${label}はありません`}</strong>
        ${remaining ? `<span>${label}が${remaining}件残っています</span>` : ''}
        <button type="button" class="btn" data-refresh>${remaining ? '残りを確認する' : '再読み込み'}</button>
      </div>`;
      stack.querySelector('button')!.onclick = () => load();
      return;
    }
    const author = card.guest_author_name || card.sender_name || 'システム';
    const reason = reasonLabel(card);
    stack.innerHTML = `
      <article class="inbox-card" aria-label="${esc(card.issue_key || card.project_name || 'お知らせ')} ${esc(reason)}">
        <div class="inbox-meta">
          ${!project && card.project_name ? `<span class="inbox-origin">${esc(card.project_name)}</span>` : ''}
          ${card.issue_key ? `<a href="${issueUrl(card)}" target="_blank" rel="noopener">${esc(card.issue_key)} ${icon('externalLink', 13)}</a>` : ''}
          ${card.status_name ? `<span class="pill pill-status" style="--pill:${safeColor(card.status_color)}">${esc(card.status_name)}</span>` : ''}
          ${card.is_internal ? `<span class="inbox-internal">${icon('lock', 13)} 社内メモ</span>` : ''}
          <time title="${esc(formatDateTime(card.created_at))}">${esc(formatRelativeTimeJa(card.created_at))}</time>
        </div>
        <h2>${esc(card.issue_summary || reason)}</h2>
        <div class="inbox-author">
          ${avatarHtml(author, safeColor(card.sender_color))}
          <strong>${card.via_connector ? `${icon('sparkle', 14)} AI連携（${esc(author)}）` : esc(author)}</strong>
          ${card.guest_author_name ? '<span>外部共有</span>' : ''}
          <span class="notif-count-pill">${reason}</span>
        </div>
        <div class="md-body">${card.comment_id ? renderMarkdown(card.content, { allowExternalImages: false, diagrams: true }) : esc(changeSummary(card))}</div>
        ${card.reply_id ? `<a class="inbox-reacted" href="/view/${encodeURIComponent(card.issue_key)}?comment=${card.reply_id}">返信済み ${icon('externalLink', 13)}</a>` : ''}
        ${isReaction(card.my_reaction) ? `<div class="inbox-reacted"><span role="img" aria-label="${REACTIONS[card.my_reaction]}">${card.my_reaction}</span> 送信済み</div>` : ''}
        ${
          card.issue_id
            ? `<div class="inbox-work-preview">
        <div>${icon('pin', 14)} ${card.pinned && !card.completed ? '自分の仕事にピン留め済み' : card.has_ball && !card.completed ? '自分の仕事・自分の番' : '自分の仕事にピン留め'}
        ${card.due_date ? `<span>${icon('calendar', 13)} ${esc(formatMonthDayJa(card.due_date))}</span>` : ''}</div>
        <strong>${esc(card.issue_key)}　${esc(card.issue_summary)}</strong></div>`
            : ''
        }
      </article>`;
    const article = stack.querySelector('article')!;
    article.insertBefore(responseRow, article.querySelector('.inbox-work-preview'));
    article.querySelectorAll('a').forEach((a) => {
      a.removeAttribute('data-nav');
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    });
    controls.querySelector('[data-unread] span')!.textContent = card.is_read ? '未読に戻す' : '未読のまま';
    selectReaction();
    bindSwipe(
      article,
      () => !busy && form.hidden === true,
      (dir) => advance(dir !== 'left', undefined, dir === 'up' ? true : undefined)
    );
  }

  async function loadResponses(cursor: number | null) {
    if (!cursor) {
      responses.innerHTML = '<h2>自分のコメントへの応答</h2><div class="response-list"></div>';
    }
    const list = responses.querySelector<HTMLElement>('.response-list')!;
    const more = responses.querySelector('button') ?? document.createElement('button');
    more.type = 'button';
    more.className = 'btn';
    more.textContent = '読み込み中…';
    responses.append(more);
    try {
      const page: { reactions: ReceivedResponse[]; nextBefore: number | null } = await api(
        project
          ? `${project}/comment-reactions${cursor ? `?before=${cursor}` : ''}`
          : inboxUrl(dialog, `filter=responses${cursor ? `&before=${cursor}` : ''}`)
      );
      for (const row of page.reactions) {
        if (!isReaction(row.emoji)) continue;
        list.insertAdjacentHTML(
          'beforeend',
          `
          <a href="/view/${encodeURIComponent(row.issue_key)}?comment=${Number(row.comment_id)}" target="_blank" rel="noopener">
            <div>${avatarHtml(row.sender_name, safeColor(row.sender_color))}
              <strong>${esc(row.sender_name)}</strong><span role="img" aria-label="${REACTIONS[row.emoji]}">${row.emoji}</span>
              <time title="${esc(formatDateTime(row.responded_at))}">${esc(formatRelativeTimeJa(row.responded_at))}</time>
            </div>
            <strong>${esc(row.issue_key)}　${esc(row.issue_summary)} ${icon('externalLink', 12)}</strong>
            <p>${row.is_internal ? '社内メモ · ' : ''}${esc(row.content)}</p>
          </a>`
        );
      }
      if (!list.children.length) list.textContent = '届いた応答はありません';
      if (page.nextBefore) {
        more.textContent = 'さらに表示';
        more.onclick = () => load(page.nextBefore);
      } else more.remove();
    } catch (err) {
      more.textContent = '再試行';
      more.onclick = () => load(cursor);
      message((err as Error).message);
    }
  }

  async function load(cursor: number | null = null) {
    if (busy) return;
    busy = true;
    if (cursor === null) {
      last = null;
      skipped = 0;
      result.textContent = '';
    }
    const append = view === 'list' && cursor !== null;
    if (!append) cards = [];
    selected = undefined;
    before = cursor;
    updateControls();
    message();
    stack.classList.remove('has-more');
    if (!append) {
      stack.innerHTML = '<div class="inbox-empty">読み込み中...</div>';
      list.innerHTML = view === 'list' ? stack.innerHTML : '';
      list.scrollTop = 0;
    }
    try {
      if (filter === 'responses') {
        await loadResponses(cursor);
        return;
      }
      const [page, markdown] = await Promise.all([
        fetchPage(`filter=${filter}${cursor ? `&before=${cursor}` : ''}`),
        import('../markdown.ts'),
      ]);
      if (!dialog.open || !dialog.isConnected) return;
      renderMarkdown = markdown.renderMarkdown;
      cards = append ? [...cards, ...page.notifications] : page.notifications;
      before = page.nextBefore;
      draw();
    } catch (err) {
      const target = view === 'list' ? list : stack;
      if (!append) {
        target.innerHTML = '<div class="inbox-empty"><button type="button" class="btn">再試行</button></div>';
        target.querySelector('button')!.onclick = () => load(cursor);
      }
      message((err as Error).message);
    } finally {
      busy = false;
      updateControls();
    }
  }

  function showConflict(card: Card, reason: string) {
    message(reason);
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.className = 'btn';
    reload.dataset.reloadCard = '';
    reload.textContent = '最新の状態を確認';
    error.append(' ', reload);
    reload.onclick = async () => {
      if (busy || !cards.includes(card)) return;
      busy = true;
      reload.disabled = true;
      updateControls();
      try {
        const page = await fetchPage(`notification_id=${card.id}&limit=1`);
        if (!dialog.open || !dialog.isConnected) return;
        const latest = page.notifications.at(0);
        if (latest?.id !== card.id || latest.comment_id !== card.comment_id || latest.is_internal !== card.is_internal) {
          message('元のコメントを同じ公開範囲で取得できませんでした。');
          return;
        }
        cards[cards.indexOf(card)] = latest;
        syncWork(latest);
        last = null;
        if (!form.hidden) replyRequestId = operationId();
        message();
        draw();
        result.textContent = latest.is_read ? '更新しました（既読）' : '更新しました（未読）';
      } catch (err) {
        showConflict(card, (err as Error).message);
      } finally {
        busy = false;
        updateControls();
      }
    };
  }

  function syncWork(card: Card) {
    for (const other of cards) {
      if (other.issue_id === card.issue_id) {
        other.work_version = card.work_version;
        other.completed = card.completed;
        other.pinned = card.pinned;
      }
    }
  }
  async function saveState(card: Card, read: boolean, work?: { pinned: boolean; completed: boolean; version: number }) {
    const saved = await api(`/api/notifications/${card.id}/state`, {
      method: 'POST',
      body: {
        if_read_version: card.read_version,
        is_read: read,
        ...(work ? { pinned: work.pinned, completed: work.completed, if_work_version: work.version } : {}),
      },
    });
    card.read_version = saved.read_version;
    if (work) {
      syncWork({ ...card, work_version: saved.work_version, pinned: Number(work.pinned), completed: Number(work.completed) });
      refreshPersonalWork();
    }
    void refresh();
    return saved.work_version;
  }

  async function advance(read: boolean, content?: string, savePin?: boolean, index = 0) {
    const source = cards.at(index);
    if (!source || busy || (!form.hidden && !content) || (savePin !== undefined && !source.issue_id)) return;
    const card = { ...source };
    const pinAction = savePin !== undefined;
    let workVersion: number | undefined;
    busy = true;
    updateControls();
    message();
    result.textContent = '';
    const changed = Boolean(card.is_read) !== read;
    const sent = !pinAction && changed && read && !content && selected !== card.my_reaction ? selected : undefined;
    try {
      if (content) {
        const saved = await api(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
          method: 'POST',
          body: {
            content,
            request_id: replyRequestId,
            if_read_version: card.read_version,
            is_internal: Boolean(card.is_internal),
            notification_id: card.id,
            last_reply_id: card.reply_id ?? 0,
          },
        });
        card.reply_id = saved.commentId;
        card.read_version = saved.read_version;
        text.value = '';
        form.hidden = true;
        if (saved.undoable === false) {
          if (!dialog.open || !dialog.isConnected) {
            void refresh();
            return;
          }
          busy = false;
          await load();
          result.textContent = '返信済みです';
          return;
        }
        void refresh();
      } else if (pinAction || (changed && !card.comment_id)) {
        workVersion = await saveState(
          card,
          read,
          pinAction ? { pinned: savePin, completed: false, version: card.work_version } : undefined
        );
      } else if (changed && card.comment_id) {
        source.swipeRequestId ??= operationId();
        const saved = await saveReaction(card.issue_key, card.comment_id, sent ?? 'keep', {
          request_id: source.swipeRequestId,
          if_read_version: card.read_version,
          notification_id: card.id,
          is_read: read,
          if_emoji: sent ? (card.my_reaction ?? 'none') : undefined,
        });
        card.swipeRequestId = undefined;
        card.read_version = saved.read_version;
        void refresh();
      }
      if (!dialog.open || !dialog.isConnected) return;
      const article = stack.querySelector('article');
      if (view === 'cards' && article && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        await article.animate(
          {
            transform: pinAction ? 'translateY(-105%) scale(.98)' : `translateX(${read ? 110 : -110}%) rotate(${read ? 8 : -8}deg)`,
            opacity: 0,
          },
          { duration: 160, easing: 'ease-in', fill: 'forwards' }
        ).finished;
      }
      last = { card, changed, sent, index, workVersion };
      if (pinAction) {
        result.textContent = savePin ? '「自分の仕事」にピン留めしました' : 'ピン留めを外しました';
        const issueId = card.issue_id;
        if (savePin && issueId) {
          const show = document.createElement('button');
          show.type = 'button';
          show.className = 'inbox-show-work';
          show.textContent = '仕事を見る';
          show.onclick = () => {
            dialog.close();
            if (document.getElementById('personal-work')) {
              refreshPersonalWork({ project: scope?.value || '', reveal: issueId });
            } else navigate('/?work=' + issueId);
          };
          result.append(show);
        }
      } else if (content) result.textContent = '返信しました';
      else if (sent) result.textContent = `${card.issue_key} に ${sent} を送信`;
      else if (changed) result.textContent = read ? '既読にしました' : '未読に戻しました';
      else if (!read) {
        skipped++;
        result.textContent = '未読のまま残しました。次に開くと再表示されます';
      }
      if (view === 'list' && !changed && pinAction) last.index = -1;
      else cards.splice(index, 1);
      draw();
    } catch (err) {
      if ((err as ApiError).status === 409) showConflict(source, (err as Error).message);
      else message((err as Error).message);
      return;
    } finally {
      busy = false;
      updateControls();
    }
    if (!cards.length && before !== null) await load(before);
  }

  back.onclick = async () => {
    if (busy || !last) return;
    busy = true;
    updateControls();
    message();
    try {
      if (last.workVersion !== undefined || (last.changed && !last.card.comment_id)) {
        const { card, workVersion } = last;
        const updated = await saveState(
          card,
          !!card.is_read,
          workVersion !== undefined ? { pinned: !!card.pinned, completed: !!card.completed, version: workVersion } : undefined
        );
        if (updated !== undefined) card.work_version = updated;
      } else if (last.changed) {
        const { card, sent } = last;
        if (!card.comment_id) return;
        last.undoId ??= operationId();
        const saved = await saveReaction(card.issue_key, card.comment_id, sent ? (card.my_reaction ?? 'none') : 'keep', {
          notification_id: card.id,
          is_read: Boolean(card.is_read),
          if_emoji: sent,
          if_read_version: card.read_version,
          undo_id: last.undoId,
        });
        card.read_version = saved.read_version;
        void refresh();
      }
      if (!dialog.open || !dialog.isConnected) return;
      result.textContent = '';
      if (!last.changed && !last.card.is_read && last.workVersion === undefined) skipped = Math.max(0, skipped - 1);
      if (last.index < 0) {
        const id = last.card.id;
        const source = cards.find((c) => c.id === id);
        if (source) Object.assign(source, last.card);
      } else cards.splice(last.index, 0, last.card);
      last = null;
      draw();
    } catch (err) {
      message((err as Error).message);
    } finally {
      busy = false;
      updateControls();
    }
  };
  if (scope) {
    scope.onchange = () => {
      if (busy || !form.hidden) return;
      refreshPersonalWork({ project: scope.value });
      if (filter === 'responses') void refresh();
      void load();
    };
    dialog.addEventListener('workchanged', (event) => {
      pendingWork.add((event as CustomEvent<number>).detail);
      refreshChangedWork();
    });
  }
  dialog.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
    btn.onclick = () => {
      if (busy || !form.hidden || btn.dataset.mode === view) return;
      view = btn.dataset.mode === 'list' ? 'list' : 'cards';
      void load();
    };
  });
  readAll.onclick = async () => {
    if (busy || !form.hidden || view !== 'list' || (filter !== 'attention' && filter !== 'unread')) return;
    busy = true;
    updateControls();
    message();
    try {
      const query = new URLSearchParams({ filter });
      if (scope?.value) query.set('project', scope.value);
      // An older Worker ignores query parameters on read-all. A separate path fails closed on rollback.
      const target = scope?.value || filter === 'attention' ? 'read-filtered?' + query : 'read-all';
      await api('/api/notifications/' + target, { method: 'POST' });
      document.getElementById('comment-inbox-trigger')?.dispatchEvent(new window.Event('refresh'));
    } catch (err) {
      message((err as Error).message);
      return;
    } finally {
      busy = false;
      updateControls();
    }
    await load();
  };
  list.onclick = (event) => {
    if (busy || !form.hidden) return;
    const target = (event.target as Element).closest<HTMLElement>('a,button');
    if (!target) return;
    const data = target.dataset;
    if ('more' in data || 'refresh' in data) {
      void load('more' in data ? before : null);
      return;
    }
    const index = Number(data.toggle ?? data.save ?? data.answer ?? data.open);
    const card = cards.at(index);
    if (!card) return;
    if ('open' in data) {
      if (!card.is_read) void advance(true, undefined, undefined, index);
    } else if ('toggle' in data) void advance(!card.is_read, undefined, undefined, index);
    else if ('save' in data) {
      const adding = !card.pinned || !!card.completed;
      void advance(adding || !!card.is_read, undefined, adding, index);
    } else if ('answer' in data) {
      cards.splice(index, 1);
      cards.unshift(card);
      view = 'cards';
      draw();
      reply.click();
    }
  };
  tabs.forEach((tab) => {
    tab.onclick = () => {
      filter = tab.dataset.filter as Filter;
      void load();
    };
  });
  pin.onclick = () => advance(true, undefined, true);
  readButton.onclick = () => advance(true);
  controls.querySelector<HTMLButtonElement>('[data-unread]')!.onclick = () => advance(false);
  reply.onclick = () => {
    replyRequestId = operationId();
    form.hidden = false;
    form.querySelector('label')!.textContent = cards.at(0)?.is_internal ? '社内メモで返信（ゲストには非公開）' : '課題にコメントを追加';
    updateControls();
    text.focus();
  };
  form.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = () => {
    text.value = '';
    form.hidden = true;
    updateControls();
    reply.focus();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const content = text.value.trim();
    if (content) void advance(true, content);
  };
  dialog.onkeydown = (event) => {
    event.stopPropagation();
    if (isImeComposing(event) || event.repeat || event.altKey || event.shiftKey) return;
    if (!form.hidden) {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        form.requestSubmit();
      }
      return;
    }
    if (event.ctrlKey || event.metaKey || (event.target as Element).closest('video, audio, pre, select')) return;
    if (event.key === 'Escape' && !project) {
      dialog.close();
      return;
    }
    if (event.key.toLowerCase() === 'z' && !back.disabled) {
      event.preventDefault();
      back.click();
      return;
    }
    if (view === 'list') return;
    if (event.key === 'ArrowUp' && cards[0]?.issue_id) {
      event.preventDefault();
      void advance(true, undefined, true);
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      void advance(event.key === 'ArrowRight');
    }
  };
  void load();
  return updateCounts;
}

type Swipe = 'left' | 'right' | 'up';
function bindSwipe(card: HTMLElement, enabled: () => boolean, onSwipe: (direction: Swipe) => Promise<void>) {
  let start: { id: number; x: number; y: number; scroll: boolean } | null = null;
  const reset = () => {
    start = null;
    card.style.removeProperty('transform');
    delete card.dataset.swipe;
  };
  const direction = (dx: number, dy: number): Swipe | undefined => {
    const x = Math.abs(dx),
      y = Math.abs(dy);
    if (x > Math.max(50, card.clientWidth * 0.22) && x > y * 1.3) return dx > 0 ? 'right' : 'left';
    if (!start?.scroll && -dy > Math.max(48, Math.min(84, card.clientHeight * 0.2)) && y > x * 1.3) return 'up';
  };
  const overflow = () => card.classList.toggle('scrollable', card.scrollHeight > card.clientHeight + 2);
  overflow();
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => {
      if (!card.isConnected) observer.disconnect();
      else overflow();
    });
    observer.observe(card);
    observer.observe(card.querySelector('.md-body')!);
  }
  card.onpointerdown = (e) => {
    const target = e.target as Element;
    if (!enabled() || !e.isPrimary || e.button !== 0 || target.closest('a,button,summary,video,audio,pre,table,img')) return;
    const scroll = e.pointerType === 'touch' && card.classList.contains('scrollable') && !target.closest('.inbox-meta,h2,.inbox-author');
    start = { id: e.pointerId, x: e.clientX, y: e.clientY, scroll };
    card.setPointerCapture(e.pointerId);
  };
  card.onpointermove = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x,
      dy = e.clientY - start.y;
    const dir = direction(dx, dy);
    if (dir) card.dataset.swipe = dir === 'up' ? 'pin' : dir === 'left' ? 'unread' : 'read';
    else delete card.dataset.swipe;
    const upward = !start.scroll && -dy > Math.abs(dx) * 1.3;
    card.style.transform = upward
      ? `translateY(${dy * 0.8}px)`
      : Math.abs(dx) > Math.abs(dy) * 1.3
        ? `translateX(${dx}px) rotate(${dx / 25}deg)`
        : '';
  };
  card.onpointerup = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dir = direction(e.clientX - start.x, e.clientY - start.y);
    if (!dir) return reset();
    start = null;
    void onSwipe(dir).finally(reset);
  };
  card.onpointercancel = card.onlostpointercapture = () => {
    if (start) reset();
  };
}
