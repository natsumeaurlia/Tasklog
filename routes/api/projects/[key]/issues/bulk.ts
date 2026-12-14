import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { recordActivity } from '#server/db.ts';
import { deleteStoredFiles } from '#server/files.ts';
import { json, error, parseBody } from '#server/http.ts';
import { applyIssueUpdate } from '#server/issues.ts';
import { deleteSearchIndex } from '#server/jp-search.ts';
import { orm } from '#server/orm.ts';
import { requireProject } from '#server/projects.ts';
import { issues as issuesTable } from '#server/schema.ts';
import type { IssueRow } from '#server/types.ts';
import { dispatchProjectWebhooks } from '#server/webhooks.ts';

const BULK_FIELDS = ['status_id', 'assignee_id', 'priority_id', 'milestone_id', 'category_id', 'issue_type_id', 'resolution_id'];

// Bulk update/delete, issue by issue so each change is logged, notified and sent to webhooks like a single edit.
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const ids: number[] = Array.isArray(body.issueIds) ? body.issueIds.map(Number).filter(Boolean) : [];
  if (ids.length === 0) return error('対象の課題を選択してください', 400);
  const { results: issues } = await env.DB.prepare('SELECT * FROM issues WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))')
    .bind(project.id, JSON.stringify(ids))
    .all<IssueRow>();

  if (body.action === 'delete') {
    for (const issue of issues) {
      await recordActivity(env.DB, {
        projectId: project.id,
        type: 4,
        content: { issue_key: issue.issue_key, summary: issue.summary },
        userId: user.id,
      });
      await deleteStoredFiles(env, 'issue_id', issue.id);
      await deleteSearchIndex(env.DB, 'issue', issue.id);
      await orm(env.DB).delete(issuesTable).where(eq(issuesTable.id, issue.id));
      dispatchProjectWebhooks(env, ctx, {
        projectId: project.id,
        event: 'issue.deleted',
        actor: user,
        payload: { issue_key: issue.issue_key, summary: issue.summary },
      });
    }
    return json({ deleted: issues.length });
  }

  const changes: Record<string, unknown> = {};
  for (const key of BULK_FIELDS) {
    if (body[key] !== undefined && body[key] !== '__keep__') changes[key] = body[key];
  }
  if (Object.keys(changes).length === 0) return error('変更する項目を選択してください', 400);

  let updated = 0;
  for (const issue of issues) {
    const result = await applyIssueUpdate(env, ctx, user, issue, changes, new URL(request.url).origin);
    if (result.error !== null) return error(`${issue.issue_key}: ${result.error}`, 400);
    if (result.changeLog.length > 0) updated++;
  }
  return json({ updated });
});
