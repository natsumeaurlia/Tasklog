import { safeJsonParse } from './http.ts';
import type { MilestoneRow, StatusRow } from './types.ts';
import type { ChangeLogEntry } from './issues.ts';

export type Plan = Pick<MilestoneRow, 'id' | 'name' | 'start_date' | 'release_due_date'>;
export type State = Pick<StatusRow, 'id' | 'name' | 'is_closed'>;
type Item = { id: number; created_at: string; is_closed: number };
export type Log = { issue_id: number; created_at: string; change_log_json: string };

const DAY_MS = 24 * 60 * 60 * 1000;
// A start date imported or stored before dates were checked can lie any number of years back.
const MAX_BURNDOWN_DAYS = 730;

function changes(log: Log): ChangeLogEntry[] {
  const entries: unknown = safeJsonParse(log.change_log_json, []);
  return Array.isArray(entries) ? entries.filter((v): v is ChangeLogEntry => v && typeof v.field === 'string') : [];
}

function closedLookup(statuses: State[]) {
  const closedById = new Map(statuses.map((st) => [st.id, st.is_closed === 1]));
  const closedByName = new Map(statuses.map((st) => [st.name, st.is_closed === 1]));
  const isClosedEntry = (id: unknown, name: unknown): boolean =>
    typeof id === 'number' && closedById.has(id) ? closedById.get(id)! : (closedByName.get(String(name)) ?? false);
  return isClosedEntry;
}

export function dailyRemaining(milestone: Plan, today: string, statuses: State[], issues: Item[], logs: Log[]) {
  const isClosedEntry = closedLookup(statuses);
  // Each issue's closed state over time: the state before its first status change, then the state after each one.
  const timelines = new Map<number, { initiallyClosed: boolean; changes: { day: string; closed: boolean }[] }>();
  for (const issue of issues) timelines.set(issue.id, { initiallyClosed: issue.is_closed === 1, changes: [] });
  for (const log of logs) {
    const timeline = timelines.get(log.issue_id);
    const entry = changes(log).find((e) => e.field === 'status_id');
    if (!timeline || !entry) continue;
    if (timeline.changes.length === 0) timeline.initiallyClosed = isClosedEntry(entry.old_id, entry.old);
    timeline.changes.push({ day: log.created_at.slice(0, 10), closed: isClosedEntry(entry.new_id, entry.new) });
  }

  if (!milestone.start_date || !milestone.release_due_date || milestone.start_date > milestone.release_due_date) return [];
  const last = milestone.release_due_date < today ? milestone.release_due_date : today;
  const end = Date.parse(last);
  const days: string[] = [];
  for (let t = Math.max(Date.parse(milestone.start_date), end - MAX_BURNDOWN_DAYS * DAY_MS); t <= end; t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  // Every check compares the days as strings, and a day past year 9999 or before year 0 is out of string order.
  const sorted = days.toSorted();
  const dayIndex = (day: string) => {
    let [lo, hi] = [0, sorted.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < day) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const delta = Array.from({ length: sorted.length + 1 }, () => 0);
  for (const issue of issues) {
    const created = dayIndex(issue.created_at.slice(0, 10));
    const { initiallyClosed, changes } = timelines.get(issue.id)!;
    // A day takes the state of the last listed change made by then, so a change holds until a later-listed one applies.
    let until = sorted.length;
    for (const change of [{ day: '', closed: initiallyClosed }, ...changes].reverse()) {
      const from = Math.max(dayIndex(change.day), created);
      if (!change.closed && from < until) {
        delta[from]++;
        delta[until]--;
      }
      until = Math.min(until, from);
    }
  }
  let remaining = 0;
  const remainingOn = new Map(sorted.map((day, index) => [day, (remaining += delta[index])]));
  return days.map((date) => ({ date, remaining: remainingOn.get(date)! }));
}

export type ReleaseSnapshot = {
  milestone: Plan;
  planned: number[];
  open: number[];
  series: { date: string; remaining: number }[];
};

// A late delivery (or an import) may follow a close, a reopen or a move. The
// first change after the cutoff records the value immediately before it.
export async function snapshotAt(db: D1Database, projectId: number, milestone: Plan, at: string): Promise<ReleaseSnapshot> {
  // The partial index covers just the milestone moves, including issues since moved out.
  // Limit status history to these candidates instead of reading every change in the project.
  const candidates = `SELECT id FROM issues INDEXED BY idx_issues_milestone_status WHERE milestone_id=? AND project_id=? AND created_at<=?
    UNION SELECT c.issue_id FROM issue_comments c CROSS JOIN issues i ON i.id=c.issue_id
    WHERE c.created_at>? AND instr(c.change_log_json,'"milestone_id"')>0 AND i.project_id=? AND i.created_at<=?`;
  const params = [milestone.id, projectId, at, at, projectId, at];
  const [states, items, history] = await db.batch([
    db.prepare('SELECT id,name,is_closed FROM statuses WHERE project_id=?').bind(projectId),
    db
      .prepare(
        `SELECT i.id,i.created_at,i.milestone_id,COALESCE(s.is_closed,0) AS is_closed
      FROM issues i LEFT JOIN statuses s ON s.id=i.status_id WHERE i.id IN (${candidates})`
      )
      .bind(...params),
    db
      .prepare(
        `SELECT issue_id,created_at,change_log_json FROM issue_comments WHERE issue_id IN (${candidates})
      AND (instr(change_log_json,'"status_id"')>0 OR (created_at>? AND instr(change_log_json,'"milestone_id"')>0))
      ORDER BY created_at,id`
      )
      .bind(...params, at),
  ]);
  const statuses = states.results as State[];
  const isClosed = closedLookup(statuses);
  const logs = history.results as Log[];
  const rows = items.results as (Item & { milestone_id: number | null })[];
  const index = new Map(rows.map((i) => [i.id, i]));
  for (let k = logs.length - 1; k >= 0 && logs[k].created_at > at; k--) {
    const log = logs[k],
      row = index.get(log.issue_id);
    if (!row) continue;
    for (const change of changes(log)) {
      if (change.field === 'status_id') row.is_closed = Number(isClosed(change.old_id, change.old));
      if (change.field === 'milestone_id')
        row.milestone_id = change.old_id === undefined ? (change.old === milestone.name ? milestone.id : null) : change.old_id;
    }
  }
  const scope = rows.filter((i) => i.milestone_id === milestone.id);
  return {
    milestone,
    planned: scope.map((i) => i.id),
    open: scope.filter((i) => !i.is_closed).map((i) => i.id),
    series: dailyRemaining(
      { ...milestone, release_due_date: at.slice(0, 10) },
      at.slice(0, 10),
      statuses,
      scope,
      logs.filter((l) => l.created_at <= at)
    ),
  };
}
