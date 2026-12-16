import { defineHandler } from 'void';
import { error, json } from '#server/http.ts';
import { visibleCommentsSql } from '#server/issues.ts';
import { requireProject } from '#server/projects.ts';
import { unreadNotificationsStatement } from '#server/users.ts';
import { isReaction } from '../../../../spec/comment-reactions.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;

  const notificationId = c.req.query('notification_id');
  const filter = notificationId === undefined ? (c.req.query('filter') ?? 'unread') : 'unread';
  const before = notificationId === undefined ? c.req.query('before') : undefined;
  if (
    notificationId !== undefined &&
    (!/^\d+$/.test(notificationId) || !Number.isSafeInteger(Number(notificationId)) || Number(notificationId) < 1)
  ) {
    return error('notification_id には通知IDを指定してください', 400, 'INVALID_QUERY');
  }
  const limit = c.req.query('limit') ?? '10';
  if (filter !== 'unread' && filter !== 'attention' && filter !== 'read') {
    return error('filter は unread, attention, read のいずれかを指定してください', 400, 'INVALID_QUERY');
  }
  if (before !== undefined && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)) || Number(before) < 1)) {
    return error('before には通知IDを指定してください', 400, 'INVALID_QUERY');
  }
  if (!/^\d+$/.test(limit) || Number(limit) > 20) return error('limit は0から20の整数で指定してください', 400, 'INVALID_QUERY');

  // Field changes also create issue_comments rows, but have no message to read.
  const from = `FROM notifications n
    JOIN issues i ON i.id = n.issue_id AND i.project_id = n.project_id
    JOIN issue_comments cm ON cm.id = n.comment_id AND cm.issue_id = i.id
    LEFT JOIN issue_ball_holders b ON b.issue_id = i.id
    LEFT JOIN notification_snoozes ns ON ns.notification_id = n.id AND ns.user_id = n.user_id`;
  const scope = `n.user_id = ? AND n.project_id = ? AND n.reason != 'reaction' AND TRIM(cm.content) != ''
    AND (ns.snoozed_until IS NULL OR ns.snoozed_until <= datetime('now'))
    ${visibleCommentsSql(user, role)}`;
  const attention = "(n.reason IN ('mention', 'review') OR n.review_requested = 1 OR b.user_id = n.user_id)";
  const counts = c.env.DB.prepare(
    `SELECT COUNT(*) AS unreadCount, COUNT(*) FILTER (WHERE ${attention}) AS attentionCount
       ${from} WHERE ${scope} AND n.is_read = 0`
  ).bind(user.id, project.id);
  const size = Number(limit);

  // Advancing changes the read set. A cursor keeps skipped and newly arrived cards out of the next page.
  const selection = notificationId
    ? 'n.id = ?'
    : `n.is_read = ? ${filter === 'attention' ? `AND ${attention}` : ''} ${before ? 'AND n.id < ?' : ''}`;
  const params = notificationId ? [Number(notificationId)] : [filter === 'read' ? 1 : 0, ...(before ? [Number(before)] : [])];
  const list = c.env.DB.prepare(
    `SELECT n.id, n.issue_id, n.reason, n.review_requested, n.is_read, n.read_version, n.comment_id, rr.reply_id, cm.created_at, cm.content, cm.is_internal, cm.guest_author_name,
            u.name AS sender_name, u.avatar_color AS sender_color, r.emoji AS my_reaction,
            CASE WHEN json_valid(a.content_json) THEN json_extract(a.content_json, '$.via_connector') END AS via_connector,
            i.issue_key, i.summary AS issue_summary, st.name AS status_name, st.color AS status_color,
            CASE WHEN b.user_id = n.user_id THEN 1 ELSE 0 END AS has_ball
       ${from}
       LEFT JOIN users u ON u.id = cm.created_by
       LEFT JOIN comment_reactions r ON r.comment_id = cm.id AND r.user_id = n.user_id
       LEFT JOIN comment_inbox_replies rr ON rr.notification_id = n.id
       LEFT JOIN activities a ON a.id = n.activity_id AND a.comment_id = cm.id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE ${scope} AND ${selection}
       ORDER BY n.id DESC LIMIT ?`
  ).bind(user.id, project.id, ...params, size + 1);
  const [totals, bell, rows] = await c.env.DB.batch<Record<string, unknown>>([
    counts,
    unreadNotificationsStatement(c.env.DB, user),
    ...(size ? [list] : []),
  ]);
  const counters = { ...totals.results[0], unreadNotifications: bell.results[0].cnt };
  if (!size) return json(counters);
  const notifications = rows.results.slice(0, size);
  for (const row of notifications) if (!isReaction(row.my_reaction)) row.my_reaction = null;
  return json({ ...counters, notifications, nextBefore: rows.results.length > size ? notifications[size - 1].id : null });
});
