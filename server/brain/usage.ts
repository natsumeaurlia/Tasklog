export type UsageEvent = 'search' | 'retrieved' | 'viewed' | 'used' | 'skill_fetched' | 'skill_success' | 'skill_failure' | 'skill_partial';

export interface UsageHit {
  type: 'memory' | 'skill' | 'project' | 'space';
  id: number;
  event: UsageEvent;
}

export const usageDay = () => new Date().toISOString().slice(0, 10);

/**
 * Adds to today's counters. Only what was used and how often is kept: never who, nor the words of a search.
 * Passive reads log and continue on error; explicit report endpoints pass `strict: true` so failures propagate.
 */
export async function countUsage(db: D1Database, hits: UsageHit[], { strict = false } = {}) {
  if (!hits.length) return;
  const counts = new Map<string, UsageHit & { n: number }>();
  for (const hit of hits) {
    const key = `${hit.type}:${hit.id}:${hit.event}`;
    const known = counts.get(key);
    if (known) known.n += 1;
    else counts.set(key, { ...hit, n: 1 });
  }
  const day = usageDay();
  try {
    await db.batch(
      [...counts.values()].map((h) =>
        db
          .prepare(
            `INSERT INTO brain_usage (day, target_type, target_id, event, count) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (day, target_type, target_id, event) DO UPDATE SET count = count + excluded.count`
          )
          .bind(day, h.type, h.id, h.event, h.n)
      )
    );
  } catch (err) {
    if (strict) throw err;
    console.error('Tasklog Brain usage count failed:', err instanceof Error ? err.name : 'error');
  }
}
