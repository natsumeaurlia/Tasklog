import { defineHandler } from 'void';
import { json, error, parseBody } from '#server/http.ts';
import { getIssueByKeyOrId, requireIssue } from '#server/issues.ts';
import { projectRole } from '#server/projects.ts';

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
  await c.env.DB.prepare('INSERT OR IGNORE INTO issue_relations (issue_id, related_issue_id, relation_type) VALUES (?, ?, ?)')
    .bind(issue.id, target.id, String(body.relation_type || 'relates'))
    .run();
  return json({ ok: true, related: { id: target.id, issue_key: target.issue_key, summary: target.summary } }, 201);
});
