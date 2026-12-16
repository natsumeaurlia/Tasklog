import '../css/comment-reactions.css';
import { REACTIONS, isReaction, type CommentReaction, type Reaction } from '../../spec/comment-reactions.ts';
import { api, esc, icon, state, toast } from '../api.ts';

export function reactionChoices(selected?: Reaction) {
  return Object.entries(REACTIONS)
    .map(
      ([emoji, label]) =>
        `<button type="button" class="reaction-option" data-emoji="${emoji}" aria-label="${label}" aria-pressed="${selected === emoji}"><span aria-hidden="true">${emoji}</span></button>`
    )
    .join('');
}

export function saveReaction(
  issueKey: string,
  commentId: number,
  emoji: Reaction | 'none' | 'keep',
  notification?: {
    notification_id: number;
    is_read: boolean;
    if_emoji?: Reaction | 'none';
    if_read_version?: number;
    undo_id?: string;
    request_id?: string;
  }
) {
  return api(`/api/issues/${encodeURIComponent(issueKey)}/comments/${commentId}/reaction`, {
    method: 'POST',
    body: { emoji, ...notification },
  });
}

type ResponseSave = { request: Promise<Reaction | 'none' | null>; pending: boolean };
export type ResponseSaves = Map<number, ResponseSave>;

export function bindCommentReactions(
  root: HTMLElement,
  issueKey: string,
  comments: { id: number; reactions: CommentReaction[] }[],
  saves: ResponseSaves
) {
  const byId = new Map(comments.map((c) => [c.id, c]));
  root
    .querySelectorAll<HTMLElement>(
      ':scope > .issue-detail-container > .issue-comments > .comment-item[data-comment-id] > .comment-reactions'
    )
    .forEach((bar) => {
      const id = Number(bar.parentElement?.dataset.commentId);
      const comment = byId.get(id);
      if (!comment) return;
      const render = () => {
        const mine = comment.reactions.find((r) => r.mine)?.emoji;
        const badges = Object.entries(REACTIONS)
          .map(([emoji, label]) => {
            const names = comment.reactions.filter((r) => r.emoji === emoji).map((r) => r.user_name);
            if (!names.length) return '';
            const title = esc(names.join('、'));
            return `<button type="button" class="reaction-badge" data-emoji="${emoji}" aria-pressed="${emoji === mine}" title="${title}" aria-label="${title} ・ ${label}${emoji === mine ? '（クリックで取り消し）' : ''}">${emoji} <span>${names.length}</span></button>`;
          })
          .join('');
        bar.innerHTML = `${badges}<button type="button" class="reaction-add" aria-expanded="false" title="応答を選ぶ" aria-label="応答を選ぶ">${icon('smilePlus', 16)} 応答</button>`;
        const add = bar.querySelector<HTMLButtonElement>('.reaction-add')!;
        add.onclick = () => {
          const open = add.getAttribute('aria-expanded') === 'true';
          add.setAttribute('aria-expanded', String(!open));
          if (open) bar.querySelector('.reaction-options')?.remove();
          else
            bar.insertAdjacentHTML(
              'beforeend',
              `<div class="reaction-options" role="group" aria-label="応答">${reactionChoices(mine)}</div>`
            );
        };
      };
      const reflect = async (save: ResponseSave, focus: boolean) => {
        bar.toggleAttribute('inert', true);
        const value = await save.request;
        if (!bar.isConnected) return;
        if (value) {
          comment.reactions = comment.reactions.filter((r) => !r.mine);
          if (value !== 'none') comment.reactions.push({ emoji: value, user_name: state.user?.name || '自分', mine: 1 });
          render();
        }
        bar.toggleAttribute('inert', false);
        if (focus) bar.querySelector<HTMLButtonElement>('[aria-pressed="true"], .reaction-add')?.focus({ preventScroll: true });
      };
      render();
      const save = saves.get(id);
      if (save) void reflect(save, false);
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
        if (bar.hasAttribute('inert') || !choice || !isReaction(emoji)) return;
        const value = choice.getAttribute('aria-pressed') === 'true' ? 'none' : emoji;
        const previous = saves.get(id)?.request;
        const request = saveReaction(issueKey, id, value)
          .then(() => value)
          .catch((err: Error) => {
            toast(err.message, 'error');
            // A reload in flight may still contain the choice from before the previous save.
            return previous ?? null;
          });
        const current = { request, pending: true };
        saves.set(id, current);
        try {
          await reflect(current, true);
        } finally {
          current.pending = false;
        }
      };
    });
}
