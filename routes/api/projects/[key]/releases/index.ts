import * as v from 'valibot';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import { featureDisabled, hidesInternal, requireProject, requireProjectAdmin } from '#server/projects.ts';
import { githubReleaseByTag, releaseTime, validTag } from '#server/release-github.ts';
import { releaseSummaries, storeRelease } from '#server/releases.ts';
import type { GithubRepoRow } from '#server/types.ts';

const pageSize = 50;
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, project, role, user } = await requireProject(c);
  if (denied) return denied;
  if (user.link || hidesInternal(user, role)) return error('リリースを閲覧する権限がありません', 403, 'FORBIDDEN');
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return error('開始位置が正しくありません');
  const { results } = await releaseSummaries(env.DB, project.id, Boolean(project.git_enabled), offset, pageSize + 1).all();
  return json({ releases: results.slice(0, pageSize), has_more: results.length > pageSize, can_manage: role === 'admin' });
});

const inputSchema = v.strictObject({
  tag: v.pipe(v.string(), v.trim(), v.check(validTag)),
  milestone_id: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  repo_id: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  published_at: v.optional(v.string()),
  issue_keys: v.optional(v.pipe(v.string(), v.maxLength(8000))),
  notes: v.optional(v.pipe(v.string(), v.maxLength(8000))),
});

export const POST = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, project, user } = await requireProjectAdmin(c);
  if (denied) return denied;
  if (user.link || user.connector) return error('リリースを登録する権限がありません', 403, 'FORBIDDEN');
  const parsed = v.safeParse(inputSchema, await parseBody(c.req.raw));
  if (!parsed.success) return error('タグ名と登録内容を確認してください');
  const { tag, repo_id, milestone_id, published_at, issue_keys, notes } = parsed.output;
  const selected = milestone_id === 0 ? null : milestone_id;
  if (repo_id) {
    const off = featureDisabled(project, 'git');
    if (off) return off;
    if (published_at !== undefined || issue_keys !== undefined || notes !== undefined)
      return error('GitHub から取り込む場合、公開日時・課題・リリースノートは指定できません');
    const repo = await env.DB.prepare('SELECT * FROM github_repos WHERE project_id=? AND id=?')
      .bind(project.id, repo_id)
      .first<GithubRepoRow>();
    if (!repo) return error('連携リポジトリが見つかりません', 404, 'NOT_FOUND');
    let release;
    try {
      release = await githubReleaseByTag(env, repo, tag);
    } catch (cause) {
      console.warn('Release import failed', repo.id, cause instanceof Error ? cause.name : 'unknown');
      return error('GitHub からリリースを取得できませんでした。接続設定と権限を確認してください', 502);
    }
    if (!release) return error('このタグの公開済み正式版が見つかりません', 404, 'NOT_FOUND');
    return storeRelease(env.DB, project.id, release, selected);
  }
  const at = published_at === undefined ? nowSql() : releaseTime(published_at);
  if (!at) return error('公開日時は現在以前の日時をタイムゾーン付きで指定してください');
  const keys = [
    ...new Set(
      (issue_keys ?? '')
        .toUpperCase()
        .split(/[\s,、，]+/)
        .filter(Boolean)
    ),
  ];
  return storeRelease(
    env.DB,
    project.id,
    { tag, at, repoId: null, githubId: null, keys, notes: notes ?? '', coverage: 'manual', pulls: [] },
    selected
  );
});
