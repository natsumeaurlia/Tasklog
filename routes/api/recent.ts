import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { json } from '#server/http.ts';
import { visibleInternalSql, visibleProjects } from '#server/projects.ts';

interface RecentIssue {
  viewed_at: string;
  id: number;
  issue_key: string;
  summary: string;
  project_key: string;
  project_icon_color: string;
}

interface RecentWiki {
  viewed_at: string;
  id: number;
  name: string;
  project_key: string;
  project_name: string;
  project_icon_color: string;
}

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const visible = visibleProjects(user, 'p.id');
  const visibleWikiInternal = visibleInternalSql(user, 'w.project_id', 'w.is_internal');
  const [issuesRes, wikisRes] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT r.viewed_at, i.id, i.issue_key, i.summary, p.project_key, p.icon_color as project_icon_color
         FROM recently_viewed r
         JOIN issues i ON i.id = r.target_id
         JOIN projects p ON p.id = i.project_id
         WHERE r.user_id = ? AND r.target_type = 'issue' AND ${visible.sql}
         ORDER BY r.viewed_at DESC LIMIT 100`
    ).bind(user.id, ...visible.params),
    c.env.DB.prepare(
      `SELECT r.viewed_at, w.id, w.name, p.project_key, p.name as project_name, p.icon_color as project_icon_color
         FROM recently_viewed r
         JOIN wikis w ON w.id = r.target_id
         JOIN projects p ON p.id = w.project_id
         WHERE r.user_id = ? AND r.target_type = 'wiki' AND ${visible.sql} AND ${visibleWikiInternal.sql}
         ORDER BY r.viewed_at DESC LIMIT 100`
    ).bind(user.id, ...visible.params, ...visibleWikiInternal.params),
  ]);
  return json({ issues: issuesRes.results as RecentIssue[], wikis: wikisRes.results as RecentWiki[] });
});
