import { and, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { json } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { orm } from '#server/orm.ts';
import { issueWatchers } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user, issue } = await requireIssue(c);
  if (denied) return denied;

  const db = orm(c.env.DB);
  const watcher = and(eq(issueWatchers.issue_id, issue.id), eq(issueWatchers.user_id, user.id));
  const existing = await db
    .select({ one: sql`1` })
    .from(issueWatchers)
    .where(watcher)
    .get();
  if (existing) {
    await db.delete(issueWatchers).where(watcher);
    return json({ watching: false });
  }
  await db.insert(issueWatchers).values({ issue_id: issue.id, user_id: user.id });
  return json({ watching: true });
});
