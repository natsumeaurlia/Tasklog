import { and, eq, sql } from 'drizzle-orm';
import { orm } from './orm.ts';
import { teams, users } from './schema.ts';

export function teamMemberIds(ids: readonly unknown[]): number[] {
  return [...new Set(ids.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
}

/** The ids among `ids` that belong to active users, so a team never lists a missing or signed-out account. */
export async function activeUserIds(db: D1Database, ids: readonly unknown[]): Promise<number[]> {
  const wanted = teamMemberIds(ids);
  if (wanted.length === 0) return [];
  // One bound parameter for the whole list: D1 allows 100 a statement.
  const rows = await orm(db)
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.status, 'active'), sql`${users.id} IN (SELECT value FROM json_each(${JSON.stringify(wanted)}))`));
  return rows.map((row) => row.id);
}

export async function teamExists(db: D1Database, teamId: number): Promise<boolean> {
  return !!(await orm(db).select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).get());
}
