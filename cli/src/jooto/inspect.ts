import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { profileFor, missingFor, quoteName, readSchema } from './profiles.ts';
import type { Schema } from './profiles.ts';
import type { LoadSqlite } from './sqlite-source.ts';
import { openExport } from './zip.ts';

/**
 * What an organisation export holds, without the values of its database: names of files, tables and columns, row
 * counts, and the shape of date-like values with every digit as `9` and every other character as `a`. The input's file
 * name, its top-level names and its README are shown as they are, as `verbatim` says.
 */
export interface InspectReport {
  input: string;
  entries: number;
  total_bytes: number;
  top_level: string[];
  readme: string | null;
  tables: { name: string; rows: number; columns: { name: string; type: string }[]; shapes: Record<string, string[]> }[];
  /** The profile that reads the database, or null when none does. */
  profile: string | null;
  /** What each profile lacks, when none fits. */
  missing: Record<string, ReturnType<typeof missingFor>>;
  /** The fields that hold names and text of the input as they are, not values of the database. */
  verbatim: ['input', 'top_level', 'readme'];
}

const SHAPES = 3;
const SAMPLE_ROWS = 200;
const DATE_LIKE_NAME = /date|time|_at$|_on$/i;
const DATE_LIKE_TYPE = /date|time/i;

/** A value with its digits as `9` and its other characters as `a`, keeping the separators dates and times use. */
export const shapeOf = (value: string): string =>
  value
    .slice(0, 40)
    .replace(/\d/g, '9')
    .replace(/[^9\s\-:/.+,()]/gu, 'a');

function tablesOf(db: DatabaseSync, schema: Schema): InspectReport['tables'] {
  return [...schema].map(([name, columns]) => {
    const rows = db.prepare(`SELECT COUNT(*) AS rows FROM ${quoteName(name)}`).get()?.rows;
    if (typeof rows !== 'number' && typeof rows !== 'bigint') throw new Error(`テーブルの行数を取得できません: ${name}`);
    const shapes: Record<string, string[]> = {};
    for (const column of columns) {
      if (!DATE_LIKE_NAME.test(column.name) && !DATE_LIKE_TYPE.test(column.type)) continue;
      const values = db
        .prepare(
          `SELECT substr(${quoteName(column.name)}, 1, 40) AS value FROM ${quoteName(name)} WHERE ${quoteName(column.name)} IS NOT NULL LIMIT ?`
        )
        .all(SAMPLE_ROWS);
      const found = new Set<string>();
      for (const { value } of values) {
        if (value instanceof Uint8Array || String(value) === '') continue;
        found.add(shapeOf(String(value)));
        if (found.size >= SHAPES) break;
      }
      if (found.size > 0) shapes[column.name] = [...found];
    }
    return { name, rows: Number(rows), columns, shapes };
  });
}

/** Reads the outline of an export. Sends nothing anywhere. */
export async function inspectExport(input: string, loadSqlite: LoadSqlite): Promise<InspectReport> {
  const sqlite = await loadSqlite();
  const archive = await openExport(input);
  try {
    const entries = archive.entries();
    const top = new Set(
      entries.map((entry) =>
        entry.path.includes('/') ? `${entry.path.split('/')[0]}/` : entry.isDirectory ? `${entry.path}/` : entry.path
      )
    );
    const db = new sqlite.DatabaseSync(await archive.sqlitePath(), { readOnly: true });
    try {
      const schema = readSchema(db);
      const profile = profileFor(schema);
      const missing = missingFor(profile, schema);
      const supported = missing.tables.length === 0 && Object.keys(missing.columns).length === 0;
      return {
        input: path.basename(input),
        entries: entries.filter((entry) => !entry.isDirectory).length,
        total_bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
        top_level: [...top].sort(),
        readme: await archive.readme(),
        tables: tablesOf(db, schema),
        profile: supported ? profile.id : null,
        missing: supported ? {} : { [profile.id]: missing },
        verbatim: ['input', 'top_level', 'readme'],
      };
    } finally {
      db.close();
    }
  } finally {
    await archive.close();
  }
}
