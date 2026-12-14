import { defineHandler } from 'void';
import { batchWithChecklists, parseChecklistTitle } from '#server/checklists.ts';
import { apiContext } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const title = parseChecklistTitle(await parseBody(request));
  if (title.error !== null) return error(title.error, 400);
  const { lastRowId, checklists } = await batchWithChecklists(
    env.DB,
    issue.id,
    env.DB.prepare(
      `INSERT INTO issue_checklists (issue_id, title, position)
       VALUES (?1, ?2, (SELECT COALESCE(MAX(position) + 1, 0) FROM issue_checklists WHERE issue_id = ?1))`
    ).bind(issue.id, title.value)
  );
  return json({ checklist: checklists.find((list) => list.id === lastRowId) ?? null, checklists }, 201);
});
