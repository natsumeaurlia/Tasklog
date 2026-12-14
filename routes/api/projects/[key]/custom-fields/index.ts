import { sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { error, json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { requireProjectAdmin, withProjectBody } from '#server/projects.ts';
import { customFields } from '#server/schema.ts';

const FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'select'];

export const POST = defineHandler(async (c) =>
  withProjectBody(c, await requireProjectAdmin(c, 'NOT_FOUND'), async ({ env, project, body }) => {
    const name = String(body.name || '').trim();
    if (!name) return error('カスタム属性名を入力してください', 400);
    if (body.field_type !== undefined && !FIELD_TYPES.includes(body.field_type)) return error('カスタム属性の種類が不正です', 400);
    const fieldType = body.field_type ?? 'text';
    const rawOptions: unknown[] = Array.isArray(body.options) ? body.options : String(body.options ?? '').split(/\r?\n/);
    const options = fieldType === 'select' ? [...new Set(rawOptions.map((o) => String(o).trim()).filter(Boolean))] : [];
    if (fieldType === 'select' && options.length === 0) return error('選択リストには選択肢を1つ以上入力してください', 400);
    const required = [true, 'on', '1', 1].includes(body.required) ? 1 : 0;
    const [{ id }] = await orm(env.DB)
      .insert(customFields)
      .values({
        project_id: project.id,
        name,
        field_type: fieldType,
        options_json: JSON.stringify(options),
        required,
        display_order: sql`(SELECT COALESCE(MAX(${customFields.display_order}), 0) + 1 FROM ${customFields} WHERE ${customFields.project_id} = ${project.id})`,
      })
      .returning({ id: customFields.id });
    return json({ customField: { id, name, field_type: fieldType, options, required } }, 201);
  })
);
