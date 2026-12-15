import { and, eq, notExists, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { featureDisabled, requireProject, requireProjectAdmin } from '#server/projects.ts';
import { githubRepos, projects } from '#server/schema.ts';

const repoColumns = {
  id: githubRepos.id,
  project_id: githubRepos.project_id,
  owner: githubRepos.owner,
  repo: githubRepos.repo,
  display_name: githubRepos.display_name,
  default_branch: githubRepos.default_branch,
  auto_close_issues: githubRepos.auto_close_issues,
};

export const GET = defineHandler(async (c) => {
  const { denied, project } = await requireProject(c);
  if (denied) return denied;
  const off = featureDisabled(project, 'git');
  if (off) return off;

  const repos = await orm(c.env.DB)
    .select({
      ...repoColumns,
      has_token: sql<number>`CASE WHEN ${githubRepos.access_token} != '' THEN 1 ELSE 0 END`,
      has_webhook_secret: sql<number>`CASE WHEN ${githubRepos.webhook_secret} != '' THEN 1 ELSE 0 END`,
      created_at: githubRepos.created_at,
    })
    .from(githubRepos)
    .where(eq(githubRepos.project_id, project.id))
    .orderBy(githubRepos.id);
  return json({ repos });
});

export const POST = defineHandler(async (c) => {
  const { denied, user, project } = await requireProjectAdmin(c);
  if (denied) return denied;
  const off = featureDisabled(project, 'git');
  if (off) return off;

  const body = await parseBody(c.req.raw);
  let owner = String(body.owner || '').trim();
  let repo = String(body.repo || '').trim();
  if (!owner && body.full_name && body.full_name.includes('/')) {
    [owner, repo] = body.full_name
      .replace(/^https?:\/\/github\.com\//, '')
      .replace(/\.git$/, '')
      .split('/');
  }
  if (!owner || !repo) return error('GitHubの owner と repo（例: your-org/your-repo）を入力してください', 400);
  // GitHub names hold only these characters. A name of dots alone is a path segment that would move the request to another address.
  const githubName = (name: string) => /^[A-Za-z0-9._-]+$/.test(name) && !/^\.+$/.test(name);
  if (!githubName(owner) || !githubName(repo)) {
    return error('owner と repo には、英数字と「.」「_」「-」だけを使えます', 400);
  }

  const webhookSecret = String(body.webhook_secret || '').trim();
  // A link with no secret of its own receives whatever the deployment-wide secret signs for the repository it names,
  // and a project admin can name a repository that belongs to another project.
  if (!webhookSecret && !(user.role === 'admin' && c.env.GITHUB_WEBHOOK_SECRET)) {
    return error('Webhook Secret を入力してください（省略できるのは、GITHUB_WEBHOOK_SECRET を設定した環境のスペース管理者だけです）', 400);
  }

  const db = orm(c.env.DB);
  const duplicate = db
    .select({ id: githubRepos.id })
    .from(githubRepos)
    .where(
      and(
        eq(githubRepos.project_id, project.id),
        sql`${githubRepos.owner} = ${owner} COLLATE NOCASE`,
        sql`${githubRepos.repo} = ${repo} COLLATE NOCASE`
      )
    );
  // Check in the INSERT so concurrent requests cannot both link the same repository.
  const created = await db
    .insert(githubRepos)
    .select((qb) =>
      qb
        .select({
          id: sql`NULL`.as('id'),
          project_id: projects.id,
          owner: sql`${owner}`.as('owner'),
          repo: sql`${repo}`.as('repo'),
          display_name: sql`${String(body.display_name || `${owner}/${repo}`)}`.as('display_name'),
          access_token: sql`${String(body.access_token || '').trim()}`.as('access_token'),
          webhook_secret: sql`${webhookSecret}`.as('webhook_secret'),
          default_branch: sql`${String(body.default_branch || 'main').trim()}`.as('default_branch'),
          auto_close_issues: sql`${body.auto_close_issues === false ? 0 : 1}`.as('auto_close_issues'),
          created_at: sql`${githubRepos.created_at.default}`.as('created_at'),
          space_credentials: sql`${user.role === 'admin' ? 1 : 0}`.as('space_credentials'),
        })
        .from(projects)
        .where(and(eq(projects.id, project.id), notExists(duplicate)))
    )
    .returning({ ...repoColumns, created_at: githubRepos.created_at });
  if (!created.length) {
    const present = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, project.id)).get();
    if (!present) return error('プロジェクトが見つかりません', 404);
    return error('このリポジトリは既にプロジェクトに連携されています', 409, 'CONFLICT');
  }
  return json({ repo: created[0] }, 201);
});
