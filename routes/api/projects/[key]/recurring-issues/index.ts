import { defineHandler } from 'void';
import { error, json, parseBody } from '#server/http.ts';
import { requireProject } from '#server/projects.ts';
import {
  checkRecurringReferences,
  computeNextRunAt,
  formatSqlUtc,
  getRecurringRuleById,
  listRecurringRules,
  MAX_RECURRING_RULES_PER_PROJECT,
  parseRecurringInput,
} from '#server/recurring.ts';

export const GET = defineHandler(async (c) => {
  const { denied, project } = await requireProject(c);
  if (denied) return denied;

  const rules = await listRecurringRules(c.env.DB, project.id);
  return json({ rules });
});

export const POST = defineHandler(async (c) => {
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  if (user.role === 'guest' || role === 'guest') {
    return error('ゲストユーザーは繰り返しタスクを作成できません。', 403, 'FORBIDDEN');
  }

  const body = await parseBody(c.req.raw);
  const parsed = parseRecurringInput(body, null);
  if (parsed.error !== null) return error(parsed.error, 400);

  const refError = await checkRecurringReferences(c.env.DB, project.id, parsed.input, null);
  if (refError) return error(refError, 400);

  const now = new Date();
  const nowStr = formatSqlUtc(now);
  const nextRunAt = computeNextRunAt(parsed.input, now);
  const v = parsed.input;

  const inserted = await c.env.DB.prepare(
    `INSERT INTO recurring_issues (
      project_id, name, summary_template, description_template,
      issue_type_id, priority_id, assignee_id, category_id, milestone_id,
      frequency, interval_value, day_of_week, day_of_month, run_hour, timezone,
      due_offset_days, active, next_run_at, created_by, created_at, updated_at
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM recurring_issues WHERE project_id = ?) < ?
    RETURNING id`
  )
    .bind(
      project.id,
      v.name,
      v.summary_template,
      v.description_template,
      v.issue_type_id,
      v.priority_id,
      v.assignee_id,
      v.category_id,
      v.milestone_id,
      v.frequency,
      v.interval_value,
      v.day_of_week,
      v.day_of_month,
      v.run_hour,
      v.timezone,
      v.due_offset_days,
      v.active,
      nextRunAt,
      user.id,
      nowStr,
      nowStr,
      project.id,
      MAX_RECURRING_RULES_PER_PROJECT
    )
    .first<{ id: number }>();
  if (!inserted) {
    return error(`繰り返しタスクは1プロジェクトに${MAX_RECURRING_RULES_PER_PROJECT}件までです`, 400, 'LIMIT_EXCEEDED');
  }

  const rule = await getRecurringRuleById(c.env.DB, project.id, inserted.id);
  return json({ rule }, 201);
});
