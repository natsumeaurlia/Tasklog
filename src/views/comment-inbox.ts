import '../css/comment-inbox.css';
import { EMOJI, REACTIONS, isReaction, type Reaction } from '../../spec/comment-reactions.ts';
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
  state,
} from '../api.ts';
import { isImeComposing } from '../ime.ts';
import { reactionChoices, saveReaction } from './comment-reactions.ts';

type Filter = 'unread' | 'attention' | 'read';
type Card = {
  id: number;
  comment_id: number;
  my_reaction: Reaction | null;
  reason: string;
  is_read: number;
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
type Page = { notifications: Card[]; nextBefore: number | null; unreadCount: number; attentionCount: number; unreadNotifications: number };

function reasonLabel(card: Card) {
  if (card.reason === 'mention') return 'メンション';
  if (card.reason === 'review') return '確認依頼';
  if (card.has_ball) return '自分のボール';
  return '';
}

export function mountCommentInbox(actions: HTMLElement, projectKey: string) {
  const path = `/api/projects/${encodeURIComponent(projectKey)}/comment-notifications`;
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'comment-inbox-trigger';
  button.className = 'btn-pill';
  button.setAttribute('aria-haspopup', 'dialog');
  button.innerHTML = `${icon('comment')} コメント通知 <span class="notif-count-pill" hidden></span>`;
  actions.prepend(button);
  const badge = button.querySelector('span')!;
  let revision = 0;
  function showCount(count: number) {
    revision++;
    button.removeAttribute('title');
    badge.hidden = count === 0;
    badge.textContent = String(count);
    button.setAttribute('aria-label', `コメント通知、未読${count}件`);
  }
  async function refresh() {
    const current = ++revision;
    try {
      const counts = await api(`${path}?limit=0`);
      if (current === revision && button.isConnected) {
        showCount(counts.unreadCount);
        setUnreadNotifications(counts.unreadNotifications);
      }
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
    </div>
    <div class="inbox-stage">
      <div class="inbox-toolbar">
        <span class="inbox-project">${esc(state.currentProject?.name || projectKey)}</span>
        <span class="inbox-scope" hidden>メンション・確認依頼・自分のボール</span>
        <span class="inbox-result" role="status"></span>
        <button type="button" class="inbox-back" title="既読・未読とリアクションを戻します。送信した返信は残ります" disabled>${icon('undo', 15)} ひとつ戻る</button>
      </div>
      <div class="inbox-stack" aria-live="polite" aria-atomic="true"></div>
      <div class="inbox-error" role="alert" hidden></div>
      <div class="inbox-controls" hidden>
        <div class="inbox-reactions reaction-options" role="group" aria-label="右スワイプで送るリアクション">
          ${reactionChoices()}
          <button type="button" class="reaction-option" data-emoji="none">既読のみ</button>
        </div>
        <div class="inbox-actions">
          <button type="button" class="btn" data-unread>${icon('chevronLeft')} <span></span></button>
          <button type="button" class="btn" data-reply>${icon('comment')} 返信</button>
          <button type="button" class="btn btn-primary" data-read><span></span> ${icon('chevronRight')}</button>
        </div>
        <div class="inbox-hint" id="inbox-hint"></div>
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
      (dialog) => bindInbox(dialog, path, showCount)
    );
}

function bindInbox(dialog: HTMLDialogElement, path: string, showCount: (count: number) => void) {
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
  readButton.setAttribute('aria-describedby', 'inbox-hint');
  const tabs = dialog.querySelectorAll<HTMLButtonElement>('[data-filter]');
  let filter: Filter = 'unread';
  let cards: Card[] = [];
  let before: number | null = null;
  let last: { card: Card; changed: boolean; sent?: Reaction } | null = null;
  let selected: Reaction | undefined;
  let unread = 0;
  let attention = 0;
  let busy = false;
  let renderMarkdown: typeof import('../markdown.ts').renderMarkdown;

  function updateCounts() {
    showCount(unread);
    dialog.querySelector('[data-filter="unread"] span')!.textContent = String(unread);
    dialog.querySelector('[data-filter="attention"] span')!.textContent = String(attention);
  }

  function updateControls() {
    dialog.querySelector<HTMLElement>('.inbox-project')!.hidden = filter === 'attention';
    dialog.querySelector<HTMLElement>('.inbox-scope')!.hidden = filter !== 'attention';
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
    choices.hidden = Boolean(card.is_read) || reply.disabled;
    for (const option of choices.querySelectorAll('button')) {
      option.setAttribute('aria-pressed', String(option.dataset.emoji === (emoji ?? 'none')));
    }
    const send = emoji && emoji !== card.my_reaction;
    const action = send ? `${emoji} ${REACTIONS[emoji]}` : card.is_read ? '次へ' : '既読';
    stack.querySelector('article')!.dataset.right = action;
    readButton.querySelector('span')!.textContent = send ? `${emoji} 送って既読` : card.is_read ? '次へ' : '既読にする';
    controls.querySelector('.inbox-hint')!.textContent = card.is_read
      ? '左右にスワイプ、または ← → キーで操作'
      : send
        ? `右スワイプ（→）で「${action}」を送信`
        : '右スワイプ（→）で既読のみ';
  }

  choices.onclick = (event) => {
    const option = (event.target as Element).closest('button');
    if (!option || busy) return;
    const emoji = option.dataset.emoji;
    selectReaction(isReaction(emoji) ? emoji : undefined);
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
        <div class="md-body">${renderMarkdown(card.content, { allowExternalImages: !card.via_connector })}</div>
        ${isReaction(card.my_reaction) ? `<div class="inbox-reacted">「${card.my_reaction} ${REACTIONS[card.my_reaction]}」を送信済み</div>` : ''}
      </article>`;
    const article = stack.querySelector('article')!;
    article.querySelectorAll('a').forEach((a) => {
      a.removeAttribute('data-nav');
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    });
    controls.querySelector('[data-unread] span')!.textContent = card.is_read ? '未読に戻す' : '未読のまま';
    reply.disabled = false;
    selectReaction(card.is_read || card.my_reaction ? undefined : EMOJI.eyes);
    bindSwipe(
      article,
      () => !busy && form.hidden === true,
      (read) => advance(read)
    );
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
      const [page, markdown]: [Page, typeof import('../markdown.ts')] = await Promise.all([
        api(`${path}?filter=${filter}${cursor ? `&before=${cursor}` : ''}`),
        import('../markdown.ts'),
      ]);
      if (!dialog.open || !dialog.isConnected) return;
      renderMarkdown = markdown.renderMarkdown;
      cards = page.notifications;
      before = page.nextBefore;
      unread = page.unreadCount;
      attention = page.attentionCount;
      setUnreadNotifications(page.unreadNotifications);
      updateCounts();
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

  async function mark(card: Card, read: boolean, emoji?: Reaction | 'none', undo?: Reaction) {
    if (emoji) {
      const saved = await saveReaction(card.issue_key, card.comment_id, emoji, {
        notification_id: card.id,
        is_read: read,
        if_emoji: undo,
      });
      if (!undo) card.my_reaction = saved.previous;
    } else {
      await api(`/api/notifications/${card.id}/${read ? 'read' : 'unread'}`, { method: 'POST' });
    }
    if (!dialog.open || !dialog.isConnected) {
      document.getElementById('comment-inbox-trigger')?.dispatchEvent(new window.Event('refresh'));
      return;
    }
    const delta = read ? -1 : 1;
    unread += delta;
    if (reasonLabel(card)) attention += delta;
    setUnreadNotifications(state.unreadNotifications + delta);
    updateCounts();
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
        await api(`/api/issues/${encodeURIComponent(card.issue_key)}/comments`, {
          method: 'POST',
          body: { content, is_internal: Boolean(card.is_internal) },
        });
        text.value = '';
        form.hidden = true;
        reply.disabled = true;
        selectReaction();
      }
      if (changed) await mark(card, read, sent);
      if (!dialog.open || !dialog.isConnected) return;
      const article = stack.querySelector('article')!;
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        await article.animate(
          { transform: `translateX(${read ? 110 : -110}%) rotate(${read ? 8 : -8}deg)`, opacity: 0 },
          { duration: 160, easing: 'ease-in', fill: 'forwards' }
        ).finished;
      }
      last = { card, changed, sent };
      if (sent) result.textContent = `${card.issue_key} に ${sent} を送信・既読`;
      else if (changed) result.textContent = read ? '既読にしました' : '未読に戻しました';
      cards.shift();
      draw();
    } catch (err) {
      message(`${reply.disabled ? '返信は送信済みです。既読にできませんでした。' : ''}${(err as Error).message}`);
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
        await mark(card, Boolean(card.is_read), sent ? (card.my_reaction ?? 'none') : undefined, sent);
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
