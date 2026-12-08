import { ICONS, avatarHtml, esc, flameIconHtml, formatDateWithTime, isOverdue } from '../api.ts';
import type { ApiData } from '../api.ts';

/*
 * The checklist items of an issue as rows under it in the issue list and the search results, and the badge that
 * counts them. The rows only show the items: they are ticked on the issue's page.
 */

/** An item as a list row shows it, with its checklist's title when the issue has more than one checklist. */
export interface ListedItem {
  item: ApiData;
  listTitle: string | null;
  overdue: boolean;
}

/** The checked box and `3/5` for an issue with checklist items, or ''. */
export function checklistBadgeHtml(issue: ApiData, style = ''): string {
  const total = Number(issue.checklist_total || 0);
  if (total === 0) return '';
  return `<span class="subtask-badge"${style ? ` style="${style}"` : ''} title="チェックリスト（完了 / 全体）">${ICONS.itemDone} ${Number(issue.checklist_done || 0)}/${total}</span>`;
}

export const hasChecklistItems = (issue: ApiData): boolean => Number(issue.checklist_total || 0) > 0;

/** Every item of `checklists` in order. An item is overdue when it is open, past due, and its issue is open. */
export function listedItems(checklists: ApiData[] | undefined, issueClosed: unknown): ListedItem[] {
  const lists = checklists ?? [];
  return lists.flatMap((list) =>
    (list.items as ApiData[]).map((item) => ({
      item,
      listTitle: lists.length > 1 ? String(list.title) : null,
      overdue: !item.checked && isOverdue(item.due_date, issueClosed),
    }))
  );
}

export function itemSummaryHtml({ item, listTitle }: ListedItem): string {
  const title = listTitle ? `<span class="text-xs text-muted">${esc(listTitle)}</span> ` : '';
  return `<span class="checklist-row-item${item.checked ? ' is-done' : ''}">${title}${item.checked ? ICONS.itemDone : ICONS.itemOpen} ${esc(item.content)}</span>`;
}

export function itemAssigneeHtml({ item }: ListedItem): string {
  if (!item.assignee_name) return '';
  return `<span class="checklist-row-person">${avatarHtml(item.assignee_name, item.assignee_color, 'avatar-sm')}${esc(item.assignee_name)}</span>`;
}

export const itemStartHtml = ({ item }: ListedItem): string => esc(formatDateWithTime(item.start_date, item.start_time));

export function itemDueHtml({ item, overdue }: ListedItem): string {
  return item.due_date ? `${esc(formatDateWithTime(item.due_date, item.due_time))}${overdue ? flameIconHtml() : ''}` : '';
}
