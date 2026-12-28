import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { saveWork, versionNumber, workChange, workColumns } from '#server/personal-work.ts';
import { visibleProjects } from '#server/projects.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (user.link || user.connector) return apiNotFound(c);
  const visible = visibleProjects(user, 'i.project_id');
  const project = c.req.query('project');
  const { results } = await c.env.DB.prepare(
    `WITH related AS (
       SELECT issue_id AS id FROM personal_work WHERE user_id=?1 AND (pinned=1 OR completed=1)
       UNION SELECT issue_id FROM issue_ball_holders WHERE user_id=?1
       UNION SELECT id FROM issues WHERE created_by=?1
       UNION SELECT id FROM issues WHERE assignee_id=?1
       UNION SELECT issue_id FROM issue_assignees WHERE user_id=?1
     )
     SELECT i.id, i.issue_key, i.summary, i.due_date, p.project_key, p.name AS project_name, p.icon_color,
            holder.name AS holder_name, CASE WHEN b.user_id=?1 THEN 1 ELSE 0 END AS has_ball,
            COALESCE(st.is_closed,0) AS is_closed, ${workColumns}
       FROM related JOIN issues i ON i.id=related.id
       JOIN projects p ON p.id=i.project_id
       LEFT JOIN personal_work w ON w.issue_id=i.id AND w.user_id=?1
       LEFT JOIN issue_ball_holders b ON b.issue_id=i.id
       LEFT JOIN users holder ON holder.id=b.user_id
       LEFT JOIN statuses st ON st.id=i.status_id
       WHERE (w.pinned=1 OR w.completed=1 OR (b.user_id IS NOT NULL AND COALESCE(st.is_closed,0)=0))
         AND ${visible.sql} ${project ? 'AND p.project_key=?' : ''}
       ORDER BY has_ball DESC, CASE WHEN w.pinned=1 OR w.completed=1 THEN w.updated_at END DESC,
                NULLIF(i.due_date,'') IS NULL, i.due_date, i.id DESC`
  )
    .bind(user.id, ...visible.params, ...(project ? [project] : []))
    .all();
  return json({ issues: results });
});

export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (user.link || user.connector) return apiNotFound(c);
  const body = await parseBody(c.req.raw);
  const change = workChange(body);
  const restore = body.restore_to_todo ?? false;
  if (!change || !versionNumber(body.issue_id) || !body.issue_id || typeof restore !== 'boolean' || (restore && change.completed))
    return error('課題と自分の仕事の状態を確認してください', 400, 'INVALID_WORK');
  const visible = visibleProjects(user, 'i.project_id');
  const saved = await saveWork(
    c.env.DB,
    change,
    `SELECT ? AS owner_id,i.id AS issue_id FROM issues i
    LEFT JOIN personal_work w ON w.issue_id=i.id AND w.user_id=?
    WHERE i.id=? AND ${visible.sql} AND COALESCE(w.version,0)=? ${restore ? 'AND w.completed=1' : ''}`,
    [user.id, user.id, body.issue_id, ...visible.params, change.version],
    restore
  ).run();
  if (!saved.meta.changes) return error('仕事の状態が変更されたか、課題を表示できません。再読み込みしてください。', 409, 'CONFLICT');
  return json({ ok: true, work_version: change.version + 1 });
});
