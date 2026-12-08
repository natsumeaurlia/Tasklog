import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json } from '#server/http.ts';
import { visibleProjects } from '#server/projects.ts';
import type { IssueRow } from '#server/types.ts';

type WatchlistItem = Pick<
  IssueRow,
  'id' | 'issue_key' | 'summary' | 'due_date' | 'start_time' | 'due_time' | 'priority_id' | 'updated_at'
> & {
  project_key: string;
  project_name: string;
  status_name: string | null;
  status_color: string | null;
  is_closed: number | null;
  issue_type_name: string | null;
  issue_type_color: string | null;
};

// Watchlist dropdown endpoint (top bar Eye icon)
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const visible = visibleProjects(user, 'p.id');
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.issue_key, i.summary, i.due_date, i.start_time, i.due_time, i.priority_id, i.updated_at,
              p.project_key, p.name as project_name,
              st.name as status_name, st.color as status_color, st.is_closed,
              it.name as issue_type_name, it.color as issue_type_color
       FROM issue_watchers w
       JOIN issues i ON i.id = w.issue_id
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       WHERE w.user_id = ? AND ${visible.sql}
       ORDER BY i.updated_at DESC
       LIMIT 30`
  )
    .bind(user.id, ...visible.params)
    .all<WatchlistItem>();
  return json({ items: results });
});
