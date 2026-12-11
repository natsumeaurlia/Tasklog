import { and, desc, eq, getTableColumns } from 'drizzle-orm';
import { defineHandler } from 'void';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { requireProject, requireProjectAdmin } from '#server/projects.ts';
import { issueTemplates, issueTypes, projectMembers } from '#server/schema.ts';

export const GET = defineHandler(async (c) => {
  const { denied, project } = await requireProject(c);
  if (denied) return denied;

  const templates = await orm(c.env.DB)
    .select({ ...getTableColumns(issueTemplates), issue_type_name: issueTypes.name, issue_type_color: issueTypes.color })
    .from(issueTemplates)
    .leftJoin(issueTypes, and(eq(issueTypes.id, issueTemplates.issue_type_id), eq(issueTypes.project_id, issueTemplates.project_id)))
    .where(eq(issueTemplates.project_id, project.id))
    .orderBy(desc(issueTemplates.id));
  return json({ templates });
});

export const POST = defineHandler(async (c) => {
  const { denied, project } = await requireProjectAdmin(c);
  if (denied) return denied;

  const body = await parseBody(c.req.raw);
  const name = String(body.name || '').trim();
  if (!name) return error('テンプレート名を入力してください', 400);
  const assigneeId = body.default_assignee_id ? Number(body.default_assignee_id) : null;
  const issueTypeId = body.issue_type_id ? Number(body.issue_type_id) : null;
  const db = orm(c.env.DB);
  const checks = [
    assigneeId !== null && {
      query: db
        .select({ id: projectMembers.user_id })
        .from(projectMembers)
        .where(and(eq(projectMembers.project_id, project.id), eq(projectMembers.user_id, assigneeId))),
      message: '担当者にはプロジェクトの参加ユーザーを指定してください',
    },
    issueTypeId !== null && {
      query: db
        .select({ id: issueTypes.id })
        .from(issueTypes)
        .where(and(eq(issueTypes.id, issueTypeId), eq(issueTypes.project_id, project.id))),
      message: '種別にはこのプロジェクトのものを指定してください',
    },
  ].filter((ch) => ch !== false);
  if (checks.length > 0) {
    const [first, ...rest] = checks.map((ch) => ch.query);
    const found = await db.batch([first, ...rest]);
    const bad = found.findIndex((rows) => rows.length === 0);
    if (bad !== -1) return error(checks[bad].message, 400);
  }
  const [template] = await db
    .insert(issueTemplates)
    .values({
      project_id: project.id,
      issue_type_id: issueTypeId,
      name,
      summary_template: String(body.summary_template || ''),
      description_template: String(body.description_template || ''),
      default_priority_id: body.default_priority_id ? Number(body.default_priority_id) : 3,
      default_assignee_id: assigneeId,
    })
    .returning();
  return json({ template }, 201);
});
