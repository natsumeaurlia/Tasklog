import { and, count, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { isGuestRole, projectRole } from '#server/projects.ts';
import { activities, issueComments, issues, stars, wikis } from '#server/schema.ts';

type TargetProject = { project_id: number | null; is_internal: number };
// Qualified, so a DB without the column fails as before instead of SQLite reading the name as a string.
const wikiInternal = sql`${wikis}.${wikis.is_internal}`.mapWith(wikis.is_internal);

/** The project a star target belongs to: no row when the target does not exist, null for a space-wide activity. */
const TARGET_PROJECT: Record<string, (d1: D1Database, id: number) => Promise<TargetProject | null | undefined>> = {
  issue: (d1, id) =>
    orm(d1)
      .select({ project_id: issues.project_id, is_internal: sql<number>`0`.as('is_internal') })
      .from(issues)
      .where(eq(issues.id, id))
      .get(),
  comment: (d1, id) =>
    orm(d1)
      .select({ project_id: issues.project_id, is_internal: issueComments.is_internal })
      .from(issueComments)
      .innerJoin(issues, eq(issues.id, issueComments.issue_id))
      .where(eq(issueComments.id, id))
      .get(),
  wiki: (d1, id) => orm(d1).select({ project_id: wikis.project_id, is_internal: wikiInternal }).from(wikis).where(eq(wikis.id, id)).get(),
  activity: (d1, id) =>
    orm(d1)
      .select({
        project_id: activities.project_id,
        is_internal: sql<number>`COALESCE(${issueComments.is_internal} = 1 OR ${wikis.is_internal} = 1, 0)`.as('is_internal'),
      })
      .from(activities)
      .leftJoin(issueComments, eq(issueComments.id, activities.comment_id))
      .leftJoin(wikis, eq(wikis.id, activities.wiki_id))
      .where(eq(activities.id, id))
      .get(),
};

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(c.req.raw);
  const targetType = body.target_type;
  const targetId = Number(body.target_id);
  if (!['issue', 'comment', 'wiki', 'activity'].includes(targetType) || !targetId) {
    return error('不正なスター対象です', 400);
  }
  // Only what the user can see can be starred, so a star count reveals nothing about other projects or internal items.
  const target = await TARGET_PROJECT[targetType](c.env.DB, targetId);
  const role = target && target.project_id !== null ? await projectRole(c.env.DB, user, target.project_id) : null;
  if (!target || (target.project_id !== null && !role) || (target.is_internal === 1 && isGuestRole(user, role))) {
    return error('スターを付ける対象が見つかりません', 404);
  }
  const db = orm(c.env.DB);
  const [, [{ c: total }]] = await db.batch([
    db.insert(stars).values({ target_type: targetType, target_id: targetId, user_id: user.id }),
    db
      .select({ c: count().as('c') })
      .from(stars)
      .where(and(eq(stars.target_type, targetType), eq(stars.target_id, targetId))),
  ]);
  return json({ count: total }, 201);
});
