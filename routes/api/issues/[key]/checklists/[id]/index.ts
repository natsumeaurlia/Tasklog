import { defineHandler } from 'void';
import { assignments, batchWithChecklists, parseChecklistPatch, readChecklists } from '#server/checklists.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';

export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { request, env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const patch = parseChecklistPatch(await parseBody(request));
  if (patch.error !== null) return error(patch.error, 400);
  const { sql, values } = assignments(patch.value);
  let checklists;
  if (sql) {
    const res = await batchWithChecklists(
      env.DB,
      issue.id,
      env.DB.prepare('UPDATE issue_checklists SET ' + sql + ' WHERE id = ? AND issue_id = ?').bind(...values, Number(id), issue.id)
    );
    if (res.changes === 0) return apiNotFound(c);
    checklists = res.checklists;
  } else {
    checklists = await readChecklists(env.DB, issue.id);
  }
  const checklist = checklists.find((list) => list.id === Number(id));
  return checklist ? json({ checklist, checklists }) : apiNotFound(c);
});

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const { changes, checklists } = await batchWithChecklists(
    env.DB,
    issue.id,
    env.DB.prepare('DELETE FROM issue_checklists WHERE id = ? AND issue_id = ?').bind(Number(id), issue.id)
  );
  return changes === 0 ? apiNotFound(c) : json({ ok: true, checklists });
});
