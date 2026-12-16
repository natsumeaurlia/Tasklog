import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sqliteAsD1 } from '../../scripts/lib/sqlite-d1.ts';

const MIGRATIONS_DIR = path.join(import.meta.dirname, '../../db/migrations');

/** An in-memory database with every migration applied, exposed through the D1 API the server code uses. */
export function createMemoryDb(): { DB: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  for (const file of fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    sqlite.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return { DB: sqliteAsD1(sqlite), sqlite };
}

/** The API key the demo seed gave a user, by handle. */
export function seededApiKey(sqlite: DatabaseSync, handle: string): string {
  const row = sqlite.prepare('SELECT k.api_key FROM api_keys k JOIN users u ON u.id = k.user_id WHERE u.user_id = ?').get(handle);
  return (row as { api_key: string }).api_key;
}

let issuedKeys = 0;

/** A personal API key for a user, written straight to the database, for tests that call routes as that user. */
export function issueApiKey(sqlite: DatabaseSync, userId: number): string {
  issuedKeys += 1;
  const apiKey = `pk_test${String(issuedKeys).padStart(33, '0')}`;
  sqlite.prepare("INSERT INTO api_keys (user_id, api_key, memo) VALUES (?, ?, 'test')").run(userId, apiKey);
  return apiKey;
}

type MemoryRange = { offset?: number; length?: number } | { suffix: number };

/** The bytes of `data` an R2 `range` option selects, with the offset they start at. */
function sliceRange(data: Uint8Array, range: MemoryRange | undefined): { offset: number; bytes: Uint8Array } {
  if (!range) return { offset: 0, bytes: data };
  if ('suffix' in range) {
    const offset = Math.max(0, data.byteLength - range.suffix);
    return { offset, bytes: data.subarray(offset) };
  }
  const offset = range.offset ?? 0;
  const end = range.length === undefined ? data.byteLength : offset + range.length;
  return { offset, bytes: data.subarray(offset, end) };
}

function toBytes(value: ArrayBuffer | ArrayBufferView | string): Uint8Array {
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/**
 * An in-memory stand-in for the R2 bucket bound as `STORAGE`. `get` honors the `range`
 * option and every object reports its `size`, so routes that serve partial content see the
 * same slices R2 returns.
 */
export function createMemoryBucket() {
  const objects = new Map<string, Uint8Array>();
  const meta = (key: string, size: number) => ({ key, size, httpMetadata: {}, writeHttpMetadata() {} });
  return {
    objects,
    async put(key: string, value: ArrayBuffer | ArrayBufferView | string) {
      const bytes = toBytes(value).slice();
      objects.set(key, bytes);
      return meta(key, bytes.byteLength);
    },
    async head(key: string) {
      const data = objects.get(key);
      return data ? meta(key, data.byteLength) : null;
    },
    async get(key: string, options: { range?: MemoryRange } = {}) {
      const data = objects.get(key);
      if (!data) return null;
      const { offset, bytes } = sliceRange(data, options.range);
      return { ...meta(key, data.byteLength), body: bytes, range: { offset, length: bytes.byteLength } };
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  };
}

/** Collects `ctx.waitUntil` promises so a test can wait for background work to finish. */
export function createBackgroundContext(): { waitUntil(promise: Promise<unknown>): void; flush(): Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil(promise) {
      pending.push(Promise.resolve(promise));
    },
    async flush() {
      await Promise.allSettled(pending.splice(0));
    },
  };
}
