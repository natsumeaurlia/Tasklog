import { and, eq, or } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { orm } from '#server/orm.ts';
import { issueRelations } from '#server/schema.ts';

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;
  const subId = Number(id);
  // Id 0 is not an id, and this path needs one.
  if (!subId) return apiNotFound(c);

  await orm(c.env.DB)
    .delete(issueRelations)
    .where(and(eq(issueRelations.id, subId), or(eq(issueRelations.issue_id, issue.id), eq(issueRelations.related_issue_id, issue.id))));
  return json({ ok: true });
});
