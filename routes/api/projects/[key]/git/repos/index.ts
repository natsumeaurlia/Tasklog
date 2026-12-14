import { eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { featureDisabled, requireProject, requireProjectAdmin } from '#server/projects.ts';
import { githubRepos } from '#server/schema.ts';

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

  const [created] = await orm(c.env.DB)
    .insert(githubRepos)
    .values({
      project_id: project.id,
      owner,
      repo,
      display_name: String(body.display_name || `${owner}/${repo}`),
      access_token: String(body.access_token || '').trim(),
      webhook_secret: webhookSecret,
      default_branch: String(body.default_branch || 'main').trim(),
      auto_close_issues: body.auto_close_issues === false ? 0 : 1,
      space_credentials: user.role === 'admin' ? 1 : 0,
    })
    .returning({ ...repoColumns, created_at: githubRepos.created_at });
  return json({ repo: created }, 201);
});
