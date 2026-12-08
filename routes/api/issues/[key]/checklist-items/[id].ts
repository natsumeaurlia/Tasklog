import { defineHandler } from 'void';
import {
  assignments,
  checklistsFromResult,
  checklistsStatement,
  isAssignableUser,
  isAssignableUserStatement,
  parseChecklistItemFields,
} from '#server/checklists.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { DATE_TIME_PAIRS, resolveTimes, timeSetSql } from '#server/time-of-day.ts';
import type { IssueChecklistItemRow } from '#server/types.ts';

/** Limits an item statement to the items of the issue in the path, so an item id of another issue reads as missing. */
const OF_ISSUE = 'id = ? AND checklist_id IN (SELECT id FROM issue_checklists WHERE issue_id = ?)';
type ItemTimes = Pick<IssueChecklistItemRow, 'start_date' | 'due_date' | 'start_time' | 'due_time'>;

// Checklist items: edit, tick, or move one. The issue itself is left as it is: no change log, no notification, same updated_at.
export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { request, env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const fields = parseChecklistItemFields(body, false);
  if (fields.error !== null) return error(fields.error, 400);
  const { set, assigneeId } = fields.value;
  // A time is settled against the item's dates, so they are read only when the body touches a date or a time.
  const touchesDates = DATE_TIME_PAIRS.some((pair) => body[pair.date] !== undefined || body[pair.time] !== undefined);
  let current: ItemTimes | null = null;
  let assignable = true;
  if (touchesDates && assigneeId) {
    const [currentRes, assigneeRes] = await env.DB.batch([
      env.DB.prepare(`SELECT start_date, due_date, start_time, due_time FROM issue_checklist_items WHERE ${OF_ISSUE}`).bind(
        Number(id),
        issue.id
      ),
      isAssignableUserStatement(env.DB, issue.project_id, assigneeId),
    ]);
    current = (currentRes.results[0] as ItemTimes | undefined) ?? null;
    assignable = assigneeRes.results.length > 0;
  } else if (touchesDates) {
    current = await env.DB.prepare(`SELECT start_date, due_date, start_time, due_time FROM issue_checklist_items WHERE ${OF_ISSUE}`)
      .bind(Number(id), issue.id)
      .first<ItemTimes>();
  } else if (assigneeId) {
    assignable = await isAssignableUser(env.DB, issue.project_id, assigneeId);
  }
  if (touchesDates) {
    if (!current) return apiNotFound(c);
    // The times are checked against the dates as they are stored, so a blank date is no date.
    const times = resolveTimes(current, { ...body, start_date: set.start_date, due_date: set.due_date });
    if (times.error !== null) return error(times.error.message, 400, times.error.code);
    Object.assign(set, times.value);
  }
  if (!assignable) {
    return error('担当者にはこのプロジェクトのメンバーを指定してください', 400);
  }
  const { sql, values } = assignments(
    { ...set, updated_at: nowSql() },
    Object.fromEntries(DATE_TIME_PAIRS.map(({ date, time }) => [time, timeSetSql(time, date in set)]))
  );
  const [res, listRes] = await env.DB.batch([
    env.DB.prepare(`UPDATE issue_checklist_items SET ${sql} WHERE ${OF_ISSUE}`).bind(...values, Number(id), issue.id),
    checklistsStatement(env.DB, issue.id),
  ]);
  if (res.meta.changes === 0) return apiNotFound(c);
  const checklists = checklistsFromResult(listRes);
  const item = checklists.flatMap((list) => list.items).find((it) => it.id === Number(id)) ?? null;
  return json({ item, checklists });
});

// Checklist items: delete one
export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { env } = apiContext(c);
  const { denied, issue } = await requireIssue(c);
  if (denied) return denied;

  const [res, listRes] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM issue_checklist_items WHERE ${OF_ISSUE}`).bind(Number(id), issue.id),
    checklistsStatement(env.DB, issue.id),
  ]);
  if (res.meta.changes === 0) return apiNotFound(c);
  return json({ ok: true, checklists: checklistsFromResult(listRes) });
});
