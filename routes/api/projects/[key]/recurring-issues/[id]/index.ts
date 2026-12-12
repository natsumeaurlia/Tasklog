import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { projectFallback, requireProject } from '#server/projects.ts';
import { checkRecurringReferences, computeNextRunAt, formatSqlUtc, getRecurringRuleById, parseRecurringInput } from '#server/recurring.ts';
import { recurringIssues } from '#server/schema.ts';
import type { AuthUser, ProjectRow } from '#server/types.ts';

type MutationGuard =
  { denied: Response; user: null; project: null; ruleId: 0 } | { denied: null; user: AuthUser; project: ProjectRow; ruleId: number };

const deny = (denied: Response): MutationGuard => ({ denied, user: null, project: null, ruleId: 0 });

const ruleOf = (projectId: number, ruleId: number) => and(eq(recurringIssues.id, ruleId), eq(recurringIssues.project_id, projectId));

// The columns PATCH reads, all from 0006. Whether naming updated_by (0011) fails where it is missing depends on the engine.
const patchReads = {
  name: recurringIssues.name,
  summary_template: recurringIssues.summary_template,
  description_template: recurringIssues.description_template,
  issue_type_id: recurringIssues.issue_type_id,
  priority_id: recurringIssues.priority_id,
  assignee_id: recurringIssues.assignee_id,
  category_id: recurringIssues.category_id,
  milestone_id: recurringIssues.milestone_id,
  frequency: recurringIssues.frequency,
  interval_value: recurringIssues.interval_value,
  day_of_week: recurringIssues.day_of_week,
  day_of_month: recurringIssues.day_of_month,
  run_hour: recurringIssues.run_hour,
  timezone: recurringIssues.timezone,
  due_offset_days: recurringIssues.due_offset_days,
  active: recurringIssues.active,
  next_run_at: recurringIssues.next_run_at,
};

async function requireRuleMutation(c: CloudContext, id: string): Promise<MutationGuard> {
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return deny(denied);
  if (user.role === 'guest' || role === 'guest') return deny(error('ゲストユーザーは繰り返しタスクを変更できません。', 403, 'FORBIDDEN'));
  const ruleId = Number(id);
  if (!ruleId) return deny(apiNotFound(c));
  return { denied: null, user, project, ruleId };
}

export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { denied, user, project, ruleId } = await requireRuleMutation(c, id);
  if (denied) return denied;

  const existing = await orm(c.env.DB).select(patchReads).from(recurringIssues).where(ruleOf(project.id, ruleId)).get();
  if (!existing) return error('繰り返しタスクが見つかりません', 404, 'NOT_FOUND');

  const body = await parseBody(c.req.raw);
  const parsed = parseRecurringInput(body, existing);
  if (parsed.error !== null) return error(parsed.error, 400);

  const refError = await checkRecurringReferences(c.env.DB, project.id, parsed.input, existing);
  if (refError) return error(refError, 400);

  const v = parsed.input;
  const now = new Date();
  const nowStr = formatSqlUtc(now);
  const scheduleChanged =
    v.frequency !== existing.frequency ||
    v.interval_value !== existing.interval_value ||
    v.day_of_week !== existing.day_of_week ||
    v.day_of_month !== existing.day_of_month ||
    v.run_hour !== existing.run_hour ||
    v.timezone !== existing.timezone;
  const reactivated = existing.active === 0 && v.active === 1;
  const nextRunAt = scheduleChanged || reactivated ? computeNextRunAt(v, now) : existing.next_run_at;

  await orm(c.env.DB)
    .update(recurringIssues)
    .set({
      name: v.name,
      summary_template: v.summary_template,
      description_template: v.description_template,
      issue_type_id: v.issue_type_id,
      priority_id: v.priority_id,
      assignee_id: v.assignee_id,
      category_id: v.category_id,
      milestone_id: v.milestone_id,
      frequency: v.frequency,
      interval_value: v.interval_value,
      day_of_week: v.day_of_week,
      day_of_month: v.day_of_month,
      run_hour: v.run_hour,
      timezone: v.timezone,
      due_offset_days: v.due_offset_days,
      active: v.active,
      next_run_at: nextRunAt,
      updated_at: nowStr,
      updated_by: user.id,
    })
    .where(ruleOf(project.id, ruleId));

  const rule = await getRecurringRuleById(c.env.DB, project.id, ruleId);
  return json({ rule });
});

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { denied, project, ruleId } = await requireRuleMutation(c, id);
  if (denied) return denied;

  const res = await orm(c.env.DB).delete(recurringIssues).where(ruleOf(project.id, ruleId));
  if (!res.meta.changes) return error('繰り返しタスクが見つかりません', 404, 'NOT_FOUND');
  return json({ ok: true });
});
