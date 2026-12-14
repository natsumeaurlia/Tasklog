import { desc, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { aiPrompts } from '#server/schema.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const prompts = await orm(c.env.DB).select().from(aiPrompts).where(eq(aiPrompts.user_id, user.id)).orderBy(desc(aiPrompts.updated_at));
  return json({ prompts });
});

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(c.req.raw);
  if (!body.title || !body.prompt) return error('タイトルとプロンプト本文を入力してください', 400);
  const [{ id }] = await orm(c.env.DB)
    .insert(aiPrompts)
    .values({ user_id: user.id, title: String(body.title).trim(), prompt: String(body.prompt).trim() })
    .returning({ id: aiPrompts.id });
  return json({ prompt: { id, title: body.title, prompt: body.prompt } }, 201);
});
