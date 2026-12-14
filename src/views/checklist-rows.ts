import { ICONS, avatarHtml, esc, flameIconHtml, formatDateWithTime, isOverdue } from '../api.ts';
import type { ApiData } from '../api.ts';

export type ChecklistColKind = 'summary' | 'assignee' | 'start' | 'due';
export interface ChecklistRowCol {
  kind?: ChecklistColKind;
  attrs?: string;
  overdueAttrs?: string;
}

export const hasChecklistItems = (issue: ApiData): boolean => Number(issue.checklist_total || 0) > 0;

/** An opened row counts the items it lists: they were read at another moment than the row, and the two must agree. */
export function withListedItems(issue: ApiData, checklists?: ApiData[]): ApiData {
  if (!checklists) return issue;
  const items = checklists.flatMap((list) => list.items as ApiData[]);
  return { ...issue, checklist_total: items.length, checklist_done: items.filter((item) => item.checked).length };
}

export function checklistBadgeHtml(issue: ApiData, style = ''): string {
  const total = Number(issue.checklist_total || 0);
  if (total === 0) return '';
  return `<span class="subtask-badge"${style ? ` style="${style}"` : ''} title="チェックリスト（完了 / 全体）">${ICONS.itemDone} ${Number(issue.checklist_done || 0)}/${total}</span>`;
}

export const expandSubjectLabel = (hasChildren: boolean, hasItems: boolean): string =>
  hasItems ? (hasChildren ? '子課題とチェックリスト' : 'チェックリスト') : '子課題';

export function checklistItemRowsHtml(
  checklists: ApiData[] | undefined,
  issueClosed: unknown,
  opts: { trAttrs: string; leadHtml: string; cols: readonly ChecklistRowCol[] }
): string {
  const lists = checklists ?? [];
  return lists
    .flatMap((list) => {
      const listTitle = lists.length > 1 ? `<span class="text-xs text-muted">${esc(list.title)}</span> ` : '';
      return (list.items as ApiData[]).map((item) => {
        const overdue = !item.checked && isOverdue(item.due_date, issueClosed);
        const cells = opts.cols
          .map((col) => {
            let body = '';
            if (col.kind === 'summary') {
              body = `<span class="checklist-row-item${item.checked ? ' is-done' : ''}">${listTitle}${item.checked ? ICONS.itemDone : ICONS.itemOpen} ${esc(item.content)}</span>`;
            } else if (col.kind === 'assignee' && item.assignee_name) {
              body = `<span class="checklist-row-person">${avatarHtml(item.assignee_name, item.assignee_color, 'avatar-sm')}${esc(item.assignee_name)}</span>`;
            } else if (col.kind === 'start') {
              body = esc(formatDateWithTime(item.start_date, item.start_time));
            } else if (col.kind === 'due' && item.due_date) {
              body = `${esc(formatDateWithTime(item.due_date, item.due_time))}${overdue ? flameIconHtml() : ''}`;
            }
            const attrs = overdue && col.overdueAttrs ? col.overdueAttrs : col.attrs || '';
            return `<td${attrs ? ` ${attrs}` : ''}>${body}</td>`;
          })
          .join('');
        return `<tr ${opts.trAttrs}>${opts.leadHtml}${cells}</tr>`;
      });
    })
    .join('');
}
