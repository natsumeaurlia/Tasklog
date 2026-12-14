import { refreshDiagramMentions } from '#server/diagrams/mentions.ts';
import { eq } from 'drizzle-orm';
import type { CloudContext } from 'void';
import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { reindexIssue } from '#server/jp-search.ts';
import { orm } from '#server/orm.ts';
import { isGuestRole } from '#server/projects.ts';
import { issueComments } from '#server/schema.ts';
import type { IssueCommentRow } from '#server/types.ts';

/** The comment named by `:id` on the issue, when the signed-in user wrote it or administers its project. */
async function requireOwnComment(
  c: CloudContext
): Promise<{ denied: Response; comment: null } | { denied: null; comment: IssueCommentRow }> {
  const id = digitsParam(c, 'id');
  // Id 0 is not an id, and this path needs one.
  if (id === null || !Number(id)) return { denied: apiNotFound(c), comment: null };
  const { env } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return { denied, comment: null };
  const comment = await env.DB.prepare('SELECT * FROM issue_comments WHERE id = ? AND issue_id = ?')
    .bind(Number(id), issue.id)
    .first<IssueCommentRow>();
  if (!comment || (comment.is_internal === 1 && isGuestRole(user, role))) {
    return { denied: error('コメントが見つかりません', 404, 'NOT_FOUND'), comment: null };
  }
  if (comment.created_by !== user.id && role !== 'admin') {
    return { denied: error('コメントを変更できるのは投稿者とプロジェクト管理者だけです', 403, 'FORBIDDEN'), comment: null };
  }
  return { denied: null, comment };
}

// Comment edit
export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, comment } = await requireOwnComment(c);
  if (denied) return denied;
  const body = await parseBody(request);
  await orm(env.DB)
    .update(issueComments)
    .set({ content: String(body.content || ''), updated_at: nowSql() })
    .where(eq(issueComments.id, comment.id))
    .run();
  const currentUser = c.get('currentUser');
  if (currentUser) await refreshDiagramMentions(env, 'comment', comment.id, currentUser.id, new URL(request.url).origin);
  await reindexIssue(env.DB, comment.issue_id);
  return json({ ok: true });
});

// Comment delete
export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, comment } = await requireOwnComment(c);
  if (denied) return denied;
  await orm(env.DB).delete(issueComments).where(eq(issueComments.id, comment.id));
  await reindexIssue(env.DB, comment.issue_id);
  return json({ ok: true });
});
