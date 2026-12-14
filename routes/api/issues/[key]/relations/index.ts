import { defineHandler } from 'void';
import { json, error, parseBody } from '#server/http.ts';
import { getIssueByKeyOrId, requireIssue } from '#server/issues.ts';
import { orm } from '#server/orm.ts';
import { projectRole } from '#server/projects.ts';
import { issueRelations } from '#server/schema.ts';

// Related issues: add
export const POST = defineHandler(async (c) => {
  const { denied, user, issue } = await requireIssue(c);
  if (denied) return denied;

  const body = await parseBody(c.req.raw);
  const target = await getIssueByKeyOrId(c.env.DB, body.related_issue_key || body.related_issue_id);
  // An issue of a project the user does not belong to is answered like a missing one, so its summary does not leak.
  if (!target || target.id === issue.id || !(await projectRole(c.env.DB, user, target.project_id))) {
    return error('有効な関連課題キーを指定してください', 400);
  }
  await orm(c.env.DB)
    .insert(issueRelations)
    .values({ issue_id: issue.id, related_issue_id: target.id, relation_type: String(body.relation_type || 'relates') })
    .onConflictDoNothing();
  return json({ ok: true, related: { id: target.id, issue_key: target.issue_key, summary: target.summary } }, 201);
});
