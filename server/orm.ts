import { DrizzleQueryError, fillPlaceholders, sql } from 'drizzle-orm';
import type { Query } from 'drizzle-orm';
import { D1PreparedQuery, drizzle } from 'drizzle-orm/d1';
import type { SQLiteInsertValue, SQLiteTable } from 'drizzle-orm/sqlite-core';

// Drizzle wraps a failed query in an error that spells out the SQL and every bound value, which Void would log and
// the MCP endpoint would answer with. Rethrow D1's own error, as a raw query does. `queryWithCache` is internal, hence the cast.
const query = D1PreparedQuery.prototype as unknown as { queryWithCache: (this: unknown, ...args: unknown[]) => Promise<unknown> };
const { queryWithCache } = query;
query.queryWithCache = async function (...args) {
  try {
    return await queryWithCache.apply(this, args);
  } catch (err) {
    throw err instanceof DrizzleQueryError ? err.cause : err;
  }
};

/**
 * Drizzle on the bare binding, so reads reach the primary as raw queries do. D1 refuses BEGIN: write atomically with `batch`.
 * A query read from a batch must not return two columns of one name, nor a column named by a number such as sql`1`; name
 * them apart with sql`${column}`.as('name'). Drizzle rebuilds batch rows from object keys, which keep one value per name and
 * put numeric names first: this `batch` returns such rows wrong with no error, the `rows` of `rawBatchItem` throws.
 */
export const orm = (db: D1Database): Omit<ReturnType<typeof drizzle>, 'transaction'> => drizzle(db);

/**
 * Drizzle writes the INSERT once, from the columns of the first row, and each row binds its values by name. Building a
 * Drizzle query for every row is slow in a bulk import. Every row gives the same own columns.
 */
export function insertEach<T extends SQLiteTable>(db: D1Database, table: T): (row: T['$inferInsert']) => D1PreparedStatement {
  let written: { statement: D1PreparedStatement; params: unknown[]; columns: number } | undefined;
  return (row) => {
    const columns = Object.keys(row);
    if (!written) {
      const named = Object.fromEntries(columns.map((column) => [column, sql.placeholder(column)]));
      const query = drizzle(db)
        .insert(table)
        .values(named as SQLiteInsertValue<T>)
        .toSQL();
      written = { statement: db.prepare(query.sql), params: query.params, columns: columns.length };
    }
    if (columns.length !== written.columns) throw new Error('A row of a batch insert gives other columns than its first row');
    return written.statement.bind(...fillPlaceholders(written.params, row));
  };
}

/**
 * A Drizzle select, insert, update or delete builder as a statement for a raw `db.batch`, which holds the raw statements with
 * bound values that Drizzle's `batch` cannot. `rows` reads the rows of a select or a RETURNING as Drizzle's D1 `batch` does.
 */
export function rawBatchItem<T>(
  db: D1Database,
  built: { all(): Promise<T>; prepare(): { getQuery(): Query; mapAllResult(result: unknown, isFromBatch: boolean): unknown } }
): { statement: D1PreparedStatement; rows: (result: T extends unknown[] ? D1Result : never) => T } {
  const prepared = built.prepare();
  const { sql: text, params } = prepared.getQuery();
  // Drizzle reads a row by index once for each selected field, and decodes no null.
  let columns = 0;
  prepared.mapAllResult([new Proxy([], { get: () => (columns++, null) })], false);
  return {
    statement: db.prepare(text).bind(...fillPlaceholders(params, {})),
    rows: (result) => {
      // With no row there are no names to check, and no rows to come back wrong.
      const names = Object.keys(result.results[0] ?? {});
      if (names.length && (names.length !== columns || names.some((name) => /^\d+$/.test(name)))) {
        throw new TypeError('A batch row has two columns of one name, or a column named by a number');
      }
      return prepared.mapAllResult(result, true) as T;
    },
  };
}
