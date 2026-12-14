import { and, asc, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { callCloudflareOrExternalLLM, handleLlmFailure, spendAiRequest } from '#server/ai.ts';
import { recordAuditLog } from '#server/audit.ts';
import { requireAuth } from '#server/auth.ts';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { isGuestRole, projectRole } from '#server/projects.ts';
import { issueComments, orgSettings, users } from '#server/schema.ts';
import type { IssueRow } from '#server/types.ts';

type SummarizedIssue = IssueRow & {
  status_name: string | null;
  type_name: string | null;
  assignee_name: string | null;
  milestone_name: string | null;
};

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(c.req.raw);
  const issueKey = String(body.issueKey || '').trim();
  if (!issueKey) return error('課題キーを指定してください', 400);

  const issue = await c.env.DB.prepare(
    `SELECT i.*, st.name as status_name, it.name as type_name, u.name as assignee_name, m.name as milestone_name
       FROM issues i
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       LEFT JOIN users u ON u.id = i.assignee_id
       LEFT JOIN milestones m ON m.id = i.milestone_id
       WHERE i.issue_key = UPPER(?)`
  )
    .bind(issueKey)
    .first<SummarizedIssue>();
  const role = issue ? await projectRole(c.env.DB, user, issue.project_id) : null;
  if (!issue || !role) return error('課題が見つかりません', 404);
  const spent = await spendAiRequest(c.env.DB, user.id);
  if (spent) return spent;
  const db = orm(c.env.DB);
  const { content, created_at, guest_author_name } = issueComments;
  const user_name = sql<string | null>`COALESCE(NULLIF(${guest_author_name}, ''), ${users.name})`.as('user_name');
  const [comments, [org = null]] = await db.batch([
    db
      .select({ content, created_at, user_name })
      .from(issueComments)
      .leftJoin(users, eq(users.id, issueComments.created_by))
      .where(and(eq(issueComments.issue_id, issue.id), isGuestRole(user, role) ? eq(issueComments.is_internal, 0) : undefined))
      .orderBy(asc(created_at)),
    db.select().from(orgSettings).where(eq(orgSettings.id, 1)),
  ]);
  const dueText = issue.due_date ? `${issue.due_date}${issue.due_time ? ` ${issue.due_time}` : ''}` : '未設定';
  const contextText = `課題: ${issue.issue_key} ${issue.summary}\n状態: ${issue.status_name}\n担当: ${issue.assignee_name || '未設定'}\n期限: ${dueText}\n詳細:\n${issue.description || '(なし)'}\n\nコメント(${comments.length}件):\n${comments.map((c) => `- ${c.user_name}: ${c.content}`).join('\n')}`;

  const llm = await callCloudflareOrExternalLLM(
    c.env,
    org,
    'あなたはプロジェクト管理AIアシスタントです。課題とコメント履歴を日本語で簡潔に「概要」「現在の進捗・経緯」「次のアクション」の3点で要約してください。',
    contextText
  );
  const failed = handleLlmFailure(llm);
  if (failed) return failed;

  await recordAuditLog(c.env.DB, { user, action: 'AI要約を実行', category: 'ai', target: issue.issue_key, request: c.req.raw });
  return json({ summary: llm!.text, provider: llm!.provider });
});
