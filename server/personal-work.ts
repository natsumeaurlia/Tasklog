import type { RequestBody } from './types.ts';

export function versionNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function workChange(body: RequestBody) {
  const { pinned, completed, if_work_version: version } = body;
  if (typeof pinned !== 'boolean' || typeof completed !== 'boolean' || !versionNumber(version)) return null;
  return { pinned: Number(pinned), completed: Number(completed), version };
}

export const workColumns = `COALESCE(w.pinned,0) AS pinned, COALESCE(w.completed,0) AS completed,
  COALESCE(w.version,0) AS work_version`;

// The SELECT, including its owner and version checks, is evaluated in the same write as the upsert.
export function saveWork(
  db: D1Database,
  change: NonNullable<ReturnType<typeof workChange>>,
  source: string,
  params: (number | string)[],
  restoreToTodo = false
) {
  // Losing the ball or closing the issue need not change the personal work version.
  // Decide whether a pin is needed at the moment of restoring, even for an old tab.
  const pin = restoreToTodo
    ? `CASE WHEN EXISTS (
        SELECT 1 FROM issue_ball_holders b JOIN issues i ON i.id=b.issue_id
        LEFT JOIN statuses st ON st.id=i.status_id
        WHERE b.issue_id=excluded.issue_id AND b.user_id=excluded.user_id AND COALESCE(st.is_closed,0)=0
      ) THEN excluded.pinned ELSE 1 END`
    : 'excluded.pinned';
  return db
    .prepare(
      `INSERT INTO personal_work(user_id, issue_id, pinned, completed, version)
    SELECT owner_id, issue_id, ?, ?, ? FROM (${source}) WHERE 1
    ON CONFLICT(user_id,issue_id) DO UPDATE SET pinned=${pin},completed=excluded.completed,
      version=excluded.version, updated_at=datetime('now')`
    )
    .bind(change.pinned, change.completed, change.version + 1, ...params);
}
