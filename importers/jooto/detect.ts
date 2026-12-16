import { parseCsvRows } from '../csv.ts';

/**
 * The kinds of CSV Jooto writes. The new export comes in three files: tasks with checklist items (1), comments (2)
 * and tasks alone (3). The import template has the columns of (1).
 */
export type JootoCsvKind = 'old' | 'new_items' | 'new_comments' | 'new_tasks';

/** A header name without the `*` the new export and the template put on required columns. */
export const headerName = (cell: string): string =>
  cell
    .replace(/^\uFEFF/, '')
    .replace(/\*$/, '')
    .trim();

/** Which Jooto CSV a header row belongs to, or null when it is none of them. */
export function detectHeader(header: readonly string[]): JootoCsvKind | null {
  const names = header.map(headerName);
  if (names[0] === 'リスト' && names[1] === 'タスク番号' && names.includes('タスク名')) return 'old';
  if (!names.includes('リスト名') || !names.includes('タスク名')) return null;
  if (names.includes('コメント投稿日')) return 'new_comments';
  return names.includes('アイテム名') ? 'new_items' : 'new_tasks';
}

/** Which Jooto CSV a text is, from its first row. */
export function detectJootoCsv(text: string): JootoCsvKind | null {
  const header = parseCsvRows(text.split(/\r?\n/, 1)[0]).at(0);
  return header ? detectHeader(header) : null;
}

/** Whether bytes start like a ZIP archive (a local file header or an empty archive). */
export function looksLikeZip(head: Uint8Array): boolean {
  return head[0] === 0x50 && head[1] === 0x4b && ((head[2] === 3 && head[3] === 4) || (head[2] === 5 && head[3] === 6));
}
