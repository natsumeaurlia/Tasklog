import { defineHandler } from 'void';
import { assignments, checklistsFromResult, checklistsStatement, parseChecklistPatch, readChecklists } from '#server/checklists.ts';
import type { Checklist } from '#server/checklists.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';

// Checklists: rename or move one
export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { request, env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const patch = parseChecklistPatch(await parseBody(request));
  if (patch.error !== null) return error(patch.error, 400);
  const { sql, values } = assignments(patch.value);
  let checklists: Checklist[];
  if (sql) {
    const [res, listRes] = await env.DB.batch([
      env.DB.prepare(`UPDATE issue_checklists SET ${sql} WHERE id = ? AND issue_id = ?`).bind(...values, Number(id), issue.id),
      checklistsStatement(env.DB, issue.id),
    ]);
    if (res.meta.changes === 0) return apiNotFound(c);
    checklists = checklistsFromResult(listRes);
  } else {
    checklists = await readChecklists(env.DB, issue.id);
  }
  const checklist = checklists.find((list) => list.id === Number(id));
  if (!checklist) return apiNotFound(c);
  return json({ checklist, checklists });
});

// Checklists: delete one with its items
export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const [res, listRes] = await env.DB.batch([
    env.DB.prepare('DELETE FROM issue_checklists WHERE id = ? AND issue_id = ?').bind(Number(id), issue.id),
    checklistsStatement(env.DB, issue.id),
  ]);
  if (res.meta.changes === 0) return apiNotFound(c);
  return json({ ok: true, checklists: checklistsFromResult(listRes) });
});
