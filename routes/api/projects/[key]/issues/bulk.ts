import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { flushStorageDeletes } from '#server/files.ts';
import { json, error, nowSql, parseBody } from '#server/http.ts';
import { applyIssueUpdate } from '#server/issues.ts';
import { requireProject } from '#server/projects.ts';
import type { IssueRow } from '#server/types.ts';
import { dispatchProjectWebhooks } from '#server/webhooks.ts';

const BULK_FIELDS = ['status_id', 'assignee_id', 'priority_id', 'milestone_id', 'category_id', 'issue_type_id', 'resolution_id'];

// Updates retain the per-issue validation, change history and notifications of a single edit.
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const ids: number[] = Array.isArray(body.issueIds) ? body.issueIds.map(Number).filter(Boolean) : [];
  if (ids.length === 0) return error('対象の課題を選択してください', 400);
  const selected = JSON.stringify(ids);
  if (body.action === 'delete') {
    // Keep the project boundary on every statement. The file queue, history,
    // search index and rows commit together, before any external side effects.
    const match = 'project_id=? AND id IN (SELECT value FROM json_each(?))';
    const targets = `SELECT id FROM issues WHERE ${match}`;
    const index = `entity_type='issue' AND entity_id IN (${targets})`;
    const [files, , , , removed] = await env.DB.batch<Record<string, string>>([
      env.DB.prepare(
        `INSERT OR IGNORE INTO pending_storage_deletes(r2_key)
         SELECT r2_key FROM attachments WHERE issue_id IN (${targets}) AND r2_key<>'' RETURNING r2_key`
      ).bind(project.id, selected),
      env.DB.prepare(
        `INSERT INTO activities(project_id,type,content_json,created_by,created_at)
         SELECT project_id,4,json_object('issue_key',issue_key,'summary',summary),?,? FROM issues WHERE ${match}`
      ).bind(user.id, nowSql(), project.id, selected),
      env.DB.prepare(`DELETE FROM search_index_fts WHERE rowid IN (SELECT id FROM search_index_meta WHERE ${index})`).bind(
        project.id,
        selected
      ),
      env.DB.prepare(`DELETE FROM search_index_meta WHERE ${index}`).bind(project.id, selected),
      env.DB.prepare(`DELETE FROM issues WHERE ${match} RETURNING issue_key,summary`).bind(project.id, selected),
    ]);
    const keys = files.results.map((row) => row.r2_key);
    await flushStorageDeletes(env, keys).catch(() => console.warn('Bulk attachment deletion deferred', project.id));
    if (removed.results.length) {
      dispatchProjectWebhooks(env, ctx, {
        projectId: project.id,
        event: 'issue.deleted',
        actor: user,
        payloads: removed.results,
      });
    }
    return json({ deleted: removed.results.length });
  }

  const { results: issues } = await env.DB.prepare('SELECT * FROM issues WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))')
    .bind(project.id, selected)
    .all<IssueRow>();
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
