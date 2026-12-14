import { and, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { featureDisabled, requireProjectAdmin } from '#server/projects.ts';
import { githubRepos } from '#server/schema.ts';
import type { AuthUser, Env, ProjectRow } from '#server/types.ts';

type GitRepoGuard =
  { denied: Response; user: null; project: null; id: null } | { denied: null; user: AuthUser; project: ProjectRow; id: number; env: Env };

async function requireGitRepoTarget(c: CloudContext): Promise<GitRepoGuard> {
  const { env } = apiContext(c);
  const { denied, user, project } = await requireProjectAdmin(c);
  if (denied) return { denied, user: null, project: null, id: null };
  const off = featureDisabled(project, 'git');
  if (off) return { denied: off, user: null, project: null, id: null };
  const id = digitsParam(c, 'id');
  if (id === null) return { denied: apiNotFound(c), user: null, project: null, id: null };
  return { denied: null, user, project, id: Number(id), env };
}

// Change the settings of a linked repo. A field that is not sent keeps its value, and an empty
// token or secret clears it. Neither is ever sent back.
export const PATCH = defineHandler(async (c) => {
  const guard = await requireGitRepoTarget(c);
  if (guard.denied) return guard.denied;
  const { env, user, project, id } = guard;

  const db = orm(env.DB);
  const existing = await db
    .select()
    .from(githubRepos)
    .where(and(eq(githubRepos.id, id), eq(githubRepos.project_id, project.id)))
    .get();
  if (!existing) return error('リポジトリが見つかりません', 404, 'NOT_FOUND');

  const body = await parseBody(apiContext(c).request);
  const textFields = ['display_name', 'default_branch', 'access_token', 'webhook_secret'] as const;
  for (const field of textFields) {
    const value = body[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return error(`${field} は文字列で指定してください`, 400);
    }
  }
  const text = (value: unknown, current: string | null): string =>
    value === undefined ? (current ?? '') : typeof value === 'string' ? value.trim() : '';
  const nextWebhookSecret = text(body.webhook_secret, existing.webhook_secret);
  if (!nextWebhookSecret && !(user.role === 'admin' && env.GITHUB_WEBHOOK_SECRET && existing.space_credentials)) {
    return error('Webhook Secret を空にすることはできません（省略できるのはスペース管理者のスペース共通設定リンクだけです）', 400);
  }
  const [, [repo]] = await db.batch([
    db
      .update(githubRepos)
      .set({
        display_name: text(body.display_name, existing.display_name) || `${existing.owner}/${existing.repo}`,
        default_branch: text(body.default_branch, existing.default_branch) || existing.default_branch,
        access_token: text(body.access_token, existing.access_token),
        webhook_secret: nextWebhookSecret,
        auto_close_issues: body.auto_close_issues === undefined ? existing.auto_close_issues : body.auto_close_issues ? 1 : 0,
      })
      .where(eq(githubRepos.id, existing.id)),
    db
      .select({
        id: githubRepos.id,
        project_id: githubRepos.project_id,
        owner: githubRepos.owner,
        repo: githubRepos.repo,
        display_name: githubRepos.display_name,
        default_branch: githubRepos.default_branch,
        auto_close_issues: githubRepos.auto_close_issues,
        has_token: sql<number>`CASE WHEN ${githubRepos.access_token} != '' THEN 1 ELSE 0 END`,
        has_webhook_secret: sql<number>`CASE WHEN ${githubRepos.webhook_secret} != '' THEN 1 ELSE 0 END`,
        created_at: githubRepos.created_at,
      })
      .from(githubRepos)
      .where(eq(githubRepos.id, existing.id)),
  ]);
  return json({ repo });
});

// Delete repo. Sign-in and the project are checked before the repo id.
export const DELETE = defineHandler(async (c) => {
  const guard = await requireGitRepoTarget(c);
  if (guard.denied) return guard.denied;

  await orm(guard.env.DB)
    .delete(githubRepos)
    .where(and(eq(githubRepos.id, guard.id), eq(githubRepos.project_id, guard.project.id)));
  return json({ ok: true });
});
