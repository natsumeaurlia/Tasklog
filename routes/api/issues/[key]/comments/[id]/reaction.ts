import { defineHandler } from 'void';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { notifiableUserIds } from '#server/db.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue, visibleCommentsSql } from '#server/issues.ts';
import { isReaction } from '../../../../../../spec/comment-reactions.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;
  const id = Number(digitsParam(c, 'id'));
  if (!id || user.link || user.connector) return apiNotFound(c);

  const { emoji, notification_id: notificationId, is_read: read, if_emoji: expected } = await parseBody(c.req.raw);
  if (emoji !== 'none' && !isReaction(emoji)) return error('リアクションを選んでください', 400, 'INVALID_REACTION');
  if (expected !== undefined && !isReaction(expected)) return error('元のリアクションが不正です', 400, 'INVALID_REACTION');
  if (notificationId !== undefined || read !== undefined) {
    if (typeof notificationId !== 'number' || !Number.isSafeInteger(notificationId) || notificationId < 1 || typeof read !== 'boolean') {
      return error('通知IDと既読状態を指定してください', 400, 'INVALID_NOTIFICATION');
    }
  }

  const db = c.env.DB;
  const scope = `FROM issue_comments cm
    LEFT JOIN comment_reactions r ON r.comment_id = cm.id AND r.user_id = ?
    WHERE cm.id = ? AND cm.issue_id = ? AND TRIM(cm.content) != '' ${visibleCommentsSql(user, role)}
    ${
      notificationId
        ? `AND EXISTS (
      SELECT 1 FROM notifications n
      LEFT JOIN notification_snoozes ns ON ns.notification_id = n.id AND ns.user_id = n.user_id
      WHERE n.id = ? AND n.user_id = ? AND n.project_id = ? AND n.issue_id = cm.issue_id AND n.comment_id = cm.id
        AND n.reason != 'reaction' AND (ns.snoozed_until IS NULL OR ns.snoozed_until <= datetime('now'))
    )`
        : ''
    }`;
  const args = [user.id, id, issue.id, ...(notificationId ? [notificationId, user.id, issue.project_id] : [])];
  const comment = await db
    .prepare(`SELECT cm.created_by, cm.is_internal, r.emoji ${scope}`)
    .bind(...args)
    .first<{ created_by: number | null; is_internal: number; emoji: string | null }>();
  if (!comment) return error('コメントまたは通知が見つかりません', 404, 'NOT_FOUND');

  // All statements check the same snapshot until the last one changes the reaction.
  // In particular an undo must not overwrite a newer choice made on another device.
  const stale = () => error('リアクションが変更されています。再読み込みしてください', 409, 'CONFLICT');
  if (expected !== undefined && comment.emoji !== expected) return stale();
  const target = `SELECT cm.id ${scope} AND r.emoji IS ? AND cm.is_internal = ?`;
  const bindings = [...args, comment.emoji, comment.is_internal];
  const writes = [db.prepare(target).bind(...bindings)];
  if (notificationId) {
    writes.push(
      db
        .prepare(`UPDATE notifications SET is_read = ? WHERE id = ? AND user_id = ? AND comment_id IN (${target})`)
        .bind(Number(read), notificationId, user.id, ...bindings)
    );
  }
  if (emoji === 'none') {
    writes.push(
      db
        .prepare(`DELETE FROM notifications WHERE reason = 'reaction' AND sender_id = ? AND comment_id IN (${target})`)
        .bind(user.id, ...bindings),
      db.prepare(`DELETE FROM comment_reactions WHERE user_id = ? AND comment_id IN (${target})`).bind(user.id, ...bindings)
    );
  } else {
    if (!comment.emoji) {
      const [author] = await notifiableUserIds(db, {
        userIds: [comment.created_by],
        senderId: user.id,
        projectId: issue.project_id,
        issueId: issue.id,
        reason: 'reaction',
        excludeGuests: Boolean(comment.is_internal),
      });
      if (author) {
        writes.push(
          db
            .prepare(
              `INSERT INTO notifications (user_id, project_id, issue_id, comment_id, sender_id, reason)
          SELECT ?, ?, ?, ?, ?, 'reaction' WHERE EXISTS (${target})`
            )
            .bind(author, issue.project_id, issue.id, id, user.id, ...bindings)
        );
      }
    }
    writes.push(
      db
        .prepare(
          `INSERT INTO comment_reactions (comment_id, user_id, emoji)
      SELECT ?, ?, ? WHERE EXISTS (${target})
      ON CONFLICT (comment_id, user_id) DO UPDATE SET emoji = excluded.emoji`
        )
        .bind(id, user.id, emoji, ...bindings)
    );
  }
  const [matched] = await db.batch(writes);
  if (!matched.results.length) return stale();
  return json({ ok: true, previous: comment.emoji });
});
