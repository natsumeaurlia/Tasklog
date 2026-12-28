import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { CloudContext } from 'void';
import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { refreshDiagramMentions } from '#server/diagrams/mentions.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { reindexIssue } from '#server/jp-search.ts';
import { finishProtectMemories, protectCommentMemoryStatements } from '#server/memory.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { connectorWriteWhere, hidesInternal, parseBoolFlag } from '#server/projects.ts';
import { issueComments } from '#server/schema.ts';
import type { IssueCommentRow } from '#server/types.ts';

/** The comment named by `:id` on the issue, when the signed-in user wrote it or administers its project. */
async function requireOwnComment(
  c: CloudContext
): Promise<
  { denied: Response; comment: null; target?: never } | { denied: null; comment: IssueCommentRow; target: SQL; canRestrict: boolean }
> {
  const id = digitsParam(c, 'id');
  // Id 0 is not an id, and this path needs one.
  if (id === null || !Number(id)) return { denied: apiNotFound(c), comment: null };
  const { env } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return { denied, comment: null };
  const comment = await env.DB.prepare('SELECT * FROM issue_comments WHERE id = ? AND issue_id = ?')
    .bind(Number(id), issue.id)
    .first<IssueCommentRow>();
  const publicOnly = hidesInternal(user, role);
  if (!comment || (user.connector && !comment.content) || (comment.is_internal === 1 && publicOnly)) {
    return { denied: error('コメントが見つかりません', 404, 'NOT_FOUND'), comment: null };
  }
  if (comment.created_by !== user.id && role !== 'admin') {
    return { denied: error('コメントを変更できるのは投稿者とプロジェクト管理者だけです', 403, 'FORBIDDEN'), comment: null };
  }
  const target = and(
    eq(issueComments.id, comment.id),
    eq(issueComments.issue_id, issue.id),
    publicOnly ? eq(issueComments.is_internal, 0) : undefined,
    connectorWriteWhere(user, issue.project_id)
  )!;
  return { denied: null, comment, target, canRestrict: !publicOnly };
}

// Comment edit
export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const access = await requireOwnComment(c);
  if (access.denied) return access.denied;
  const { comment, target, canRestrict } = access;
  const body = await parseBody(request);
  const restrict = body.is_internal !== undefined;
  if (restrict && !canRestrict) return error('ゲストユーザーは社内メモに変更できません', 403, 'FORBIDDEN');
  if (restrict && !parseBoolFlag(body.is_internal)) return error('社内メモを公開コメントには戻せません', 422, 'INVALID_BODY');
  if (!restrict && body.content === undefined) return error('コメント本文を指定してください', 400, 'INVALID_BODY');

  const change = orm(env.DB)
    .update(issueComments)
    .set({
      ...(body.content !== undefined ? { content: String(body.content ?? '') } : {}),
      ...(restrict ? { is_internal: 1 } : {}),
      updated_at: nowSql(),
    })
    .where(target);
  let result: D1Result;
  if (restrict) {
    // Feeds can outlive the comment (ON DELETE SET NULL). Mark their snapshots and the memories taken from it
    // in the same transaction, and retire public search material before rebuilding.
    const results = await env.DB.batch([
      rawBatchItem(env.DB, change).statement,
      env.DB.prepare(
        `UPDATE activities SET content_json=CASE
        WHEN json_valid(content_json) AND substr(ltrim(content_json),1,1)='{'
          THEN json_set(content_json,'$.is_internal',1) ELSE '{"is_internal":1}' END
        WHERE comment_id=?`
      ).bind(comment.id),
      env.DB.prepare(
        `DELETE FROM search_index_fts WHERE rowid IN
          (SELECT id FROM search_index_meta WHERE entity_type='issue' AND entity_id=?)`
      ).bind(comment.issue_id),
      env.DB.prepare("DELETE FROM search_index_meta WHERE entity_type='issue' AND entity_id=?").bind(comment.issue_id),
      ...protectCommentMemoryStatements(
        env.DB,
        comment.id,
        sql`EXISTS (SELECT 1 FROM issue_comments WHERE id = ${comment.id} AND is_internal = 1)`
      ),
    ]);
    result = results[0];
    await finishProtectMemories(env, results.slice(4));
  } else {
    result = await change.run();
  }
  if (!result.meta.changes) return apiNotFound(c);
  const currentUser = c.get('currentUser');
  if (currentUser && body.content !== undefined)
    await refreshDiagramMentions(env, 'comment', comment.id, currentUser.id, new URL(request.url).origin, String(body.content ?? ''));
  await reindexIssue(env.DB, comment.issue_id);
  return json({ ok: true });
});

// Comment delete
export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, comment, target } = await requireOwnComment(c);
  if (denied) return denied;
  const { meta } = await orm(env.DB).delete(issueComments).where(target).run();
  if (!meta.changes) return apiNotFound(c);
  await reindexIssue(env.DB, comment.issue_id);
  return json({ ok: true });
});
