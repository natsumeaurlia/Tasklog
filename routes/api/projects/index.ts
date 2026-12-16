import { eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth, requireNonGuest } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { initProjectDefaults } from '#server/db.ts';
import { json, error, isValidHexColor, parseBody, sanitizeProjectKey } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { projects } from '#server/schema.ts';
import { DEFAULT_THEME, isThemeId } from '#server/themes.ts';
import type { ProjectRow, UserRole } from '#server/types.ts';

type ProjectListItem = ProjectRow & { pinned: number | null; my_role: UserRole; open_issues: number; total_issues: number };

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;

  const admin = user.role === 'admin';
  const role = admin ? "'admin'" : user.role === 'guest' ? "'member'" : 'pm.role';
  // Group on the leading table's project key so the membership or rowid
  // index delivers contiguous groups. COUNT(i.id) excludes the empty LEFT JOIN.
  const stmt = env.DB.prepare(
    `SELECT p.*, COALESCE(pm.pinned, 0) AS pinned, ${role} AS my_role,
            COUNT(i.id) FILTER (WHERE COALESCE(s.is_closed,0)=0) AS open_issues,
            COUNT(i.id) AS total_issues
       FROM projects p
       ${admin ? 'LEFT JOIN' : 'JOIN'} project_members pm ON pm.project_id=p.id AND pm.user_id=?
       LEFT JOIN issues i ON i.project_id=p.id
       LEFT JOIN statuses s ON s.id=i.status_id
       WHERE p.archived=0 AND p.importing=0
       GROUP BY ${admin ? 'p.id' : 'pm.project_id'}
       ORDER BY pinned DESC, p.created_at ASC`
  ).bind(user.id);
  const { results } = await stmt.all<ProjectListItem>();
  return json({ projects: results });
});

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const name = String(body.name || '').trim();
  const projectKey = sanitizeProjectKey(body.project_key || body.projectKey);
  if (!name || !projectKey || projectKey.length < 2) {
    return error('プロジェクト名と2文字以上の英大文字プロジェクトキーを入力してください', 400);
  }

  const db = orm(env.DB);
  const exists = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.project_key, sql`UPPER(${projectKey})`))
    .get();
  if (exists) return error(`プロジェクトキー ${projectKey} は既に使用されています`, 409);

  const colors = ['#4263EB', '#1C7ED6', '#7048E8', '#AE3EC9', '#D6336C', '#E03131', '#E8590C', '#495057'];
  const iconColor =
    body.icon_color === undefined || body.icon_color === ''
      ? colors[Math.floor(Math.random() * colors.length)]
      : String(body.icon_color).trim();
  if (!isValidHexColor(iconColor)) return error('アイコン色は #RRGGBB 形式で指定してください', 400);

  const theme = isThemeId(body.theme) ? body.theme : DEFAULT_THEME;

  const res = await db
    .insert(projects)
    .values({
      project_key: projectKey,
      name,
      description: String(body.description || ''),
      icon_color: iconColor,
      theme,
      chart_enabled: body.chart_enabled === false ? 0 : 1,
      subtasking_enabled: body.subtasking_enabled === false ? 0 : 1,
      wiki_enabled: body.wiki_enabled === false ? 0 : 1,
      files_enabled: body.files_enabled === false ? 0 : 1,
      git_enabled: body.git_enabled === false ? 0 : 1,
      created_by: user.id,
    })
    .run();

  const projectId = res.meta.last_row_id;
  await initProjectDefaults(env.DB, projectId, user.id, name);

  const project = (await db.select().from(projects).where(eq(projects.id, projectId)).get()) ?? null;
  return json({ project }, 201);
});
