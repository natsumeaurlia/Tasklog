import { and, eq, notExists, sql, type SQLWrapper } from 'drizzle-orm';
import { QueryBuilder, SQLiteSyncDialect, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { updateInstall, updateMaintenance, users } from '../../server/schema.ts';
import { activeAdmin, runningJob } from '../../server/update-queries.ts';

const dialect = new SQLiteSyncDialect();
const qb = new QueryBuilder(dialect);
const catalog = sqliteTable('sqlite_master', { name: text(), type: text() });

// Wrangler's d1 execute --command takes one SQL string and no bindings. Inline only at this boundary.
function command(query: SQLWrapper) {
  return dialect.sqlToQuery(query.getSQL().inlineParams()).sql;
}

export const tables = command(qb.select({ name: catalog.name }).from(catalog).where(eq(catalog.type, 'table')));
export const pendingJob = command(runningJob);
export const registration = command(qb.select({ runner_id: updateInstall.runner_id }).from(updateInstall).where(eq(updateInstall.id, 1)));
export function administrator(login: string) {
  const match = login.includes('@') ? eq(users.email, login.toLowerCase()) : eq(users.user_id, login);
  return command(qb.select({ id: users.id }).from(users).where(and(match, activeAdmin)));
}

export function lock(owner: string) {
  return command(sql`INSERT OR IGNORE INTO ${updateMaintenance} (id,owner)
    SELECT 1,${owner} WHERE ${notExists(runningJob)} RETURNING id`);
}
export function unlock(owner: string) {
  return command(
    sql`DELETE FROM ${updateMaintenance} WHERE ${and(eq(updateMaintenance.id, 1), eq(updateMaintenance.owner, owner))} RETURNING id`
  );
}
export function register(runner: string, worker: string, build: string, actor: number) {
  // INSERT fires register_update_operator in the same D1 statement. A failed registration keeps the old row.
  const selection = qb
    .select({ id: sql`1`, runner: sql`${runner}`, worker: sql`${worker}`, build: sql`${build}`, actor: users.id })
    .from(users)
    .where(and(eq(users.id, actor), activeAdmin, notExists(runningJob)));
  return command(sql`INSERT OR REPLACE INTO ${updateInstall} (id,runner_id,worker_version,build_id,registered_by)
    ${selection.getSQL()} RETURNING id`);
}
