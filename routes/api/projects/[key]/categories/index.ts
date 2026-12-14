import { defineHandler } from 'void';
import { error, json } from '#server/http.ts';
import { MAX_LIST_ROWS_PER_PROJECT, MAX_NAME_LENGTH, requireProject, withProjectBody } from '#server/projects.ts';

export const POST = defineHandler(async (c) =>
  withProjectBody(c, await requireProject(c, 'NOT_FOUND'), async ({ env, project, body }) => {
    if (!body.name) return error('カテゴリー名を入力してください', 400);
    const name = String(body.name).trim();
    if (name.length > MAX_NAME_LENGTH) return error(`カテゴリー名は${MAX_NAME_LENGTH}文字以内で入力してください`, 400);
    // Counting in the INSERT itself keeps parallel requests from passing the limit together.
    const res = await env.DB.prepare(
      `INSERT INTO categories (project_id, name)
         SELECT ?, ? WHERE (SELECT COUNT(*) FROM categories WHERE project_id = ?) < ?`
    )
      .bind(project.id, name, project.id, MAX_LIST_ROWS_PER_PROJECT)
      .run();
    if (!res.meta.changes) {
      return error(`カテゴリーは1プロジェクトに${MAX_LIST_ROWS_PER_PROJECT}件まで登録できます`, 400, 'LIMIT_EXCEEDED');
    }
    return json({ category: { id: res.meta.last_row_id, project_id: project.id, name: body.name } }, 201);
  })
);
