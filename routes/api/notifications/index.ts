import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { error, json } from '#server/http.ts';
import { parseNotificationTab } from '#server/notification-prefs.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { visibleNotifications } from '#server/projects.ts';
import { userNotificationPrefs as prefs } from '#server/schema.ts';
import type { NotificationMode, NotificationRow } from '#server/types.ts';

type NotificationListRow = NotificationRow & {
  project_key: string | null;
  project_name: string | null;
  issue_key: string | null;
  issue_summary: string | null;
  sender_name: string | null;
  sender_color: string | null;
  via_connector: number | null;
  snoozed_until: string | null;
  is_snoozed: number;
  is_issue_muted: number;
};

type NotificationListItem = Omit<NotificationListRow, 'is_snoozed' | 'is_issue_muted'> & {
  is_snoozed: boolean;
  is_issue_muted: boolean;
};

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;

  const tab = parseNotificationTab(new URL(c.req.raw.url).searchParams.get('tab'));
  if (!tab) {
    return error('tab は active, snoozed, mentions のいずれかを指定してください', 400, 'INVALID_QUERY');
  }

  const { sql: scope, params } = visibleNotifications(user);
  const activeFilter = "(ns.snoozed_until IS NULL OR ns.snoozed_until <= datetime('now'))";
  const snoozedFilter = "ns.snoozed_until IS NOT NULL AND ns.snoozed_until > datetime('now')";

  const tabWhere = tab === 'snoozed' ? snoozedFilter : tab === 'mentions' ? `n.reason = 'mention' AND ${activeFilter}` : activeFilter;
  const orderBy =
    tab === 'snoozed'
      ? 'ns.snoozed_until ASC, n.created_at DESC, n.id DESC'
      : 'MAX(n.created_at, COALESCE(ns.snoozed_until, n.created_at)) DESC, n.id DESC';

  const prefQuery = rawBatchItem(c.env.DB, orm(c.env.DB).select({ mode: prefs.mode }).from(prefs).where(eq(prefs.user_id, user.id)));
  const [listRes, unreadRes, snoozedRes, prefRes] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT n.id, n.user_id, n.project_id, n.issue_id, n.comment_id, n.activity_id, n.reason, n.is_read, n.sender_id, n.created_at, n.read_version,
                p.project_key, p.name as project_name, i.issue_key, i.summary as issue_summary,
                s.name as sender_name, s.avatar_color as sender_color,
                CASE WHEN json_valid(a.content_json) THEN json_extract(a.content_json, '$.via_connector') END AS via_connector,
                ns.snoozed_until as snoozed_until,
                CASE WHEN ${snoozedFilter} THEN 1 ELSE 0 END as is_snoozed,
                CASE WHEN im.issue_id IS NOT NULL THEN 1 ELSE 0 END as is_issue_muted
         FROM notifications n
         LEFT JOIN projects p ON p.id = n.project_id
         LEFT JOIN issues i ON i.id = n.issue_id
         LEFT JOIN users s ON s.id = n.sender_id
         LEFT JOIN activities a ON a.id = n.activity_id AND a.comment_id = n.comment_id
         LEFT JOIN notification_snoozes ns ON ns.notification_id = n.id AND ns.user_id = n.user_id
         LEFT JOIN issue_notification_mutes im ON im.issue_id = n.issue_id AND im.user_id = n.user_id
         WHERE ${scope} AND ${tabWhere}
         ORDER BY ${orderBy}
         LIMIT 50`
    ).bind(...params),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS c
       FROM notifications n
       LEFT JOIN notification_snoozes ns ON ns.notification_id = n.id AND ns.user_id = n.user_id
       WHERE ${scope} AND n.is_read = 0 AND ${activeFilter}`
    ).bind(...params),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS c
       FROM notifications n
       JOIN notification_snoozes ns ON ns.notification_id = n.id AND ns.user_id = n.user_id
       WHERE ${scope} AND ${snoozedFilter}`
    ).bind(...params),
    prefQuery.statement,
  ]);

  const rows = listRes.results as NotificationListRow[];
  const notifications: NotificationListItem[] = rows.map((row) => ({
    ...row,
    is_snoozed: Boolean(row.is_snoozed),
    is_issue_muted: Boolean(row.is_issue_muted),
  }));
  const unread = unreadRes.results[0] as { c: number } | undefined;
  const snoozed = snoozedRes.results[0] as { c: number } | undefined;
  const mode: NotificationMode = prefQuery.rows(prefRes).at(0)?.mode === 'mentions_only' ? 'mentions_only' : 'all';

  return json({
    notifications,
    unreadCount: unread?.c ?? 0,
    snoozedCount: snoozed?.c ?? 0,
    mode,
    tab,
  });
});
