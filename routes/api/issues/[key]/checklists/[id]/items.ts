import { defineHandler } from 'void';
import {
  ASSIGNABLE_USER_SQL,
  batchWithChecklists,
  findChecklistItem,
  parseChecklistItemFields,
  settleItemTimes,
} from '#server/checklists.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';

export const POST = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { request, env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const fields = parseChecklistItemFields(await parseBody(request), true);
  if (fields.error !== null) return error(fields.error, 400, fields.code);
  const set = fields.value;
  const times = settleItemTimes(set);
  if (times.error !== null) return error(times.error, 400, times.code);

  const assigneeGuard = set.assignee_id ? ` AND ${ASSIGNABLE_USER_SQL}` : '';
  const { changes, lastRowId, checklists } = await batchWithChecklists(
    env.DB,
    issue.id,
    env.DB.prepare(
      `INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, start_date, due_date, start_time, due_time, position)
       SELECT cl.id, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT MAX(position) + 1 FROM issue_checklist_items WHERE checklist_id = cl.id), 0)
       FROM issue_checklists cl WHERE cl.id = ? AND cl.issue_id = ?${assigneeGuard}`
    ).bind(
      set.content,
      set.checked ?? 0,
      set.assignee_id ?? null,
      set.start_date ?? '',
      set.due_date ?? '',
      set.start_time ?? '',
      set.due_time ?? '',
      Number(id),
      issue.id,
      ...(set.assignee_id ? [set.assignee_id, issue.project_id] : [])
    )
  );
  if (changes === 0) {
    if (set.assignee_id) {
      const exists = await env.DB.prepare('SELECT 1 FROM issue_checklists WHERE id = ? AND issue_id = ?')
        .bind(Number(id), issue.id)
        .first();
      if (exists) return error('担当者にはこのプロジェクトのメンバーを指定してください', 400);
    }
    return apiNotFound(c);
  }
  return json({ item: findChecklistItem(checklists, lastRowId), checklists }, 201);
});
