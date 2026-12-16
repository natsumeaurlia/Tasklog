import { and, eq, exists, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { sha256Hex } from '#server/auth.ts';
import { dispatchReplyEmails } from '#server/comment-reply-mail.ts';
import { waitForDeliveries } from '#server/deliveries.ts';
import { recipientAccess } from '#server/db.ts';
import { dispatchReplyWebhooks } from '#server/comment-reply-webhooks.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { applyIssueUpdate, requireIssue } from '#server/issues.ts';
import { reindexIssue } from '#server/jp-search.ts';
import { orm } from '#server/orm.ts';
import { visibleProjectsWhere } from '#server/projects.ts';
import { commentInboxReplies, commentReplyRequests, issueComments, notifications, users } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;
  const commentId = Number(digitsParam(c, 'id'));
  if (!commentId || user.link || user.connector) return apiNotFound(c);
  const { env, ctx, url, request } = apiContext(c);
  const {
    content,
    notification_id: id,
    last_reply_id: previous,
    request_id: requestId,
    if_read_version: version,
    is_internal: internal,
  } = await parseBody(request);
  if (typeof content !== 'string' || !content.trim()) return error('返信を入力してください', 400, 'INVALID_REPLY');
  if (
    (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) ||
    typeof requestId !== 'string' ||
    !/^[a-z0-9-]{7,64}$/i.test(requestId) ||
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof previous !== 'number' ||
    !Number.isSafeInteger(previous) ||
    previous < 0 ||
    typeof internal !== 'boolean'
  ) {
    return error('返信ID・返信元の通知・公開範囲を確認してください', 400, 'INVALID_REPLY');
  }

  const db = orm(env.DB);
  const fingerprint = await sha256Hex(JSON.stringify([user.id, issue.id, commentId, previous, internal, content.trim()]));
  const target = db
    .select({
      replyId: sql<number | null>`${commentInboxReplies.reply_id}`.as('last_reply_id'),
      savedId: sql<number | null>`${commentReplyRequests.reply_id}`.as('saved_request'),
      readVersion: notifications.read_version,
      committedVersion: sql<number | null>`${commentReplyRequests.read_version}`.as('committed_version'),
      fingerprint: commentReplyRequests.fingerprint,
    })
    .from(notifications)
    .innerJoin(issueComments, eq(issueComments.id, notifications.comment_id))
    .leftJoin(commentInboxReplies, eq(commentInboxReplies.notification_id, notifications.id))
    .leftJoin(
      commentReplyRequests,
      and(eq(commentReplyRequests.notification_id, notifications.id), eq(commentReplyRequests.request_id, requestId))
    )
    .where(
      and(
        eq(notifications.id, id),
        eq(notifications.user_id, user.id),
        eq(notifications.project_id, issue.project_id),
        eq(notifications.issue_id, issue.id),
        eq(issueComments.issue_id, issue.id),
        eq(issueComments.id, commentId),
        eq(issueComments.is_internal, Number(internal)),
        exists(
          db
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.id, user.id), eq(users.status, 'active'), recipientAccess(issue.project_id, internal)))
        ),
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
        .where(
          and(
            sql`coalesce(last_reply_id, 0) = ${replyId}`,
            original.savedId === null
              ? sql`read_version = ${original.readVersion} AND saved_request IS NULL`
              : sql`saved_request = ${original.savedId} AND fingerprint = ${fingerprint}`
          )
        )
    );
  const finish = async (replyId: number, readVersion: number) => {
    const jobs = [dispatchReplyEmails(env, { replyId, origin: url.origin })];
    if (!internal) jobs.push(dispatchReplyWebhooks(env, ctx, replyId));
    try {
      await waitForDeliveries(jobs);
    } catch (err) {
      console.error('Reply saved with pending deliveries', replyId, err instanceof AggregateError ? err.errors.length : 1);
    }
    let current;
    try {
      current = await db
        .select({ read_version: notifications.read_version })
        .from(notifications)
        .where(and(eq(notifications.id, id), eq(notifications.user_id, user.id)))
        .get();
    } catch (err) {
      console.warn('Could not verify the read version after saving reply', replyId, err instanceof Error ? err.name : 'unknown');
    }
    const committed = original.savedId === null ? readVersion : original.committedVersion;
    return json({
      commentId: replyId,
      read_version: current?.read_version ?? readVersion,
      undoable: current?.read_version === committed ? undefined : false,
    });
  };
  const conflict = () => error('返信が変更または削除されています。再読み込みしてください', 409, 'CONFLICT');
  if (original.savedId !== null) {
    // A retry can resume delivery but must preserve any later read or unread operation.
    const replyId = original.savedId;
    if (original.fingerprint !== fingerprint || original.replyId !== replyId) return conflict();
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
    const saved = await db
      .select({ read_version: notifications.read_version })
      .from(notifications)
      .where(and(eq(notifications.id, id), matchesReply(replyId), sameReply))
      .get();
    if (saved) {
      await reindexIssue(env.DB, issue.id);
      return finish(replyId, saved.read_version);
    }
    return conflict();
  }
  if ((original.replyId ?? 0) !== previous) return conflict();
  if (version !== undefined && version !== original.readVersion)
    return error('既読状態が変更されています。再読み込みしてください', 409, 'CONFLICT');

  const result = await applyIssueUpdate(env, ctx, user, issue, { comment: content, is_internal: internal }, url.origin, role, {
    notificationId: id,
    requestId,
    fingerprint,
    guard: matchesReply(previous),
    audit: {
      user,
      request,
      category: 'issue',
      action: 'コメントに返信',
      target: `${issue.issue_key} / コメント #${commentId}`,
    },
  });
  if (result.error !== null) return error(result.error, result.conflict ? 409 : (result.status ?? 400), result.code ?? 'ERROR');
  if (result.commentId === null || result.readVersion === undefined) return error('返信の保存を確認できません', 409, 'CONFLICT');
  return finish(result.commentId, result.readVersion);
});
