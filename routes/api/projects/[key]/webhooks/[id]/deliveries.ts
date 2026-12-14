import { and, desc, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json, error } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { projectFallback, requireProjectAdmin } from '#server/projects.ts';
import { projectWebhooks, webhookDeliveries } from '#server/schema.ts';

export const GET = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  // Only digits name a webhook; anything else is an unknown path under the project.
  if (id === null) return projectFallback(c);
  const { denied, project } = await requireProjectAdmin(c);
  if (denied) return denied;
  const whId = Number(id);
  // Id 0 is not an id, and this path needs one.
  if (!whId) return apiNotFound(c);

  const db = orm(c.env.DB);
  const [hook, deliveries] = await db.batch([
    db
      .select({ id: projectWebhooks.id })
      .from(projectWebhooks)
      .where(and(eq(projectWebhooks.id, whId), eq(projectWebhooks.project_id, project.id))),
    db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhook_id, whId)).orderBy(desc(webhookDeliveries.id)).limit(20),
  ]);
  if (hook.length === 0) return error('Webhookが見つかりません', 404);
  return json({ deliveries });
});
