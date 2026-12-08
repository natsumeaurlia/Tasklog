import { defineHandler } from 'void';
import { checklistsFromResult, checklistsStatement, isAssignableUser, parseChecklistItemFields } from '#server/checklists.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { resolveTimes } from '#server/time-of-day.ts';

// Checklist items: add one at the end of a checklist
export const POST = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { request, env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const fields = parseChecklistItemFields(body, true);
  if (fields.error !== null) return error(fields.error, 400);
  const { set, assigneeId } = fields.value;
  // The times are checked against the dates as they are stored, so a blank date is no date.
  const times = resolveTimes({}, { ...body, start_date: set.start_date, due_date: set.due_date });
  if (times.error !== null) return error(times.error.message, 400, times.error.code);
  if (assigneeId && !(await isAssignableUser(env.DB, issue.project_id, assigneeId))) {
    return error('担当者にはこのプロジェクトのメンバーを指定してください', 400);
  }
  const [created, listRes] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, start_date, due_date, start_time, due_time, position)
       SELECT cl.id, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT MAX(position) + 1 FROM issue_checklist_items WHERE checklist_id = cl.id), 0)
       FROM issue_checklists cl WHERE cl.id = ? AND cl.issue_id = ?`
    ).bind(
      set.content,
      set.checked ?? 0,
      assigneeId ?? null,
      set.start_date ?? '',
      set.due_date ?? '',
      times.value.start_time ?? '',
      times.value.due_time ?? '',
      Number(id),
      issue.id
    ),
    checklistsStatement(env.DB, issue.id),
  ]);
  if (created.meta.changes === 0) return apiNotFound(c);
  const checklists = checklistsFromResult(listRes);
  const item = checklists.flatMap((list) => list.items).find((it) => it.id === created.meta.last_row_id) ?? null;
  return json({ item, checklists }, 201);
});
