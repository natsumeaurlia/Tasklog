import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { saveWork, versionNumber, workChange } from '#server/personal-work.ts';
import { visibleNotifications } from '#server/projects.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const id = Number(digitsParam(c, 'id'));
  if (!id || user.link || user.connector) return apiNotFound(c);
  const body = await parseBody(c.req.raw);
  const { is_read: read, if_read_version: version } = body;
  const change = workChange(body);
  if (
    typeof read !== 'boolean' ||
    !versionNumber(version) ||
    (!change && ['pinned', 'completed', 'if_work_version'].some((k) => k in body))
  )
    return error('通知と自分の仕事の状態を確認してください', 400, 'INVALID_NOTIFICATION');

  const db = c.env.DB;
  const scope = visibleNotifications(user);
  // Only the row claimed by this batch can change personal work. Both revisions
  // must still match when the read is written, including on undo from another tab.
  const claim = crypto.randomUUID();
  const update = db
    .prepare(
      `UPDATE notifications AS n SET is_read=?,inbox_action=?
    WHERE n.id=? AND n.read_version=? AND ${scope.sql}
    AND NOT EXISTS (SELECT 1 FROM notification_snoozes ns WHERE ns.notification_id=n.id AND ns.user_id=n.user_id
      AND ns.snoozed_until>datetime('now'))
    ${
      change
        ? `AND EXISTS (SELECT 1 FROM issues i LEFT JOIN personal_work w ON w.issue_id=i.id AND w.user_id=n.user_id
      WHERE i.id=n.issue_id AND i.project_id=n.project_id AND COALESCE(w.version,0)=?)`
        : ''
    }`
    )
    .bind(Number(read), claim, id, version, ...scope.params, ...(change ? [change.version] : []));
  const work = change
    ? saveWork(db, change, 'SELECT user_id AS owner_id,issue_id FROM notifications WHERE id=? AND user_id=? AND inbox_action=?', [
        id,
        user.id,
        claim,
      ])
    : null;
  const [saved, receipt] = await db.batch<{ read_version: number }>([
    update,
    db.prepare('SELECT read_version FROM notifications WHERE id=? AND user_id=? AND inbox_action=?').bind(id, user.id, claim),
    ...(work ? [work] : []),
  ]);
  if (!saved.meta.changes) return error('通知または自分の仕事が変更されています。最新の状態を確認してください。', 409, 'CONFLICT');
  return json({ ok: true, read_version: receipt.results[0].read_version, work_version: change ? change.version + 1 : undefined });
});
