/** What an import writes, counted per kind of row. */
export interface ImportCounts {
  issues: number;
  comments: number;
  checklists: number;
  items: number;
  /** Labels given to tasks, summed over the tasks. */
  labelLinks: number;
  /** Assignees given to tasks, summed over the tasks. */
  assigneeLinks: number;
  watchers: number;
  attachments: number;
  attachmentBytes: number;
}

export const emptyCounts = (): ImportCounts => ({
  issues: 0,
  comments: 0,
  checklists: 0,
  items: 0,
  labelLinks: 0,
  assigneeLinks: 0,
  watchers: 0,
  attachments: 0,
  attachmentBytes: 0,
});

export function addCounts(total: ImportCounts, more: ImportCounts): ImportCounts {
  const sum = { ...total };
  for (const key of Object.keys(sum) as (keyof ImportCounts)[]) sum[key] += more[key];
  return sum;
}

/**
 * Rows D1 counts as written per thing imported, its indexes included (each index counts as one more row): an issue is
 * its row, 16 index rows and a guessed 4 for the full-text index; a comment its row and 2; an attachment its row and 5.
 */
const ROWS_PER = {
  issues: 21,
  comments: 3,
  checklists: 2,
  items: 2,
  labelLinks: 2,
  assigneeLinks: 3,
  watchers: 3,
  attachments: 6,
} as const;

/** Rows a Workers Free plan may write in one day. */
export const FREE_PLAN_DAILY_ROWS = 100_000;

/** The rows D1 will count as written. The full-text index is a guess of four rows per issue. */
export function estimateRows(counts: ImportCounts): number {
  return (Object.keys(ROWS_PER) as (keyof typeof ROWS_PER)[]).reduce((sum, key) => sum + counts[key] * ROWS_PER[key], 0);
}

/** The note shown when the estimate passes what the Free plan writes in a day, or null when it does not. */
export function freePlanNote(rows: number): string | null {
  if (rows <= FREE_PLAN_DAILY_ROWS) return null;
  return 'Workers Free プランでは 1 日の上限（100,000 行）を超える見込み。1 つのプロジェクトは 1 回の要求で取り込むので途中から続けられず、上限を超えるプロジェクトは Free プランでは取り込めない。Paid プランなら上限に当たらない';
}
