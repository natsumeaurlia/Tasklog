import { desc, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { json, error, parseBody, safeJsonParse } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { DEFAULT_EVENTS, isValidHttpUrl } from '#server/project-webhooks.ts';
import { parseWebhookEvents } from '#server/webhooks.ts';
import { requireProjectAdmin } from '#server/projects.ts';
import { projectWebhooks } from '#server/schema.ts';

const webhookColumns = {
  id: projectWebhooks.id,
  project_id: projectWebhooks.project_id,
  name: projectWebhooks.name,
  url: projectWebhooks.url,
  payload_format: projectWebhooks.payload_format,
  events_json: projectWebhooks.events_json,
  active: projectWebhooks.active,
  has_secret: sql<number>`CASE WHEN ${projectWebhooks.secret} != '' THEN 1 ELSE 0 END`,
  last_status: projectWebhooks.last_status,
  last_error: projectWebhooks.last_error,
  last_triggered_at: projectWebhooks.last_triggered_at,
  created_at: projectWebhooks.created_at,
};

const serializeWebhook = <T extends { events_json: string }>(w: T) => ({ ...w, events: safeJsonParse(w.events_json, DEFAULT_EVENTS) });

export const GET = defineHandler(async (c) => {
  const { denied, project } = await requireProjectAdmin(c);
  if (denied) return denied;

  const webhooks = await orm(c.env.DB)
    .select(webhookColumns)
    .from(projectWebhooks)
    .where(eq(projectWebhooks.project_id, project.id))
    .orderBy(desc(projectWebhooks.id));
  return json({ webhooks: webhooks.map(serializeWebhook) });
});

export const POST = defineHandler(async (c) => {
  const { denied, user, project } = await requireProjectAdmin(c);
  if (denied) return denied;

  const body = await parseBody(c.req.raw);
  const name = String(body.name || '').trim();
  const targetUrl = String(body.url || '').trim();
  const format = ['json', 'slack', 'discord'].includes(body.payload_format) ? body.payload_format : 'json';
  if (!name || !isValidHttpUrl(targetUrl)) {
    return error('Webhook名と有効なURL (https://...) を入力してください', 400);
  }
  const parsed = body.events === undefined ? { events: DEFAULT_EVENTS, error: null } : parseWebhookEvents(body.events);
  if (parsed.error !== null) return error(parsed.error, 400);
  const [created] = await orm(c.env.DB)
    .insert(projectWebhooks)
    .values({
      project_id: project.id,
      name,
      url: targetUrl,
      secret: String(body.secret || '').trim(),
      payload_format: format,
      events_json: JSON.stringify(parsed.events),
      active: body.active === false ? 0 : 1,
      created_by: user.id,
    })
    .returning(webhookColumns);
  return json({ webhook: serializeWebhook(created) }, 201);
});
