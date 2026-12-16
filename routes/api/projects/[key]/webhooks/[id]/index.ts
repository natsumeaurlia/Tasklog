import { and, eq, sql } from 'drizzle-orm';
import type { SQLiteUpdateSetSource } from 'drizzle-orm/sqlite-core';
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
  const target = and(eq(projectWebhooks.id, whId), eq(projectWebhooks.project_id, project.id));
  const body = await parseBody(c.req.raw);
  const patch: SQLiteUpdateSetSource<typeof projectWebhooks> = {};
  if (body.url !== undefined) {
    patch.url = String(body.url).trim();
    if (!isValidHttpUrl(patch.url)) return error('有効なURL (https://...) を入力してください', 400);
  }
  if (body.name !== undefined && String(body.name).trim()) patch.name = String(body.name).trim();
  if (body.secret !== undefined) patch.secret = String(body.secret ?? '').trim();
  if (['json', 'slack', 'discord'].includes(body.payload_format)) patch.payload_format = body.payload_format;
  if (body.events !== undefined) {
    const parsed = parseWebhookEvents(body.events);
    if (parsed.error !== null) return error(parsed.error, 400);
    // Compare against the row at update time. The delivery trigger treats a JSON rewrite as a new subscription.
    const events = JSON.stringify(parsed.events);
    const current = projectWebhooks.events_json;
    const stored = sql`SELECT value FROM json_each(CASE WHEN json_valid(${current}) THEN ${current} ELSE '[]' END)`;
    const requested = sql`SELECT value FROM json_each(${events})`;
    patch.events_json = sql`CASE WHEN EXISTS (${stored} EXCEPT ${requested}) OR EXISTS (${requested} EXCEPT ${stored})
      THEN ${events} ELSE ${current} END`;
  }
  if (body.active !== undefined) patch.active = body.active ? 1 : 0;
  const idOnly = { id: projectWebhooks.id };
  const saved = Object.keys(patch).length
    ? await db.update(projectWebhooks).set(patch).where(target).returning(idOnly).get()
    : await db.select(idOnly).from(projectWebhooks).where(target).get();
  if (!saved) return error('Webhookが見つかりません', 404);
  return json({ ok: true });
});

export const DELETE = defineHandler(async (c) => {
  if (digitsParam(c, 'id') === null) return projectFallback(c);
  return deleteProjectResource(c, await requireProjectAdmin(c), 'project_webhooks', { checkZeroId: true });
});
