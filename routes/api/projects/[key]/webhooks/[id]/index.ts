import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { deleteProjectResource, projectFallback, requireProjectAdmin } from '#server/projects.ts';
import { isValidHttpUrl } from '#server/project-webhooks.ts';
import { projectWebhooks } from '#server/schema.ts';
import { parseWebhookEvents } from '#server/webhooks.ts';

export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  // Only digits name a webhook; anything else is an unknown path under the project.
  if (id === null) return projectFallback(c);
  const { denied, project } = await requireProjectAdmin(c);
  if (denied) return denied;
  const whId = Number(id);
  // Id 0 is not an id, and this method needs one.
  if (!whId) return apiNotFound(c);

  const db = orm(c.env.DB);
  const existing = await db
    .select()
    .from(projectWebhooks)
    .where(and(eq(projectWebhooks.id, whId), eq(projectWebhooks.project_id, project.id)))
    .get();
  if (!existing) return error('Webhookが見つかりません', 404);
  const body = await parseBody(c.req.raw);
  const nextUrl = body.url !== undefined ? String(body.url).trim() : existing.url;
  if (!isValidHttpUrl(nextUrl)) return error('有効なURL (https://...) を入力してください', 400);
  const nextName = body.name !== undefined ? String(body.name).trim() || existing.name : existing.name;
  const nextSecret = body.secret !== undefined ? String(body.secret ?? '').trim() : existing.secret;
  const nextFormat = ['json', 'slack', 'discord'].includes(body.payload_format) ? body.payload_format : existing.payload_format;
  let nextEvents = existing.events_json;
  if (body.events !== undefined) {
    const parsed = parseWebhookEvents(body.events);
    if (parsed.error !== null) return error(parsed.error, 400);
    nextEvents = JSON.stringify(parsed.events);
  }
  const nextActive = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;

  await db
    .update(projectWebhooks)
    .set({ name: nextName, url: nextUrl, secret: nextSecret, payload_format: nextFormat, events_json: nextEvents, active: nextActive })
    .where(eq(projectWebhooks.id, whId));
  return json({ ok: true });
});

export const DELETE = defineHandler(async (c) => {
  if (digitsParam(c, 'id') === null) return projectFallback(c);
  return deleteProjectResource(c, await requireProjectAdmin(c), 'project_webhooks', { checkZeroId: true });
});
