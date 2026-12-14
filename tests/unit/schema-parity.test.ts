import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { SQL, getTableColumns, is } from 'drizzle-orm';
import { SQLiteSyncDialect, getTableConfig, type SQLiteColumn } from 'drizzle-orm/sqlite-core';
import * as schema from '../../server/schema.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';

interface PragmaColumn {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

// 0001 was edited after release, so databases deployed before then keep an older DEFAULT in these columns. The schema
// declares them without one: an insert has to name them instead of writing today's default into such a database.
const DEFAULT_DEPENDS_ON_DB_AGE = new Set([
  'issue_types.color',
  'projects.icon_color',
  'projects.theme',
  'space_settings.theme',
  'statuses.color',
  'users.avatar_color',
]);
// SQLite reports `DEFAULT NULL` as the text NULL.
const NO_DEFAULT = new Set<string | null>([null, 'NULL']);
// Any other column class converts values, so a row would no longer read as the raw query returned it.
const UNCONVERTED = { INTEGER: 'SQLiteInteger', TEXT: 'SQLiteText', REAL: 'SQLiteReal' } as Record<string, string>;
const dialect = new SQLiteSyncDialect();
// SQLite reports `DEFAULT (expr)` without the parentheses.
const unwrap = (sql: string) => sql.replace(/^\((.*)\)$/, '$1');

function declaredDefault(c: SQLiteColumn): string | null {
  if (c.defaultFn || c.onUpdateFn) return 'a value written from JS';
  if (c.default === undefined) return null;
  if (is(c.default, SQL)) return unwrap(dialect.sqlToQuery(c.default).sql);
  if (typeof c.default === 'string') return `'${c.default.replaceAll("'", "''")}'`;
  return typeof c.default === 'number' || typeof c.default === 'boolean' ? String(c.default) : JSON.stringify(c.default);
}

test('every Drizzle table matches the migrated database column for column', () => {
  const { sqlite } = createMemoryDb();
  for (const table of Object.values(schema)) {
    const { name, primaryKeys } = getTableConfig(table);
    const composite = primaryKeys[0]?.columns.map((c) => c.name) ?? [];
    const declared = Object.entries(getTableColumns(table)).map(([key, c]) => ({
      key,
      name: c.name,
      type: c.columnType as string,
      notNull: c.primary ? null : c.notNull,
      pk: c.primary ? 1 : composite.indexOf(c.name) + 1,
      default: declaredDefault(c),
    }));
    const rows = sqlite.prepare(`PRAGMA table_info(${name})`).all() as unknown as PragmaColumn[];
    const singlePk = rows.filter((c) => c.pk).length === 1;
    // SQLite reports a single-column primary key as nullable whatever holds it; Drizzle as not null.
    const actual = rows.map((c) => ({
      key: c.name,
      name: c.name,
      type: UNCONVERTED[c.type],
      notNull: c.pk && singlePk ? null : !!c.notnull,
      pk: c.pk,
      default: NO_DEFAULT.has(c.dflt_value) || DEFAULT_DEPENDS_ON_DB_AGE.has(`${name}.${c.name}`) ? null : unwrap(c.dflt_value!),
    }));
    expect({ table: name, columns: declared }).toEqual({ table: name, columns: actual });
  }
});

test('no schema sits where Void looks for one', () => {
  for (const dir of ['db/schema.ts', 'db/schema', 'db/migrations/meta', 'db/migrations/migrations.js']) {
    expect(fs.existsSync(path.join(import.meta.dirname, '../..', dir))).toBe(false);
  }
});
