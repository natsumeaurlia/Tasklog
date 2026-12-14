import { and, desc, eq, gte } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth, sqlTime } from '#server/auth.ts';
import { json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { auditLogs } from '#server/schema.ts';

const HISTORY_DAYS = 30;

/** The caller's sign-in, failed sign-in and sign-out events of the last 30 days, newest first. */
export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const since = sqlTime(Date.now() - HISTORY_DAYS * 24 * 60 * 60 * 1000);
  const events = await orm(c.env.DB)
    .select({
      id: auditLogs.id,
      action: auditLogs.action,
      ip_address: auditLogs.ip_address,
      user_agent: auditLogs.user_agent,
      location: auditLogs.location,
      created_at: auditLogs.created_at,
    })
    .from(auditLogs)
    .where(and(eq(auditLogs.actor_id, user.id), eq(auditLogs.category, 'auth'), gte(auditLogs.created_at, since)))
    .orderBy(desc(auditLogs.created_at), desc(auditLogs.id))
    .limit(500);
  return json({ events });
});
