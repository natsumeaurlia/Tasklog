import { and, between, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import { QueryBuilder } from 'drizzle-orm/sqlite-core';
import { orgSettings, sessions, updateInstall, updateJobs, updateMaintenance, updateOperators, users } from './schema.ts';

const qb = new QueryBuilder();
export const activeAdmin = and(eq(users.role, 'admin'), eq(users.status, 'active'));

// Recheck the live session in the same statement that approves or switches a version.
export function authorized(actor: number, session: number) {
  return exists(
    qb
      .select({ id: users.id })
      .from(updateOperators)
      .innerJoin(users, eq(users.id, updateOperators.user_id))
      .innerJoin(sessions, eq(sessions.user_id, users.id))
      .innerJoin(orgSettings, eq(orgSettings.id, 1))
      .where(
        and(
          eq(users.id, actor),
          eq(sessions.id, session),
          gt(sessions.expires_at, sql`datetime('now')`),
          activeAdmin,
          or(ne(sessions.auth_method, 'password'), eq(orgSettings.require_mfa, 0), isNotNull(users.mfa_enabled_at))
        )
      )
  );
}

export const now = sql<number>`unixepoch()`;
export const running = inArray(updateJobs.status, ['queued', 'checking', 'switching', 'verifying', 'unknown']);
export const runningJob = qb.select({ id: updateJobs.id }).from(updateJobs).where(running).limit(1);
export const available = notExists(qb.select({ id: updateMaintenance.id }).from(updateMaintenance));
export const fresh = and(
  available,
  between(updateInstall.checked_at, sql`${now} - 129600`, now),
  isNull(updateInstall.reason),
  between(updateInstall.last_seen, sql`${now} - 300`, now)
);
