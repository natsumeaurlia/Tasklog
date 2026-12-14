/** The synchronous statement API that `node:sqlite` and `better-sqlite3` share. */
export interface SqliteHandle {
  limits?: { length: number };
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    /** `node:sqlite` turns on rows as arrays with this, `better-sqlite3` with `raw(true)`. */
    setReturnArrays?(enabled: boolean): void;
    raw?(enabled: boolean): unknown;
  };
}

/** D1 refuses a statement with more bound parameters than this. SQLite itself takes thousands, so the wrapper enforces it. */
const D1_MAX_BOUND_PARAMETERS = 100;
const D1_MAX_SQL_BYTES = 100_000;
const D1_MAX_VALUE_BYTES = 2_000_000;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;

const RETURNS_ROWS = /^\s*(SELECT|WITH|PRAGMA|EXPLAIN)\b|\bRETURNING\b/i;

/**
 * Wraps a local SQLite handle in the part of the D1 API the server code calls
 * (`prepare().bind().first()/all()/run()` and `batch()`), so seeding and tests can run that code in plain Node.
 */
export function sqliteAsD1(sqlite: SqliteHandle): D1Database {
  // SQLite enforces this on the encoded row as well as each value, including multi-row inserts.
  if (sqlite.limits) sqlite.limits.length = Math.min(sqlite.limits.length, D1_MAX_VALUE_BYTES);
  const cloneRows = (rows: unknown[]) => (rows as Record<string, unknown>[]).map((r) => ({ ...r }));
  const metaOf = (info: { changes: number | bigint; lastInsertRowid: number | bigint }) => ({
    changes: Number(info.changes || 0),
    last_row_id: Number(info.lastInsertRowid || 0),
  });

  function runSync(sql: string, boundParams: unknown[]) {
    const stmt = sqlite.prepare(sql);
    if (RETURNS_ROWS.test(sql)) {
      return { results: cloneRows(stmt.all(...boundParams)), success: true, meta: { changes: 0, last_row_id: 0 } };
    }
    return { results: [], success: true, meta: metaOf(stmt.run(...boundParams)) };
  }

  function wrapStatement(sql: string, boundParams: unknown[] = []) {
    if (/^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql))
      throw new Error('D1_ERROR: D1 does not run transaction statements; use batch()');
    return {
      bind(...params: unknown[]) {
        if (params.length > D1_MAX_BOUND_PARAMETERS) {
          throw new Error(`D1_ERROR: too many SQL variables: ${params.length} bound, D1 allows ${D1_MAX_BOUND_PARAMETERS}`);
        }
        for (const p of params) {
          if (typeof p === 'string' && p.length * 3 > D1_MAX_VALUE_BYTES && utf8Bytes(p) > D1_MAX_VALUE_BYTES) {
            throw new Error(`D1_ERROR: string or blob too big: a bound value is over ${D1_MAX_VALUE_BYTES} bytes`);
          }
          if ((p instanceof ArrayBuffer || ArrayBuffer.isView(p)) && p.byteLength > D1_MAX_VALUE_BYTES) {
            throw new Error(`D1_ERROR: string or blob too big: a bound value is over ${D1_MAX_VALUE_BYTES} bytes`);
          }
        }
        return wrapStatement(
          sql,
          params.map((p) => (p === undefined ? null : p))
        );
      },
      async first(colName?: string) {
        queries += 1;
        const row = sqlite.prepare(sql).get(...boundParams) as Record<string, unknown> | undefined;
        if (!row) return null;
        return colName ? row[colName] : { ...row };
      },
      async all() {
        queries += 1;
        return { results: cloneRows(sqlite.prepare(sql).all(...boundParams)), success: true };
      },
      async run() {
        queries += 1;
        return { success: true, meta: metaOf(sqlite.prepare(sql).run(...boundParams)) };
      },
      _execSync: () => runSync(sql, boundParams),
      // Drizzle reads rows as arrays: objects would merge same-named columns of a JOIN.
      async raw(options?: { columnNames?: boolean }) {
        queries += 1;
        if (options?.columnNames) throw new Error('raw({ columnNames }) is not implemented here');
        // better-sqlite3 refuses raw() on a statement that returns no rows, where D1 runs it.
        if (!RETURNS_ROWS.test(sql)) return runSync(sql, boundParams).results;
        const stmt = sqlite.prepare(sql);
        if (stmt.setReturnArrays) stmt.setReturnArrays(true);
        else if (stmt.raw) stmt.raw(true);
        else throw new Error('This SQLite handle cannot return rows as arrays');
        return stmt.all(...boundParams);
      },
    };
  }

  /** How many queries D1 would count: one per `first`/`all`/`run`, and one per `batch`. */
  let queries = 0;
  const d1 = {
    prepare(sql: string) {
      if (utf8Bytes(sql) > D1_MAX_SQL_BYTES) throw new Error(`D1_ERROR: statement too long: over ${D1_MAX_SQL_BYTES} bytes`);
      return wrapStatement(sql, []);
    },
    _queries: () => queries,
    async batch(statements: Array<{ _execSync?: () => unknown }>) {
      queries += 1;
      sqlite.prepare('BEGIN').run();
      try {
        const out = statements.map((s) => {
          if (typeof s._execSync !== 'function') throw new Error('Invalid statement passed to D1 batch()');
          return s._execSync();
        });
        sqlite.prepare('COMMIT').run();
        return out;
      } catch (err) {
        try {
          sqlite.prepare('ROLLBACK').run();
        } catch (rollbackErr) {
          console.error('SQLite rollback failed:', rollbackErr);
        }
        throw err;
      }
    },
  };
  // Only the methods above exist; the cast is what lets server code typed against D1 accept it.
  return d1 as unknown as D1Database;
}
