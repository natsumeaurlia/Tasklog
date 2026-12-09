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
  likeWithD1Limit(sqlite);
  return { DB: sqliteAsD1(sqlite), sqlite };
}

/** D1 refuses a LIKE pattern over 50 bytes, which local SQLite takes. */
const D1_MAX_LIKE_PATTERN_BYTES = 50;

/** Replaces `LIKE` with SQLite's own rules (ASCII-only case folding, `%`, `_`, ESCAPE) plus D1's limit on the pattern. */
function likeWithD1Limit(sqlite: DatabaseSync): void {
  const fold = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const literal = (ch: string) => ch.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  sqlite.function('like', { deterministic: true, varargs: true }, (...args: unknown[]) => {
    const [pattern, value, escape] = args;
    if (pattern === null || value === null) return null;
    const text = String(pattern);
    if (Buffer.byteLength(text) > D1_MAX_LIKE_PATTERN_BYTES) throw new Error('D1_ERROR: LIKE or GLOB pattern too complex');
    let source = '';
    const chars = Array.from(fold(text));
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (escape !== undefined && escape !== null && ch === fold(String(escape))) source += literal(chars[++i] ?? '');
      else if (ch === '%') source += '[\\s\\S]*';
      else if (ch === '_') source += '[\\s\\S]';
      else source += literal(ch);
    }
    return new RegExp(`^${source}$`, 'u').test(fold(String(value))) ? 1 : 0;
  });
}

/** The API key the demo seed gave a user, by handle. */
export function seededApiKey(sqlite: DatabaseSync, handle: string): string {
  const row = sqlite.prepare('SELECT k.api_key FROM api_keys k JOIN users u ON u.id = k.user_id WHERE u.user_id = ?').get(handle);
  return (row as { api_key: string }).api_key;
}

// The shim's statement methods read only their closure, never `this`.
type Statement = {
  bind(this: void, ...params: unknown[]): Statement;
  first(this: void, ...args: unknown[]): Promise<unknown>;
  all(this: void): Promise<unknown>;
  run(this: void): Promise<unknown>;
};

/** Runs `act` before the first query or batch whose SQL matches `pattern`, and lets the rest through. */
function interceptNext(DB: D1Database, pattern: RegExp, act: () => Promise<void>): void {
  const db = DB as unknown as { prepare(this: void, sql: string): Statement; batch(this: void, statements: Statement[]): Promise<unknown> };
  const sqlOf = new WeakMap<object, string>();
  let armed = true;
  const before = async (sql: string[]) => {
    if (!armed || !sql.some((text) => pattern.test(text))) return;
    armed = false;
    await act();
  };
  const tag = (stmt: Statement, sql: string): Statement => {
    sqlOf.set(stmt, sql);
    const { bind, first, all, run } = stmt;
    stmt.bind = (...params) => tag(bind(...params), sql);
    stmt.first = async (...args) => (await before([sql]), first(...args));
    stmt.all = async () => (await before([sql]), all());
    stmt.run = async () => (await before([sql]), run());
    return stmt;
  };
  const { prepare, batch } = db;
  db.prepare = (sql) => tag(prepare(sql), sql);
  db.batch = async (statements) => {
    await before(statements.map((stmt) => sqlOf.get(stmt) ?? ''));
    return batch(statements);
  };
}

/**
 * Holds the first query or batch whose SQL matches `pattern` until `release()`, so a test can run another request
 * between one request's reads and its write. `parked` resolves once that query is waiting.
 */
export function holdNextWrite(DB: D1Database, pattern: RegExp): { parked: Promise<void>; release(): void } {
  let release = () => {};
  let markParked = () => {};
  const parked = new Promise<void>((resolve) => (markParked = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  interceptNext(DB, pattern, async () => {
    markParked();
    await gate;
  });
  return { parked, release: () => release() };
}

/** Fails the first query or batch whose SQL matches `pattern`, as D1 does when a statement fails. */
export function failNextQuery(DB: D1Database, pattern: RegExp): void {
  interceptNext(DB, pattern, () => Promise.reject(new Error('D1_ERROR: injected failure')));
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

type MemoryValue = ArrayBuffer | ArrayBufferView | string | ReadableStream<Uint8Array>;

function toBytes(value: Exclude<MemoryValue, ReadableStream>): Uint8Array {
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/** The bytes of a value R2 takes, reading a stream to its end as R2 does. */
async function readValue(value: MemoryValue): Promise<Uint8Array> {
  if (!(value instanceof ReadableStream)) return toBytes(value).slice();
  return new Uint8Array(await new Response(value).arrayBuffer());
}

/**
 * An in-memory stand-in for the R2 bucket bound as `STORAGE`. `get` honors the `range`
 * option and every object reports its `size`, so routes that serve partial content see the
 * same slices R2 returns.
 */
/** The error R2 throws for a multipart upload it does not hold, aborted, completed or expired. */
const noSuchUpload = (action: string) =>
  Object.assign(new Error(`${action}: The specified multipart upload does not exist. (10024)`), { name: 'R2Error', code: 10024, action });

export function createMemoryBucket() {
  const objects = new Map<string, Uint8Array>();
  const meta = (key: string, size: number) => ({ key, size, httpMetadata: {}, writeHttpMetadata() {} });
  /** Multipart uploads in progress: the parts sent so far by number, under the upload id. */
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  let uploadCount = 0;
  const multipart = (key: string, uploadId: string) => ({
    key,
    uploadId,
    async uploadPart(partNumber: number, value: MemoryValue) {
      const upload = uploads.get(uploadId);
      if (!upload) throw noSuchUpload('uploadPart');
      upload.parts.set(partNumber, await readValue(value));
      return { partNumber, etag: `etag-${uploadId}-${partNumber}` };
    },
    async complete(parts: { partNumber: number; etag: string }[]) {
      const upload = uploads.get(uploadId);
      if (!upload) throw noSuchUpload('completeMultipartUpload');
      const chunks = parts.map((p) => {
        const chunk = upload.parts.get(p.partNumber);
        if (!chunk || p.etag !== `etag-${uploadId}-${p.partNumber}`) throw new Error(`Part ${p.partNumber} was not uploaded`);
        return chunk;
      });
      const data = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
      let offset = 0;
      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }
      objects.set(key, data);
      uploads.delete(uploadId);
      return meta(key, data.byteLength);
    },
    async abort() {
      uploads.delete(uploadId);
    },
  });
  return {
    objects,
    uploads,
    async put(key: string, value: MemoryValue) {
      const data = await readValue(value);
      objects.set(key, data);
      return meta(key, data.byteLength);
    },
    async createMultipartUpload(key: string) {
      const uploadId = `upload-${++uploadCount}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return multipart(key, uploadId);
    },
    resumeMultipartUpload(key: string, uploadId: string) {
      return multipart(key, uploadId);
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
