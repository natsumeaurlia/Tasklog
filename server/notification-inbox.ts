import type { CloudContext } from 'void';
import { isReaction, REACTIONS, type Reaction } from '../spec/comment-reactions.ts';
import { error, json } from './http.ts';
import { visibleCommentsSql } from './issues.ts';
import { makeSnippetSource } from './jp-search.ts';
import { workColumns } from './personal-work.ts';
import { visibleInternalSql, visibleNotifications, visibleProjects } from './projects.ts';
import type { AuthUser, UserRole } from './types.ts';
import { unreadNotificationsStatement } from './users.ts';

type CommentProject = { id: number; role: UserRole };
const validId = (v: string) => /^\d+$/.test(v) && Number.isSafeInteger(Number(v)) && Number(v) > 0;

export function inboxSelection(user: AuthUser, project?: string, comments?: CommentProject) {
  // The global queue includes assignments and field-only changes. Only a visible, non-empty
  // message is a reply/reaction target. The project comment endpoint retains its narrower scope.
  const from = `FROM notifications n
    LEFT JOIN projects p ON p.id=n.project_id
    LEFT JOIN issues i ON i.id=n.issue_id AND i.project_id=n.project_id
    LEFT JOIN issue_comments cm ON cm.id=n.comment_id AND cm.issue_id=i.id AND TRIM(cm.content)!=''
    LEFT JOIN issue_ball_holders b ON b.issue_id=i.id
    LEFT JOIN notification_snoozes ns ON ns.notification_id=n.id AND ns.user_id=n.user_id`;
  const global = visibleNotifications(user);
  const scope = `${global.sql} AND (ns.snoozed_until IS NULL OR ns.snoozed_until <= datetime('now'))
    ${comments ? `AND n.project_id=? AND cm.id IS NOT NULL ${visibleCommentsSql(user, comments.role)}` : project ? 'AND p.project_key=?' : ''}`;
  const params = [...global.params, ...(comments ? [comments.id] : project ? [project] : [])];
  const attention = "(n.reason IN ('mention','review') OR n.review_requested=1 OR b.user_id=n.user_id)";
  return { from, scope, params, attention };
}

export async function inboxPage(c: CloudContext, user: AuthUser, comments?: CommentProject) {
  const notificationId = c.req.query('notification_id');
  const filter = notificationId === undefined ? (c.req.query('filter') ?? 'unread') : 'unread';
  const before = notificationId === undefined ? c.req.query('before') : undefined;
  const project = comments ? undefined : c.req.query('project');
  if (notificationId !== undefined && !validId(notificationId))
    return error('notification_id には通知IDを指定してください', 400, 'INVALID_QUERY');
  if (before !== undefined && !validId(before)) return error('before には通知IDを指定してください', 400, 'INVALID_QUERY');
  if (!comments && filter === 'responses') return inboxResponses(c, user);
  if (filter !== 'unread' && filter !== 'attention' && filter !== 'read')
    return error('filter は unread, attention, read のいずれかを指定してください', 400, 'INVALID_QUERY');
  const limit = c.req.query('limit') ?? '10';
  if (!/^\d+$/.test(limit) || Number(limit) > 20) return error('limit は0から20の整数で指定してください', 400, 'INVALID_QUERY');

  const { from, scope, params, attention } = inboxSelection(user, project, comments);
  const counts = c.env.DB.prepare(
    `SELECT COUNT(*) AS unreadCount,COUNT(*) FILTER (WHERE ${attention}) AS attentionCount
       ${from} WHERE ${scope} AND n.is_read=0`
  ).bind(...params);
  const size = Number(limit);
  // Cursor pagination stays stable while cards move between unread and read.
  const selection = notificationId
    ? 'n.id=?'
    : `n.is_read=? ${filter === 'attention' ? `AND ${attention}` : ''} ${before ? 'AND n.id<?' : ''}`;
  const values = notificationId ? [Number(notificationId)] : [filter === 'read' ? 1 : 0, ...(before ? [Number(before)] : [])];
  const list = c.env.DB.prepare(
    `SELECT n.id,i.id AS issue_id,n.reason,n.review_requested,n.is_read,n.read_version,cm.id AS comment_id,rr.reply_id,
            COALESCE(cm.created_at,n.created_at) AS created_at,cm.content,cm.is_internal,cm.guest_author_name,
            u.name AS sender_name,u.avatar_color AS sender_color,r.emoji AS my_reaction,
            CASE WHEN json_valid(a.content_json) THEN json_extract(a.content_json,'$.via_connector') END AS via_connector,
            p.project_key,p.name AS project_name,p.icon_color,i.issue_key,i.summary AS issue_summary,i.due_date,
            st.name AS status_name,st.color AS status_color,CASE WHEN b.user_id=n.user_id THEN 1 ELSE 0 END AS has_ball,
            ${workColumns}
       ${from}
       LEFT JOIN users u ON u.id=CASE WHEN cm.id IS NOT NULL THEN cm.created_by ELSE n.sender_id END
       LEFT JOIN comment_reactions r ON r.comment_id=cm.id AND r.user_id=n.user_id
       LEFT JOIN comment_inbox_replies rr ON rr.notification_id=n.id
       LEFT JOIN activities a ON a.id=n.activity_id AND a.project_id=n.project_id AND a.comment_id IS n.comment_id
       LEFT JOIN statuses st ON st.id=i.status_id
       LEFT JOIN personal_work w ON w.user_id=n.user_id AND w.issue_id=i.id
       WHERE ${scope} AND ${selection}
       ORDER BY n.id DESC LIMIT ?`
  ).bind(...params, ...values, size + 1);
  const scoped = Boolean(project || comments);
  const [totals, ...rest] = await c.env.DB.batch<Record<string, unknown>>([
    counts,
    ...(scoped ? [unreadNotificationsStatement(c.env.DB, user)] : []),
    ...(size ? [list] : []),
  ]);
  const unreadNotifications = scoped ? rest[0].results[0].cnt : totals.results[0].unreadCount;
  const counters = { ...totals.results[0], unreadNotifications };
  if (!size) return json(counters);
  const rows = rest[scoped ? 1 : 0];
  const notifications = rows.results.slice(0, size);
  for (const row of notifications) if (!isReaction(row.my_reaction)) row.my_reaction = null;
  return json({ ...counters, notifications, nextBefore: rows.results.length > size ? notifications[size - 1].id : null });
}

export async function inboxResponses(c: CloudContext, user: AuthUser, comments?: CommentProject) {
  const before = c.req.query('before');
  if (before !== undefined && !validId(before)) return error('before には応答IDを指定してください', 400, 'INVALID_QUERY');
  const project = comments ? undefined : c.req.query('project');
  const visible = visibleProjects(user, 'i.project_id');
  const notes = visibleInternalSql(user, 'i.project_id', 'cm.is_internal');
  const scope = comments
    ? `i.project_id=? ${visibleCommentsSql(user, comments.role)}`
    : `${visible.sql} AND ${notes.sql} ${project ? 'AND p.project_key=?' : ''}`;
  const params = comments ? [comments.id] : [...visible.params, ...notes.params, ...(project ? [project] : [])];
  const { results } = await c.env.DB.prepare(
    `SELECT r.rowid AS id,r.emoji,r.responded_at,u.name AS sender_name,u.avatar_color AS sender_color,
      i.issue_key,i.summary AS issue_summary,cm.id AS comment_id,cm.is_internal,substr(cm.content,1,160) AS content
    FROM comment_reactions r
    JOIN issue_comments cm ON r.comment_id=cm.id AND cm.created_by=r.recipient_id
    JOIN issues i ON i.id=cm.issue_id JOIN projects p ON p.id=i.project_id
    JOIN users u ON u.id=r.user_id
    WHERE r.recipient_id=? AND TRIM(cm.content)!='' AND ${scope} ${before ? 'AND r.rowid<?' : ''}
    ORDER BY r.rowid DESC LIMIT 21`
  )
    .bind(user.id, ...params, ...(before ? [Number(before)] : []))
    .all<{ id: number; emoji: Reaction; content: string }>();
  const reactions = results.slice(0, 20).map((row) => ({ ...row, content: makeSnippetSource(row.content), label: REACTIONS[row.emoji] }));
  return json({ reactions, nextBefore: results.length > 20 ? reactions[19].id : null });
}
