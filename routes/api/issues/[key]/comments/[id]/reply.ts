import { and, eq, exists, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { dispatchReplyWebhooks } from '#server/comment-reply-webhooks.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { applyIssueUpdate, requireIssue } from '#server/issues.ts';
import { reindexIssue } from '#server/jp-search.ts';
import { orm } from '#server/orm.ts';
import { visibleInternalWhere, visibleProjectsWhere } from '#server/projects.ts';
import { commentInboxReplies, issueComments, notifications } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;
  const commentId = Number(digitsParam(c, 'id'));
  if (!commentId || user.link || user.connector) return apiNotFound(c);
  const { env, ctx, url, request } = apiContext(c);
  const { content, notification_id: id, last_reply_id: previous, is_internal: internal } = await parseBody(request);
  if (typeof content !== 'string' || !content.trim()) return error('返信を入力してください', 400, 'INVALID_REPLY');
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof previous !== 'number' ||
    !Number.isSafeInteger(previous) ||
    previous < 0 ||
    typeof internal !== 'boolean'
  ) {
    return error('返信元の通知と公開範囲を確認してください', 400, 'INVALID_REPLY');
  }

  const db = orm(env.DB);
  const target = db
    .select({ replyId: commentInboxReplies.reply_id })
    .from(notifications)
    .innerJoin(issueComments, eq(issueComments.id, notifications.comment_id))
    .leftJoin(commentInboxReplies, eq(commentInboxReplies.notification_id, notifications.id))
    .where(
      and(
        eq(notifications.id, id),
        eq(notifications.user_id, user.id),
        eq(notifications.project_id, issue.project_id),
        eq(notifications.issue_id, issue.id),
        eq(issueComments.issue_id, issue.id),
        eq(issueComments.id, commentId),
        eq(issueComments.is_internal, Number(internal)),
        visibleInternalWhere(user, notifications.project_id, issueComments.is_internal),
        visibleProjectsWhere(user, notifications.project_id),
        sql`trim(${issueComments.content}) != '' AND ${notifications.reason} != 'reaction'
        AND NOT EXISTS (SELECT 1 FROM notification_snoozes ns WHERE ns.notification_id = ${notifications.id}
          AND ns.user_id = ${user.id} AND ns.snoozed_until > datetime('now'))`
      )
    );
  const original = await target.get();
  if (!original) return error('返信元のコメント通知が見つかりません', 404, 'NOT_FOUND');
  const matchesReply = (replyId: number) =>
    exists(
      db
        .select()
        .from(target.as('card'))
        .where(sql`coalesce(reply_id, 0) = ${replyId}`)
    );
  const finish = async (replyId: number, readVersion: number) => {
    if (!internal) await dispatchReplyWebhooks(env, ctx, replyId, user);
    return json({ commentId: replyId, read_version: readVersion });
  };
  if ((original.replyId ?? 0) !== previous) {
    // A receipt includes the activity and in-app notifications. A retry may still need to
    // mark the card read again if another client made it unread after the first attempt.
    const replyId = original.replyId ?? 0;
    const sameReply = exists(
      db
        .select()
        .from(issueComments)
        .where(
          and(
            eq(issueComments.id, replyId),
            eq(issueComments.issue_id, issue.id),
            eq(issueComments.created_by, user.id),
            eq(issueComments.is_internal, Number(internal)),
            eq(issueComments.content, content.trim())
          )
        )
    );
    const [matched, [saved]] = await db.batch([
      db
        .update(notifications)
        .set({ is_read: 1 })
        .where(and(eq(notifications.id, id), matchesReply(replyId), sameReply))
        .returning({ id: notifications.id }),
      db.select({ read_version: notifications.read_version }).from(notifications).where(eq(notifications.id, id)),
    ]);
    if (matched.length) {
      await reindexIssue(env.DB, issue.id);
      return finish(replyId, saved.read_version);
    }
    return error('別の返信があります。再読み込みしてください', 409, 'CONFLICT');
  }

  const result = await applyIssueUpdate(env, ctx, user, issue, { comment: content, is_internal: internal }, url.origin, role, {
    notificationId: id,
    guard: matchesReply(previous),
  });
  if (result.error !== null) return error(result.error, result.conflict ? 409 : (result.status ?? 400), result.code ?? 'ERROR');
  if (result.commentId === null || result.readVersion === undefined) return error('返信の保存を確認できません', 409, 'CONFLICT');
  return finish(result.commentId, result.readVersion);
});
