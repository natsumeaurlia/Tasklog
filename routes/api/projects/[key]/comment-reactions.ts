import { defineHandler } from 'void';
import { error, json } from '#server/http.ts';
import { visibleCommentsSql } from '#server/issues.ts';
import { makeSnippetSource } from '#server/jp-search.ts';
import { requireProject } from '#server/projects.ts';
import { REACTIONS, type Reaction } from '../../../../spec/comment-reactions.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  const before = c.req.query('before');
  if (before !== undefined && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)) || Number(before) < 1)) {
    return error('before には応答IDを指定してください', 400, 'INVALID_QUERY');
  }

  // Only the current response per person appears here. It has no unread state in the bell.
  const { results } = await c.env.DB.prepare(
    `SELECT r.rowid AS id, r.emoji, r.responded_at, u.name AS sender_name, u.avatar_color AS sender_color,
            i.issue_key, i.summary AS issue_summary, cm.id AS comment_id, cm.is_internal, substr(cm.content, 1, 160) AS content
     FROM comment_reactions r
     JOIN issue_comments cm ON r.comment_id = cm.id AND cm.created_by = r.recipient_id
     JOIN issues i ON i.id = cm.issue_id
     JOIN users u ON u.id = r.user_id
     WHERE r.recipient_id = ? AND i.project_id = ? AND TRIM(cm.content) != '' ${visibleCommentsSql(user, role)}
       ${before ? 'AND r.rowid < ?' : ''}
     ORDER BY r.rowid DESC LIMIT 21`
  )
    .bind(user.id, project.id, ...(before ? [Number(before)] : []))
    .all<{ id: number; emoji: Reaction; content: string }>();
  const reactions = results.slice(0, 20).map((row) => ({ ...row, content: makeSnippetSource(row.content), label: REACTIONS[row.emoji] }));
  return json({ reactions, nextBefore: results.length > 20 ? reactions[19].id : null });
});
