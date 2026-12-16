import '../css/comment-inbox.css';
import { REACTIONS, isReaction, type Reaction } from '../../spec/comment-reactions.ts';
import {
  api,
  avatarHtml,
  esc,
  formatDateTime,
  formatRelativeTimeJa,
  icon,
  openModal,
  safeColor,
  setUnreadNotifications,
  beginUnreadRequest,
  type ApiError,
  state,
} from '../api.ts';
import { isImeComposing } from '../ime.ts';
import { reactionChoices, saveReaction } from './comment-reactions.ts';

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
  issue_id: number;
  reply_id: number | null;
  comment_id: number;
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
  if (card.reason === 'review' || card.review_requested) return '確認依頼';
  if (card.has_ball) return '自分のボール';
  return '';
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
    openModal(
      'コメント通知',
      `
    <div class="notif-tabs" role="group" aria-label="通知の絞り込み">
      <button type="button" class="notif-tab" data-filter="unread">未読 <span class="notif-tab-badge"></span></button>
      <button type="button" class="notif-tab" data-filter="attention">要確認 <span class="notif-tab-badge"></span></button>
      <button type="button" class="notif-tab" data-filter="read">既読</button>
      <button type="button" class="notif-tab" data-filter="responses">応答</button>
    </div>
    <div class="inbox-stage">
      <div class="inbox-toolbar">
        <span class="inbox-project">${esc(state.currentProject?.name || projectKey)}</span>
        <span class="inbox-scope" hidden>メンション・確認依頼・自分のボール</span>
        <span class="inbox-result" role="status"></span>
        <button type="button" class="inbox-back" title="既読・未読と応答を戻します。送信した返信は残ります" disabled>${icon('undo', 15)} ひとつ戻る</button>
      </div>
      <div class="inbox-responses" hidden></div>
      <div class="inbox-stack" aria-live="polite" aria-atomic="true"></div>
      <div class="inbox-error" role="alert" hidden></div>
      <div class="inbox-controls" hidden>
        <div class="inbox-reactions" role="group" aria-label="右スワイプで送る応答">
          ${reactionChoices()}
        </div>
        <div class="inbox-actions">
          <button type="button" class="btn" data-unread>${icon('chevronLeft')} <span></span></button>
          <button type="button" class="btn" data-reply>${icon('comment')} 返信</button>
          <button type="button" class="btn btn-primary" data-read><span></span> ${icon('chevronRight')}</button>
        </div>
      </div>
      <form class="inbox-reply" hidden>
        <label for="inbox-text"></label>
        <textarea class="form-control" rows="3" id="inbox-text" required></textarea>
        <div class="flex items-center justify-between gap-2">
          <button type="button" class="btn" data-cancel>キャンセル</button>
          <button type="submit" class="btn btn-primary">${icon('send', 15)} 返信して既読にする</button>
        </div>
      </form>
    </div>`,
      (dialog) => {
        const update = bindInbox(dialog, project, fetchPage, refresh);
        onCounts = update;
        dialog.addEventListener('close', () => {
          if (onCounts === update) onCounts = undefined;
        });
      }
    );
}

function bindInbox(dialog: HTMLDialogElement, project: string, fetchPage: (query: string) => Promise<Page>, refresh: () => Promise<void>) {
  const responses = dialog.querySelector<HTMLElement>('.inbox-responses')!;
  dialog.classList.add('comment-inbox');
  dialog.dataset.projectTheme = state.currentProject?.theme || 'indigo';
  const stack = dialog.querySelector<HTMLElement>('.inbox-stack')!;
  const error = dialog.querySelector<HTMLElement>('.inbox-error')!;
  const controls = dialog.querySelector<HTMLElement>('.inbox-controls')!;
  const form = dialog.querySelector<HTMLFormElement>('.inbox-reply')!;
  const text = form.querySelector('textarea')!;
  const back = dialog.querySelector<HTMLButtonElement>('.inbox-back')!;
  const reply = controls.querySelector<HTMLButtonElement>('[data-reply]')!;
  const choices = controls.querySelector<HTMLElement>('.inbox-reactions')!;
  const result = dialog.querySelector<HTMLElement>('.inbox-result')!;
  const readButton = controls.querySelector<HTMLButtonElement>('[data-read]')!;
  const tabs = dialog.querySelectorAll<HTMLButtonElement>('[data-filter]');
  let filter: Filter = 'unread';
  let cards: Card[] = [];
  let before: number | null = null;
  const operationId = () => crypto.getRandomValues(new Uint32Array(4)).join('-');
  let replyRequestId = '';
  let last: { card: Card; changed: boolean; sent?: Reaction; undoId?: string } | null = null;
  let selected: Reaction | undefined;
  let unread = 0;
  let attention = 0;
  let busy = false;
  let renderMarkdown: typeof import('../markdown.ts').renderMarkdown;

  function updateCounts(counts: Counts) {
    unread = counts.unreadCount;
    attention = counts.attentionCount;
    dialog.querySelector('[data-filter="unread"] span')!.textContent = String(unread);
    dialog.querySelector('[data-filter="attention"] span')!.textContent = String(attention);
    if (!cards.length && stack.querySelector('[data-refresh]')) draw();
  }

  function updateControls() {
    dialog.querySelector<HTMLElement>('.inbox-project')!.hidden = filter === 'attention';
    dialog.querySelector<HTMLElement>('.inbox-scope')!.hidden = filter !== 'attention';
    const showingResponses = filter === 'responses';
    dialog.querySelector<HTMLElement>('.inbox-toolbar')!.hidden = showingResponses;
    stack.hidden = showingResponses;
    responses.hidden = !showingResponses;
    responses.inert = busy;
    back.disabled = busy || !last || !form.hidden;
    tabs.forEach((tab) => {
      tab.disabled = busy || !form.hidden;
      tab.classList.toggle('active', tab.dataset.filter === filter);
      tab.setAttribute('aria-pressed', String(tab.dataset.filter === filter));
    });
    controls.hidden = !cards.length || !form.hidden;
    controls.inert = busy;
    form.inert = busy;
    if (!busy && dialog.open && !dialog.contains(document.activeElement)) {
      (form.hidden ? dialog : text).focus({ preventScroll: true });
    }
  }

  function message(content = '') {
    error.textContent = content;
    error.hidden = !content;
  }

  function selectReaction(emoji?: Reaction) {
    const card = cards[0];
    selected = emoji;
    choices.hidden = Boolean(card.is_read);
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
    if (!option || busy) return;
    const emoji = option.dataset.emoji;
    selectReaction(isReaction(emoji) && emoji !== selected ? emoji : undefined);
  };

  function draw() {
    const card = cards.at(0);
    const next = cards.at(1);
    stack.dataset.next = next ? `${next.issue_key}\n${next.issue_summary}` : '';
    stack.classList.toggle('has-more', cards.length > 1 || before !== null);
    if (!card) {
      const remaining = filter === 'attention' ? attention : filter === 'unread' ? unread : 0;
      const label = filter === 'attention' ? '要確認の未読コメント' : filter === 'read' ? '既読のコメント' : '未読のコメント';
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
      <article class="inbox-card" aria-label="${esc(card.issue_key)} のコメント">
        <div class="inbox-meta">
          <a href="/view/${encodeURIComponent(card.issue_key)}?comment=${Number(card.comment_id)}" target="_blank" rel="noopener">${esc(card.issue_key)} ${icon('externalLink', 13)}</a>
          ${card.status_name ? `<span class="pill pill-status" style="--pill:${safeColor(card.status_color)}">${esc(card.status_name)}</span>` : ''}
          ${card.is_internal ? `<span class="inbox-internal">${icon('lock', 13)} 社内メモ</span>` : ''}
          <time title="${esc(formatDateTime(card.created_at))}">${esc(formatRelativeTimeJa(card.created_at))}</time>
        </div>
        <h2>${esc(card.issue_summary)}</h2>
        <div class="inbox-author">
          ${avatarHtml(author, safeColor(card.sender_color))}
          <strong>${card.via_connector ? `${icon('sparkle', 14)} AI連携（${esc(author)}）` : esc(author)}</strong>
          ${card.guest_author_name ? '<span>外部共有</span>' : ''}
          ${reason ? `<span class="notif-count-pill">${reason}</span>` : ''}
        </div>
        <div class="md-body">${renderMarkdown(card.content, { allowExternalImages: false, diagrams: true })}</div>
        ${card.reply_id ? `<a class="inbox-reacted" href="/view/${encodeURIComponent(card.issue_key)}?comment=${card.reply_id}">返信済み ${icon('externalLink', 13)}</a>` : ''}
        ${isReaction(card.my_reaction) ? `<div class="inbox-reacted"><span role="img" aria-label="${REACTIONS[card.my_reaction]}">${card.my_reaction}</span> 送信済み</div>` : ''}
      </article>`;
    const article = stack.querySelector('article')!;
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
      (read) => advance(read)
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
        `${project}/comment-reactions${cursor ? `?before=${cursor}` : ''}`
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
      result.textContent = '';
    }
    cards = [];
    before = cursor;
    updateControls();
    message();
    stack.classList.remove('has-more');
    stack.innerHTML = '<div class="inbox-empty">読み込み中...</div>';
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
      cards = page.notifications;
      before = page.nextBefore;
      draw();
    } catch (err) {
      stack.innerHTML = '<div class="inbox-empty"><button type="button" class="btn">再試行</button></div>';
      stack.querySelector('button')!.onclick = () => load(cursor);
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
      if (busy || cards[0] !== card) return;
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
        cards[0] = latest;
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

  async function advance(read: boolean, content?: string) {
    const card = cards.at(0);
    if (!card || busy || (!form.hidden && !content)) return;
    busy = true;
    updateControls();
    message();
    result.textContent = '';
    const changed = Boolean(card.is_read) !== read;
    const sent = changed && read && !content && selected !== card.my_reaction ? selected : undefined;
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
      } else if (changed) {
        card.swipeRequestId ??= operationId();
        const saved = await saveReaction(card.issue_key, card.comment_id, sent ?? 'keep', {
          request_id: card.swipeRequestId,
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
      const article = stack.querySelector('article')!;
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        await article.animate(
          { transform: `translateX(${read ? 110 : -110}%) rotate(${read ? 8 : -8}deg)`, opacity: 0 },
          { duration: 160, easing: 'ease-in', fill: 'forwards' }
        ).finished;
      }
      last = { card, changed, sent };
      if (content) result.textContent = '返信しました';
      else if (sent) result.textContent = `${card.issue_key} に ${sent} を送信`;
      else if (changed) result.textContent = read ? '既読にしました' : '未読に戻しました';
      cards.shift();
      draw();
    } catch (err) {
      if ((err as ApiError).status === 409) showConflict(card, (err as Error).message);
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
      if (last.changed) {
        const { card, sent } = last;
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
      cards.unshift(last.card);
      last = null;
      draw();
    } catch (err) {
      message((err as Error).message);
    } finally {
      busy = false;
      updateControls();
    }
  };
  tabs.forEach((tab) => {
    tab.onclick = () => {
      filter = tab.dataset.filter as Filter;
      void load();
    };
  });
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
    if (event.ctrlKey || event.metaKey || (event.target as Element).closest('video, audio, pre')) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      void advance(event.key === 'ArrowRight');
    }
  };
  void load();
  return updateCounts;
}

function bindSwipe(card: HTMLElement, enabled: () => boolean, onSwipe: (read: boolean) => Promise<void>) {
  let start: { id: number; x: number; y: number } | null = null;
  const crossed = (dx: number, dy: number) => Math.abs(dx) > Math.max(50, card.clientWidth * 0.22) && Math.abs(dx) > Math.abs(dy) * 1.3;
  const reset = () => {
    start = null;
    card.style.removeProperty('transform');
    delete card.dataset.swipe;
  };
  card.onpointerdown = (e) => {
    if (!enabled() || !e.isPrimary || e.button !== 0 || (e.target as Element).closest('a, summary, video, audio, pre, table, img')) return;
    start = { id: e.pointerId, x: e.clientX, y: e.clientY };
    card.setPointerCapture(e.pointerId);
  };
  card.onpointermove = (e) => {
    if (!start || start.id !== e.pointerId) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) return reset();
    if (Math.abs(dx) < 6) {
      card.style.removeProperty('transform');
      delete card.dataset.swipe;
      return;
    }
    if (crossed(dx, dy)) card.dataset.swipe = dx > 0 ? 'read' : 'unread';
    else delete card.dataset.swipe;
    card.style.transform = `translateX(${dx}px) rotate(${dx / 25}deg)`;
  };
  card.onpointerup = (e) => {
    if (!start || start.id !== e.pointerId) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!crossed(dx, dy)) return reset();
    start = null;
    void onSwipe(dx > 0).finally(reset);
  };
  card.onpointercancel = card.onlostpointercapture = () => {
    if (start) reset();
  };
}
