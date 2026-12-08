import { defineHandler } from 'void';
import { callCloudflareOrExternalLLM, handleLlmFailure } from '#server/ai.ts';
import { recordAuditLog } from '#server/audit.ts';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { getProjectByKeyOrId } from '#server/db.ts';
import { json, error, parseBody } from '#server/http.ts';
import { projectRole, visibleInternalSql, visibleProjects } from '#server/projects.ts';
import type { IssueRow, OrgSettingsRow, ProjectRow, WikiRow } from '#server/types.ts';

type ChatContextIssue = Pick<IssueRow, 'issue_key' | 'summary' | 'due_date' | 'start_date' | 'start_time' | 'due_time' | 'priority_id'> & {
  project_key: string;
  project_name: string;
  status_name: string | null;
  is_closed: number | null;
  assignee_name: string | null;
};

const MAX_ISSUES = 60;
const MAX_WIKIS = 10;
/** Earlier turns of the conversation sent back to the model, newest last. */
const MAX_HISTORY = 6;

/** `2026-12-12`, `2026-12-12 18:00` when the date has a time, or `-`. */
const withTime = (date: string | null, time: string) => (date ? `${date}${time ? ` ${time}` : ''}` : '-');

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const message = String(body.message || '').trim();
  const projectKey = body.projectKey || '';
  if (!message) return error('質問内容を入力してください', 400);
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter((m: { role?: unknown; content?: unknown }) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-MAX_HISTORY)
    .map((m: { role: string; content: string }) => `${m.role === 'user' ? 'ユーザー' : 'AI'}: ${m.content.slice(0, 1000)}`);

  let project: ProjectRow | null = null;
  if (projectKey) {
    project = await getProjectByKeyOrId(env.DB, projectKey);
    if (!project || !(await projectRole(env.DB, user, project.id))) return error('プロジェクトが見つかりません', 404);
  }

  const visible = visibleProjects(user, 'i.project_id');
  const whereProj = project ? 'WHERE i.project_id = ?' : `WHERE ${visible.sql}`;
  const bindParams: number[] = project ? [project.id] : visible.params;
  const visibleWikis = visibleProjects(user, 'w.project_id');
  const visibleWikiInternal = visibleInternalSql(user, 'w.project_id', 'w.is_internal');
  const visibleProjectsQuery = visibleProjects(user, 'p.id');

  // Open issues first via indexed `i.updated_at DESC` scan, then closed only if fewer than MAX_ISSUES open exist.
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare('SELECT * FROM org_settings WHERE id = 1'),
    env.DB.prepare(
      `SELECT i.issue_key, i.summary, i.due_date, i.start_date, i.start_time, i.due_time, i.priority_id,
                p.project_key, p.name as project_name,
                st.name as status_name, st.is_closed,
                u.name as assignee_name
         FROM issues i
         JOIN projects p ON p.id = i.project_id
         LEFT JOIN statuses st ON st.id = i.status_id
         LEFT JOIN users u ON u.id = i.assignee_id
         ${whereProj} AND COALESCE(st.is_closed, 0) = 0
         ORDER BY i.updated_at DESC LIMIT ${MAX_ISSUES}`
    ).bind(...bindParams),
    env.DB.prepare(
      `SELECT w.name, substr(w.content, 1, 400) AS content, p.project_key FROM wikis w JOIN projects p ON p.id = w.project_id
         WHERE ${project ? 'w.project_id = ?' : visibleWikis.sql} AND ${visibleWikiInternal.sql} AND p.wiki_enabled = 1
         ORDER BY w.updated_at DESC LIMIT ${MAX_WIKIS}`
    ).bind(...(project ? [project.id] : visibleWikis.params), ...visibleWikiInternal.params),
  ];
  if (!project) {
    stmts.push(
      env.DB.prepare(`SELECT p.project_key FROM projects p WHERE ${visibleProjectsQuery.sql}`).bind(...visibleProjectsQuery.params)
    );
  }
  const batchRes = await env.DB.batch(stmts);
  const org = (batchRes[0].results[0] as OrgSettingsRow | undefined) ?? null;
  const issues = [...(batchRes[1].results as ChatContextIssue[])];
  const wikis = batchRes[2].results as (Pick<WikiRow, 'name' | 'content'> & { project_key: string })[];
  const allowedProjectKeys = project ? [project.project_key] : (batchRes[3].results as { project_key: string }[]).map((r) => r.project_key);

  if (issues.length < MAX_ISSUES) {
    const rem = MAX_ISSUES - issues.length;
    const closedRes = await env.DB.prepare(
      `SELECT i.issue_key, i.summary, i.due_date, i.start_date, i.start_time, i.due_time, i.priority_id,
                p.project_key, p.name as project_name,
                st.name as status_name, st.is_closed,
                u.name as assignee_name
         FROM issues i
         JOIN projects p ON p.id = i.project_id
         JOIN statuses st ON st.id = i.status_id
         LEFT JOIN users u ON u.id = i.assignee_id
         ${whereProj} AND st.is_closed = 1
         ORDER BY i.updated_at DESC LIMIT ?`
    )
      .bind(...bindParams, rem)
      .all<ChatContextIssue>();
    issues.push(...closedRes.results);
  }

  const issueLines = issues
    .map(
      (i) =>
        `${i.issue_key} [${i.status_name}${i.is_closed ? '・完了' : ''}] ${i.summary} (担当:${i.assignee_name || '未設定'}, 開始:${withTime(i.start_date, i.start_time)}, 期限:${withTime(i.due_date, i.due_time)})`
    )
    .join('\n');
  const wikiLines = wikis.map((w) => `## ${w.project_key} / ${w.name}\n${w.content}`).join('\n\n');
  const today = new Date().toISOString().slice(0, 10);

  const llm = await callCloudflareOrExternalLLM(
    env,
    org,
    'あなたはプロジェクト管理AIアシスタントです。提供されたプロジェクト課題データに基づき、簡潔かつ実践的な日本語で回答してください。',
    [
      `今日の日付: ${today}`,
      `対象: ${project ? project.name : '全プロジェクト'}`,
      `課題データ（未完了を優先して最大${MAX_ISSUES}件）:\n${issueLines || '（なし）'}`,
      `Wiki（更新の新しい順に最大${MAX_WIKIS}ページ、各ページの冒頭のみ）:\n${wikiLines || '（なし）'}`,
      history.length > 0 ? `これまでの会話:\n${history.join('\n')}` : '',
      `ユーザーからの質問:\n${message}`,
    ]
      .filter(Boolean)
      .join('\n\n'),
    { query: message, allowedProjectKeys }
  );
  const failed = handleLlmFailure(llm);
  if (failed) return failed;

  await recordAuditLog(env.DB, { user, action: 'AIアシスタントに質問', category: 'ai', target: projectKey || 'space', request });
  return json({ reply: llm!.text, provider: llm!.provider, context: { issues: issues.length, wikis: wikis.length } });
});
