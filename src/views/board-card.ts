import {
  ICONS,
  copyText,
  esc,
  flameIconHtml,
  formatDateWithTime,
  isOverdue,
  isShareLink,
  openModal,
  optionsHtml,
  priorityIconHtml,
  priorityLabel,
  safeColor,
  state,
  type ApiData,
  type ApiError,
} from '../api.ts';
import {
  mountPeoplePicker,
  renderAvatarStackHtml,
  renderBallMiniHtml,
  renderReviewerMiniHtml,
  resolveIssueAssignees,
} from './assignee-ui.ts';
import { checklistBadgeHtml } from './checklist-rows.ts';

export interface CardChanges {
  status_id?: number;
  priority_id?: number;
  summary?: string;
  due_date?: string;
  due_time?: string;
  assignee_ids?: number[];
}

function categoryPills(issue: ApiData, colors: Map<number, string>) {
  const categories: ApiData[] = issue.categories?.length
    ? issue.categories
    : issue.category_name
      ? [{ id: issue.category_id, name: issue.category_name }]
      : [];
  if (!categories.length) return '';
  const tags = categories.map((c) => {
    const color = colors.get(Number(c.id)) ?? (c.name === issue.category_name ? issue.category_color : c.color);
    return `<span class="pill pill-cat-board" style="--pill:${safeColor(color, '#687076')}">${esc(c.name)}</span>`;
  });
  return `<div class="board-tags">${tags.join('')}</div>`;
}

export function boardCardHtml(issue: ApiData, status: ApiData, colors: Map<number, string>) {
  const key = esc(issue.issue_key);
  const href = `/view/${encodeURIComponent(issue.issue_key)}`;
  const editable = !isShareLink();
  const people = renderAvatarStackHtml(issue, { maxVisible: 3, showName: false });
  const overdue = isOverdue(issue.due_date, status.is_closed);
  const date = formatDateWithTime(issue.due_date, issue.due_time);
  const due = date ? `${ICONS.calendar} ${esc(date)}${overdue ? flameIconHtml() : ''}` : '';
  const dueClass = overdue ? 'due-overdue' : '';
  const extra = renderBallMiniHtml(issue) + renderReviewerMiniHtml(issue);
  const children = Number(issue.child_count || 0);
  const comments = Number(issue.comment_count || 0);
  const attachments = Number(issue.attachment_count || 0);
  return `<article class="board-card" draggable="${editable}" data-issue-key="${key}" aria-label="${key} ${esc(issue.summary)}">
    <div class="board-card-head">
      <span class="pill pill-type-board" style="--pill:${safeColor(issue.issue_type_color, '#1C7ED6')}">${esc(issue.issue_type_name || 'タスク')}</span>
      <a class="board-key" href="${href}" draggable="false" target="_blank" rel="noopener" aria-label="${key} を新しいタブで開く">${key}</a>
      <button type="button" class="icon-btn board-copy" data-copy-key aria-label="${key} のキーと件名をコピー" title="キーと件名をコピー（Shiftでキーのみ）">${ICONS.copy}</button>
      <span class="board-priority" aria-label="優先度 ${priorityLabel(issue.priority_id)}">${priorityIconHtml(issue.priority_id)}</span>
      ${editable ? `<button type="button" class="icon-btn" data-edit="status" data-needs="member" title="課題の操作" aria-label="${key} の操作" aria-haspopup="dialog">${ICONS.dots}</button>` : ''}
    </div>
    <a class="board-summary" href="${href}" data-nav="${href}" draggable="false">${esc(issue.summary)}</a>
    ${categoryPills(issue, colors)}
    <div class="board-card-foot">
      ${
        editable
          ? `<button type="button" class="board-field ${people ? '' : 'is-unset'}" data-edit="people" data-needs="member" aria-label="${key} の担当者を変更" title="担当者を変更">${people || ICONS.user}</button>
             <button type="button" class="board-field ${dueClass} ${date ? '' : 'is-unset'}" data-edit="date" data-needs="member" aria-label="${key} の期限日を変更 ${esc(date)}" title="期限日を変更">${due || ICONS.calendar}</button>`
          : `${people}<span class="${dueClass}">${due}</span>`
      }
      <span class="board-stats">
        ${comments ? `<span title="コメント">${ICONS.comment} ${comments}</span>` : ''}
        ${attachments ? `<span title="添付ファイル">${ICONS.paperclip} ${attachments}</span>` : ''}
        ${children ? `<span class="subtask-badge" title="子課題（完了 / 全体）">${ICONS.subtask} ${Number(issue.child_closed_count || 0)}/${children}</span>` : ''}
        ${checklistBadgeHtml(issue)}
      </span>
    </div>
    ${extra ? `<div class="board-card-people-meta">${extra}</div>` : ''}
  </article>`;
}

/** The list already contains the description, so hovering links needs no detail request. */
export function bindKeyPreview(link: HTMLElement, issue: ApiData, preview: HTMLElement) {
  if (typeof preview.showPopover !== 'function' || (!issue.description && !issue.milestone_name)) return;
  let timer: number;
  const hide = () => {
    window.clearTimeout(timer);
    if (preview.matches(':popover-open')) preview.hidePopover();
  };
  const show = () => {
    hide();
    timer = window.setTimeout(() => {
      if (!link.isConnected || (!link.matches(':hover') && !link.matches(':focus-visible'))) return;
      preview.innerHTML = `<strong>${esc(issue.summary)}</strong>
        ${issue.milestone_name ? `<div>${ICONS.flag} ${esc(issue.milestone_name)}</div>` : ''}
        <p>${esc(String(issue.description || '').slice(0, 350))}</p>`;
      preview.showPopover();
      const box = link.getBoundingClientRect();
      preview.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - preview.offsetWidth - 8))}px`;
      preview.style.top = `${box.bottom + preview.offsetHeight + 8 < window.innerHeight ? box.bottom + 6 : Math.max(8, box.top - preview.offsetHeight - 6)}px`;
    }, 300);
  };
  link.onmouseenter = link.onfocus = show;
  link.onmouseleave = link.onblur = hide;
  link.onkeydown = (e) => {
    if (e.key === 'Escape') hide();
  };
}

/** All shortcuts open the same editor. Send only changed fields, including all assignees in primary-first order. */
export function editBoardCard(issue: ApiData, statuses: ApiData[], field: string, save: (changes: CardChanges) => Promise<void>) {
  const people = resolveIssueAssignees(issue);
  const ids = people.map((p) => Number(p.id));
  const members = new Map<number, ApiData>();
  for (const member of [...people, ...state.projectMeta.members]) members.set(Number(member.id), member);
  const hasStatus = statuses.some((status) => Number(status.id) === Number(issue.status_id));
  const body = `<form class="board-edit">
    <label class="board-wide">件名<input name="summary" class="form-control" required value="${esc(issue.summary)}"></label>
    <label>状態<select class="form-control" name="status">${hasStatus ? '' : '<option value="">未設定</option>'}${optionsHtml(statuses, issue.status_id)}</select></label>
    <label>優先度<select class="form-control" name="priority">${optionsHtml(state.priorities, issue.priority_id ?? 3)}</select></label>
    <div class="board-wide">担当者<div data-people></div></div>
    <label>期限日<input name="date" type="date" class="form-control" value="${esc(issue.due_date)}"></label>
    <label>期限時刻<input name="time" type="time" class="form-control" value="${esc(issue.due_time)}"></label>
    <div class="board-edit-actions board-wide">
      <button type="button" class="btn" data-copy-url>${ICONS.link} URLをコピー</button>
      <button type="button" class="btn" data-cancel>キャンセル</button>
      <button type="submit" class="btn btn-primary">保存</button>
    </div>
    <div role="alert" class="board-wide"></div>
  </form>`;
  openModal(`${issue.issue_key} の編集`, body, (dlg, close) => {
    const form = dlg.querySelector('form')!;
    const selected = mountPeoplePicker(form.querySelector('[data-people]')!, {
      members: [...members.values()],
      selectedIds: ids,
      variant: 'assignee',
    });
    const date = form.querySelector<HTMLInputElement>('[name=date]')!;
    const time = form.querySelector<HTMLInputElement>('[name=time]')!;
    time.disabled = !date.value;
    date.oninput = () => {
      time.disabled = !date.value;
    };
    if (field === 'people') form.querySelector<HTMLButtonElement>('[data-picker-toggle]')!.click();
    else if (field === 'date') date.focus();
    else form.querySelector('select')!.focus();
    form.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = close;
    form.querySelector<HTMLButtonElement>('[data-copy-url]')!.onclick = () =>
      copyText(`${location.origin}/view/${encodeURIComponent(issue.issue_key)}`, '課題のURLをコピーしました');
    const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
    form.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.target as Element).matches('.people-picker-search') && !e.isComposing) e.preventDefault();
    });
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      const summary = form.querySelector<HTMLInputElement>('[name=summary]')!.value.trim();
      const status = Number(form.querySelector<HTMLSelectElement>('[name=status]')!.value);
      const priority = Number(form.querySelector<HTMLSelectElement>('[name=priority]')!.value);
      const error = form.querySelector<HTMLElement>('[role=alert]')!;
      if (!summary) {
        error.textContent = '件名を入力してください';
        return;
      }
      const changes: CardChanges = {};
      if (summary !== String(issue.summary).trim()) changes.summary = summary;
      if (status && status !== Number(issue.status_id)) changes.status_id = status;
      if (priority !== Number(issue.priority_id ?? 3)) changes.priority_id = priority;
      if (date.value !== (issue.due_date || '')) changes.due_date = date.value;
      if (date.value && time.value !== (issue.due_time || '')) changes.due_time = time.value;
      if (ids.join() !== selected.getSelected().join()) changes.assignee_ids = selected.getSelected();
      submit.disabled = true;
      try {
        if (Object.keys(changes).length) await save(changes);
        if (dlg.open) close();
      } catch (err) {
        const conflict = (err as ApiError).status === 409;
        error.textContent = conflict ? 'ほかの変更がありました。画面を閉じて最新の課題を確認してください。' : (err as Error).message;
        submit.disabled = conflict;
      }
    };
  });
}
