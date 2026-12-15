import '../css/comment-reactions.css';
import { REACTIONS, isReaction, type CommentReaction, type Reaction } from '../../spec/comment-reactions.ts';
import { api, esc, icon, state, toast } from '../api.ts';

export function reactionChoices(selected?: Reaction) {
  return Object.entries(REACTIONS)
    .map(
      ([emoji, label]) =>
        `<button type="button" class="reaction-option" data-emoji="${emoji}" aria-label="${label}" title="${label}" aria-pressed="${selected === emoji}">${emoji}</button>`
    )
    .join('');
}

export function saveReaction(
  issueKey: string,
  commentId: number,
  emoji: Reaction | 'none',
  notification?: { notification_id: number; is_read: boolean; if_emoji?: Reaction }
) {
  return api(`/api/issues/${encodeURIComponent(issueKey)}/comments/${commentId}/reaction`, {
    method: 'POST',
    body: { emoji, ...notification },
  });
}

export function bindCommentReactions(root: HTMLElement, issueKey: string, comments: { id: number; reactions: CommentReaction[] }[]) {
  const byId = new Map(comments.map((c) => [c.id, c]));
  root.querySelectorAll<HTMLElement>('.comment-reactions').forEach((bar) => {
    const comment = byId.get(Number(bar.closest<HTMLElement>('[data-comment-id]')!.dataset.commentId))!;
    function render() {
      const mine = comment.reactions.find((r) => r.mine)?.emoji;
      const badges = Object.entries(REACTIONS)
        .map(([emoji, label]) => {
          const names = comment.reactions.filter((r) => r.emoji === emoji).map((r) => r.user_name);
          if (!names.length) return '';
          const title = esc(`${names.join('、')} ・ ${label}${emoji === mine ? '（クリックで取り消し）' : ''}`);
          return `<button type="button" class="reaction-badge" data-emoji="${emoji}" aria-pressed="${emoji === mine}" title="${title}" aria-label="${title}">${emoji} <span>${names.length}</span></button>`;
        })
        .join('');
      bar.innerHTML = `${badges}<button type="button" class="reaction-add" aria-expanded="false" title="リアクションを選ぶ" aria-label="リアクションを選ぶ">${icon('smilePlus', 16)}</button>`;
      const add = bar.querySelector<HTMLButtonElement>('.reaction-add')!;
      add.onclick = () => {
        const open = add.getAttribute('aria-expanded') === 'true';
        add.setAttribute('aria-expanded', String(!open));
        if (open) bar.querySelector('.reaction-options')?.remove();
        else
          bar.insertAdjacentHTML(
            'beforeend',
            `<div class="reaction-options" role="group" aria-label="リアクション">${reactionChoices(mine)}</div>`
          );
      };
    }
    render();
    bar.onkeydown = (event) => {
      if (event.key !== 'Escape' || !bar.querySelector('.reaction-options')) return;
      event.stopPropagation();
      const toggle = bar.querySelector<HTMLButtonElement>('.reaction-add')!;
      toggle.click();
      toggle.focus();
    };
    bar.onclick = async (event) => {
      const choice = (event.target as Element).closest<HTMLButtonElement>('[data-emoji]');
      const emoji = choice?.dataset.emoji;
      if (bar.inert || !isReaction(emoji)) return;
      const remove = choice!.getAttribute('aria-pressed') === 'true';
      bar.inert = true;
      try {
        await saveReaction(issueKey, comment.id, remove ? 'none' : emoji);
        comment.reactions = comment.reactions.filter((r) => !r.mine);
        if (!remove) comment.reactions.push({ emoji, user_name: state.user?.name || '自分', mine: 1 });
        render();
      } catch (err) {
        toast((err as Error).message, 'error');
      } finally {
        bar.inert = false;
        bar.querySelector<HTMLButtonElement>('[aria-pressed="true"], .reaction-add')?.focus({ preventScroll: true });
      }
    };
  });
}
