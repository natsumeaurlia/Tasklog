import { defineHandler } from 'void';
import { callCloudflareOrExternalLLM, handleLlmFailure } from '#server/ai.ts';
import { recordAuditLog } from '#server/audit.ts';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import { isGuestRole, projectRole } from '#server/projects.ts';
import type { IssueCommentRow, IssueRow, OrgSettingsRow } from '#server/types.ts';

type SummarizedIssue = IssueRow & {
  status_name: string | null;
  type_name: string | null;
  assignee_name: string | null;
  milestone_name: string | null;
};
type SummarizedComment = Pick<IssueCommentRow, 'content' | 'created_at'> & { user_name: string | null };

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const issueKey = String(body.issueKey || '').trim();
  if (!issueKey) return error('課題キーを指定してください', 400);

  const issue = await env.DB.prepare(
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
  const role = issue ? await projectRole(env.DB, user, issue.project_id) : null;
  if (!issue || !role) return error('課題が見つかりません', 404);
  const commentFilter = isGuestRole(user, role) ? 'AND cm.is_internal = 0' : '';

  const [commentsRes, orgRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT cm.content, cm.created_at, COALESCE(NULLIF(cm.guest_author_name, ''), u.name) as user_name
         FROM issue_comments cm LEFT JOIN users u ON u.id = cm.created_by
         WHERE cm.issue_id = ? ${commentFilter} ORDER BY cm.created_at ASC`
    ).bind(issue.id),
    env.DB.prepare('SELECT * FROM org_settings WHERE id = 1'),
  ]);
  const comments = commentsRes.results as SummarizedComment[];
  const org = (orgRes.results[0] as OrgSettingsRow | undefined) ?? null;
  const dueText = issue.due_date ? `${issue.due_date}${issue.due_time ? ` ${issue.due_time}` : ''}` : '未設定';
  const contextText = `課題: ${issue.issue_key} ${issue.summary}\n状態: ${issue.status_name}\n担当: ${issue.assignee_name || '未設定'}\n期限: ${dueText}\n詳細:\n${issue.description || '(なし)'}\n\nコメント(${comments.length}件):\n${comments.map((c) => `- ${c.user_name}: ${c.content}`).join('\n')}`;

  const llm = await callCloudflareOrExternalLLM(
    env,
    org,
    'あなたはプロジェクト管理AIアシスタントです。課題とコメント履歴を日本語で簡潔に「概要」「現在の進捗・経緯」「次のアクション」の3点で要約してください。',
    contextText
  );
  const failed = handleLlmFailure(llm);
  if (failed) return failed;

  await recordAuditLog(env.DB, { user, action: 'AI要約を実行', category: 'ai', target: issue.issue_key, request });
  return json({ summary: llm!.text, provider: llm!.provider });
});
