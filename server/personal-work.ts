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
export function saveWork(db: D1Database, change: NonNullable<ReturnType<typeof workChange>>, source: string, params: (number | string)[]) {
  return db
    .prepare(
      `INSERT INTO personal_work(user_id, issue_id, pinned, completed, version)
    SELECT owner_id, issue_id, ?, ?, ? FROM (${source}) WHERE 1
    ON CONFLICT(user_id,issue_id) DO UPDATE SET pinned=excluded.pinned,completed=excluded.completed,
      version=excluded.version, updated_at=datetime('now')`
    )
    .bind(change.pinned, change.completed, change.version + 1, ...params);
}
