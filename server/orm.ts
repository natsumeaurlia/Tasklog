import { DrizzleQueryError, fillPlaceholders, sql } from 'drizzle-orm';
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
 * A query in `batch` must not return two columns of the same name, nor a column named by a number such as sql`1`:
 * Drizzle rebuilds batch rows from object keys, and JavaScript puts numeric keys first.
 */
export const orm = (db: D1Database): Omit<ReturnType<typeof drizzle>, 'transaction'> => drizzle(db);

/**
 * An INSERT for a batch of many rows. Drizzle writes the statement once, from the columns of the first row, and each row
 * then binds its values by name: a bulk import cannot afford a statement written per row. Every row gives the same columns.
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
