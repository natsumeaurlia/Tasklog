import { defineHandler } from 'void';
import {
  ASSIGNABLE_USER_SQL,
  assignments,
  batchWithChecklists,
  findChecklistItem,
  isAssignableUserStatement,
  parseChecklistItemFields,
  settleItemTimes,
} from '#server/checklists.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { conflict, error, json, nowSql, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import type { IssueChecklistItemRow } from '#server/types.ts';

/** `requireIssue` checked the issue in the path only: an item id of another issue must read as missing. */
const OF_ISSUE = 'id = ? AND checklist_id IN (SELECT id FROM issue_checklists WHERE issue_id = ?)';
type StoredItem = Pick<IssueChecklistItemRow, 'assignee_id' | 'start_date' | 'due_date' | 'start_time' | 'due_time'>;

// The issue itself is left as it is: no change log, no notification, same updated_at.
export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { request, env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const fields = parseChecklistItemFields(await parseBody(request), false);
  if (fields.error !== null) return error(fields.error, 400, fields.code);
  const set = fields.value;
  const schedule = ['start_date', 'due_date', 'start_time', 'due_time'] as const;
  const touchesDates = schedule.some((k) => set[k] !== undefined);
  const checked: [(typeof schedule)[number], string][] = [];
  if (touchesDates || set.assignee_id) {
    const [currentRes, assigneeRes] = await env.DB.batch([
      env.DB.prepare(`SELECT assignee_id, start_date, due_date, start_time, due_time FROM issue_checklist_items WHERE ${OF_ISSUE}`).bind(
        Number(id),
        issue.id
      ),
      ...(set.assignee_id ? [isAssignableUserStatement(env.DB, issue.project_id, set.assignee_id)] : []),
    ]);
    const current = currentRes.results[0] as StoredItem | undefined;
    if (!current) return apiNotFound(c);
    const times = settleItemTimes(set, current);
    if (times.error !== null) return error(times.error, 400, times.code);
    // Keep each part of the interval used for validation but left out of this write.
    if (touchesDates) {
      for (const key of schedule) if (set[key] === undefined) checked.push([key, current[key]]);
    }
    if (set.assignee_id && set.assignee_id !== current.assignee_id && assigneeRes.results.length === 0) {
      return error('担当者にはこのプロジェクトのメンバーを指定してください', 400);
    }
  }
  const { sql, values } = assignments({ ...set, updated_at: nowSql() });
  const dateGuard = checked.map(([key]) => ` AND ${key} = ?`).join('');
  // Re-check at write time so a member removed or unassigned after the pre-read cannot be written back.
  const assigneeGuard = set.assignee_id ? ` AND (assignee_id = ? OR ${ASSIGNABLE_USER_SQL})` : '';
  const { changes, checklists } = await batchWithChecklists(
    env.DB,
    issue.id,
    env.DB.prepare(`UPDATE issue_checklist_items SET ${sql} WHERE ${OF_ISSUE}${dateGuard}${assigneeGuard}`).bind(
      ...values,
      Number(id),
      issue.id,
      ...checked.map(([, value]) => value),
      ...(set.assignee_id ? [set.assignee_id, set.assignee_id, issue.project_id] : [])
    )
  );
  const item = findChecklistItem(checklists, Number(id));
  if (changes === 0) {
    if (!item) return apiNotFound(c);
    if (checked.some(([key, value]) => item[key] !== value)) return conflict(item);
    return error('担当者にはこのプロジェクトのメンバーを指定してください', 400);
  }
  return json({ item, checklists });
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
    env.DB.prepare(`DELETE FROM issue_checklist_items WHERE ${OF_ISSUE}`).bind(Number(id), issue.id)
  );
  return changes === 0 ? apiNotFound(c) : json({ ok: true, checklists });
});
