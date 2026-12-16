import { sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { sha256Hex } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { guardedAuditLog } from '#server/audit.ts';
import { rawBatchItem } from '#server/orm.ts';
import { auditLogs } from '#server/schema.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue, visibleCommentsSql } from '#server/issues.ts';
import { isReaction } from '../../../../../../spec/comment-reactions.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;
  const id = Number(digitsParam(c, 'id'));
  if (!id || user.link || user.connector) return apiNotFound(c);

  const {
    emoji,
    notification_id: notificationId,
    is_read: read,
    if_emoji: expected,
    if_read_version: version,
    undo_id: undoId,
    request_id: requestId,
  } = await parseBody(c.req.raw);
  if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || !notificationId))
    return error('既読状態のバージョンを確認してください', 400, 'INVALID_NOTIFICATION');
  const operationId = undoId === undefined ? requestId : undoId;
  if (
    (undoId !== undefined && requestId !== undefined) ||
    (operationId !== undefined && (typeof operationId !== 'string' || !/^[a-z0-9-]{7,64}$/i.test(operationId) || version === undefined))
  )
    return error('操作のIDを確認してください', 400, 'INVALID_NOTIFICATION');
  const keep = emoji === 'keep' && notificationId !== undefined;
  if (!keep && emoji !== 'none' && !isReaction(emoji)) return error('リアクションを選んでください', 400, 'INVALID_REACTION');
  if (expected !== undefined && expected !== 'none' && !isReaction(expected))
    return error('元のリアクションが不正です', 400, 'INVALID_REACTION');
  if (notificationId !== undefined || read !== undefined) {
    if (typeof notificationId !== 'number' || !Number.isSafeInteger(notificationId) || notificationId < 1 || typeof read !== 'boolean') {
      return error('通知IDと既読状態を指定してください', 400, 'INVALID_NOTIFICATION');
    }
  }

  const db = c.env.DB;
  const scope = `FROM issue_comments cm
    LEFT JOIN comment_reactions r ON r.comment_id = cm.id AND r.user_id = ?
    ${notificationId ? 'JOIN notifications n ON n.issue_id = cm.issue_id AND n.comment_id = cm.id' : ''}
    WHERE cm.id = ? AND cm.issue_id = ? AND TRIM(cm.content) != '' ${visibleCommentsSql(user, role)}
    ${
      notificationId
        ? `AND n.id = ? AND n.user_id = ? AND n.project_id = ? AND n.reason != 'reaction'
        AND NOT EXISTS (SELECT 1 FROM notification_snoozes ns WHERE ns.notification_id = n.id AND ns.user_id = n.user_id
          AND ns.snoozed_until > datetime('now'))`
        : ''
    }`;
  const args = [user.id, id, issue.id, ...(notificationId ? [notificationId, user.id, issue.project_id] : [])];
  const comment = await db
    .prepare(`SELECT cm.created_by, cm.is_internal, r.emoji${notificationId ? ', n.read_version, n.inbox_action' : ''} ${scope}`)
    .bind(...args)
    .first<{ created_by: number | null; is_internal: number; emoji: string | null; read_version?: number; inbox_action?: string | null }>();
  if (!comment) return error('コメントまたは通知が見つかりません', 404, 'NOT_FOUND');

  const stale = () => error('既読状態または応答が変更されています。再読み込みしてください', 409, 'CONFLICT');
  const current = isReaction(comment.emoji) ? comment.emoji : 'none';
  // Only a retry of this exact swipe or undo can reuse the committed version.
  const receipt = operationId
    ? await sha256Hex(JSON.stringify([requestId === undefined ? undoId : 'swipe:' + operationId, version, expected, emoji, read]))
    : null;
  if (receipt && comment.inbox_action === receipt + comment.read_version) return json({ ok: true, read_version: comment.read_version });
  if (version !== undefined && comment.read_version !== version) return stale();
  if (expected !== undefined && current !== expected && (version !== undefined || current !== emoji)) return stale();
  const changed = !keep && emoji !== current;
  const target = `SELECT cm.id ${scope} AND cm.is_internal = ? AND r.emoji IS ? ${notificationId ? 'AND n.read_version = ?' : ''}`;
  const bindings = [...args, comment.is_internal, comment.emoji, ...(notificationId ? [comment.read_version] : [])];
  const writes: D1PreparedStatement[] = [];
  let allowed = target;
  let params = bindings;
  const action = crypto.randomUUID();
  if (notificationId) {
    // Claim the card only if the original choice and version still match. A concurrent change
    // to the same destination emoji must not let any part of a refused swipe through.
    writes.push(
      db
        .prepare(
          `UPDATE notifications SET is_read = ?, inbox_action = ?, read_version = read_version + ?
        WHERE id = ? AND comment_id IN (${target}) RETURNING id`
        )
        .bind(Number(read), action, Number(changed), notificationId, ...bindings)
    );
    allowed = 'SELECT comment_id FROM notifications WHERE id = ? AND inbox_action = ?';
    params = [notificationId, action];
  } else {
    writes.push(db.prepare(target).bind(...bindings));
    if (changed) {
      // A detail-page edit invalidates an earlier undo, even if the user later picks the same icon.
      writes.push(
        db
          .prepare(
            `UPDATE notifications SET read_version = read_version + 1
        WHERE user_id = ? AND comment_id = ? AND EXISTS (${target})`
          )
          .bind(user.id, id, ...bindings)
      );
    }
  }
  if (changed && emoji === 'none') {
    writes.push(db.prepare(`DELETE FROM comment_reactions WHERE user_id = ? AND comment_id IN (${allowed})`).bind(user.id, ...params));
  } else if (changed) {
    const recipient = comment.created_by === user.id ? null : comment.created_by;
    // Replacing the row moves an updated choice to the top of the author's responses.
    writes.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO comment_reactions (comment_id, user_id, emoji, recipient_id, responded_at)
         SELECT ?, ?, ?, ?, datetime('now') WHERE EXISTS (${allowed})`
        )
        .bind(id, user.id, emoji, recipient, ...params)
    );
  }
  if (changed) {
    // changes() must immediately follow the guarded reaction INSERT or DELETE.
    const audit = guardedAuditLog(
      db,
      {
        user,
        request: c.req.raw,
        category: 'issue',
        action: 'コメントのリアクションを変更',
        target: `${issue.issue_key} / コメント #${id}`,
      },
      sql`changes() > 0`
    ).returning({ id: auditLogs.id });
    writes.push(rawBatchItem(db, audit).statement);
  }
  if (receipt) {
    writes.push(
      db
        .prepare('UPDATE notifications SET inbox_action = ? || read_version WHERE id = ? AND inbox_action = ?')
        .bind(receipt, notificationId, action)
    );
  }
  // RETURNING precedes the read-version trigger. Read its final value inside the same batch.
  if (notificationId)
    writes.push(db.prepare('SELECT read_version FROM notifications WHERE id = ? AND user_id = ?').bind(notificationId, user.id));
  const results = await db.batch<{ read_version: number }>(writes);
  if (!results[0].results.length) return stale();
  return json({ ok: true, read_version: notificationId ? results.at(-1)!.results[0].read_version : undefined });
});
