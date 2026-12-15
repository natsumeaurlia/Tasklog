import { esc, formatRelativeTimeJa, ICONS } from './api.ts';

export const DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_DEBOUNCE_MS = 400;
export const DRAFT_KEY_PREFIX = 'tasklog:draft:v1:';
const DEFAULT_DB_NAME = 'tasklog_drafts';
const DEFAULT_STORE_NAME = 'drafts';
const DB_VERSION = 1;

export interface DraftMeta {
  baseUpdatedAt?: string;
  baseVersion?: number;
}

export interface DraftRecord<T = Record<string, unknown>> {
  key: string;
  userId: string;
  scope: string;
  data: T;
  savedAt: number;
  baseUpdatedAt?: string;
  baseVersion?: number;
}

export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface VisibilityDocumentLike extends EventTargetLike {
  readonly visibilityState: string;
}

export interface DraftStatusTarget {
  innerHTML: string;
  readonly classList: { add(token: string): void; remove(token: string): void };
}

export interface DraftStoreOptions {
  indexedDB?: IDBFactory | null;
  localStorage?: StorageLike | null;
  now?: () => number;
  ttlMs?: number;
  dbName?: string;
  storeName?: string;
  onError?: (context: string, err: unknown) => void;
}

export interface DraftStore {
  save<T>(userId: string | number | null | undefined, scope: string, data: T, meta?: DraftMeta): Promise<DraftRecord<T> | null>;
  saveSyncFallback<T>(userId: string | number | null | undefined, scope: string, data: T, meta?: DraftMeta): DraftRecord<T> | null;
  load<T>(userId: string | number | null | undefined, scope: string): Promise<DraftRecord<T> | null>;
  clear(userId: string | number | null | undefined, scope: string): Promise<void>;
  pruneExpired(): Promise<number>;
}

function normalizeUserId(userId: string | number | null | undefined): string {
  if (userId === null || userId === undefined) return 'anon';
  const trimmed = String(userId).trim();
  return trimmed.length > 0 ? trimmed : 'anon';
}

export function buildDraftKey(userId: string | number | null | undefined, scope: string): string {
  return `${DRAFT_KEY_PREFIX}${normalizeUserId(userId)}:${scope}`;
}

function isValidDraftRecord(value: unknown): value is DraftRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.key === 'string' &&
    typeof rec.userId === 'string' &&
    typeof rec.scope === 'string' &&
    typeof rec.savedAt === 'number' &&
    Number.isFinite(rec.savedAt) &&
    rec.data !== null &&
    typeof rec.data === 'object'
  );
}

function defaultOnError(context: string, err: unknown): void {
  console.warn(`[tasklog:drafts] ${context}:`, err);
}

function resolveBrowserIndexedDB(onError: (context: string, err: unknown) => void): IDBFactory | null {
  try {
    const g: { indexedDB?: IDBFactory } = globalThis;
    return g.indexedDB ?? null;
  } catch (err) {
    onError('indexeddb-access', err);
    return null;
  }
}

function resolveBrowserLocalStorage(onError: (context: string, err: unknown) => void): StorageLike | null {
  try {
    const g = globalThis as { localStorage?: StorageLike };
    return g.localStorage ?? null;
  } catch (err) {
    onError('localstorage-access', err);
    return null;
  }
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function makeRecord<T>(
  userId: string | number | null | undefined,
  scope: string,
  data: T,
  nowMs: number,
  meta?: DraftMeta
): DraftRecord<T> {
  const uid = normalizeUserId(userId);
  const record: DraftRecord<T> = {
    key: buildDraftKey(uid, scope),
    userId: uid,
    scope,
    data,
    savedAt: nowMs,
  };
  if (meta?.baseUpdatedAt) record.baseUpdatedAt = meta.baseUpdatedAt;
  if (meta?.baseVersion !== undefined) record.baseVersion = meta.baseVersion;
  return record;
}

export function createDraftStore(options: DraftStoreOptions = {}): DraftStore {
  const onError = options.onError ?? defaultOnError;
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? DRAFT_TTL_MS;
  const dbName = options.dbName ?? DEFAULT_DB_NAME;
  const storeName = options.storeName ?? DEFAULT_STORE_NAME;
  const idbFactory = options.indexedDB !== undefined ? options.indexedDB : resolveBrowserIndexedDB(onError);
  const storage = options.localStorage !== undefined ? options.localStorage : resolveBrowserLocalStorage(onError);

  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let idbUnavailable = !idbFactory;

  function openDb(): Promise<IDBDatabase | null> {
    if (idbUnavailable || !idbFactory) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = idbFactory.open(dbName, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          onError('idb-open', req.error ?? new Error('Failed to open IndexedDB'));
          idbUnavailable = true;
          dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          onError('idb-blocked', new Error('IndexedDB open blocked'));
          dbPromise = null;
          resolve(null);
        };
      } catch (err) {
        onError('idb-open-throw', err);
        idbUnavailable = true;
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  function writeLocal<T>(record: DraftRecord<T>): boolean {
    if (!storage) return false;
    try {
      storage.setItem(record.key, JSON.stringify(record));
      return true;
    } catch (err) {
      onError('localstorage-write', err);
      return false;
    }
  }

  function removeLocal(key: string): void {
    if (!storage) return;
    try {
      storage.removeItem(key);
    } catch (err) {
      onError('localstorage-remove', err);
    }
  }

  function readLocal(key: string): DraftRecord | null {
    if (!storage) return null;
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch (err) {
      onError('localstorage-read', err);
      return null;
    }
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      onError('localstorage-corrupt-json', err);
      removeLocal(key);
      return null;
    }
    if (!isValidDraftRecord(parsed)) {
      onError('localstorage-invalid-record', new Error(`Invalid draft record at ${key}`));
      removeLocal(key);
      return null;
    }
    return parsed;
  }

  async function writeIdb<T>(record: DraftRecord<T>): Promise<boolean> {
    const db = await openDb();
    if (!db) return false;
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      await idbRequest(store.put(record));
      return true;
    } catch (err) {
      onError('idb-write', err);
      return false;
    }
  }

  async function readIdb(key: string): Promise<DraftRecord | null> {
    const db = await openDb();
    if (!db) return null;
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const result: unknown = await idbRequest(store.get(key));
      if (result === undefined || result === null) return null;
      if (!isValidDraftRecord(result)) {
        onError('idb-invalid-record', new Error(`Invalid draft record in IndexedDB at ${key}`));
        await deleteIdb(key);
        return null;
      }
      return result;
    } catch (err) {
      onError('idb-read', err);
      return null;
    }
  }

  async function deleteIdb(key: string): Promise<void> {
    const db = await openDb();
    if (!db) return;
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      await idbRequest(store.delete(key));
    } catch (err) {
      onError('idb-delete', err);
    }
  }

  function isExpired(record: DraftRecord, currentMs: number): boolean {
    return currentMs - record.savedAt > ttlMs;
  }

  async function save<T>(
    userId: string | number | null | undefined,
    scope: string,
    data: T,
    meta?: DraftMeta
  ): Promise<DraftRecord<T> | null> {
    const record = makeRecord(userId, scope, data, now(), meta);
    const savedToIdb = await writeIdb(record);
    if (savedToIdb) {
      // Clear any older localStorage mirror so IndexedDB stays authoritative.
      removeLocal(record.key);
      return record;
    }
    const savedToLocal = writeLocal(record);
    return savedToLocal ? record : null;
  }

  function saveSyncFallback<T>(
    userId: string | number | null | undefined,
    scope: string,
    data: T,
    meta?: DraftMeta
  ): DraftRecord<T> | null {
    const record = makeRecord(userId, scope, data, now(), meta);
    const saved = writeLocal(record);
    // Also fire an IndexedDB write opportunistically; localStorage covers abrupt tab unload synchronously.
    void writeIdb(record);
    return saved ? record : null;
  }

  async function load<T>(userId: string | number | null | undefined, scope: string): Promise<DraftRecord<T> | null> {
    const key = buildDraftKey(userId, scope);
    const currentMs = now();
    const [idbRec, localRec] = await Promise.all([readIdb(key), Promise.resolve(readLocal(key))]);

    const validIdb = idbRec && !isExpired(idbRec, currentMs) ? idbRec : null;
    const validLocal = localRec && !isExpired(localRec, currentMs) ? localRec : null;

    if (idbRec && !validIdb) await deleteIdb(key);
    if (localRec && !validLocal) removeLocal(key);

    if (!validIdb && !validLocal) return null;
    const chosen = validIdb && validLocal ? (validLocal.savedAt >= validIdb.savedAt ? validLocal : validIdb) : (validIdb ?? validLocal)!;
    return chosen as DraftRecord<T>;
  }

  async function clear(userId: string | number | null | undefined, scope: string): Promise<void> {
    const key = buildDraftKey(userId, scope);
    removeLocal(key);
    await deleteIdb(key);
  }

  async function pruneExpired(): Promise<number> {
    const currentMs = now();
    let pruned = 0;

    if (storage) {
      try {
        const keys: string[] = [];
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          if (k && k.startsWith(DRAFT_KEY_PREFIX)) keys.push(k);
        }
        for (const k of keys) {
          const rec = readLocal(k);
          if (!rec) {
            pruned++;
          } else if (isExpired(rec, currentMs)) {
            removeLocal(k);
            pruned++;
          }
        }
      } catch (err) {
        onError('localstorage-prune', err);
      }
    }

    const db = await openDb();
    if (db) {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const all: unknown[] = await idbRequest(store.getAll());
        for (const item of all) {
          if (!isValidDraftRecord(item)) continue;
          if (isExpired(item, currentMs)) {
            await idbRequest(store.delete(item.key));
            pruned++;
          }
        }
      } catch (err) {
        onError('idb-prune', err);
      }
    }

    return pruned;
  }

  return { save, saveSyncFallback, load, clear, pruneExpired };
}

export const draftStore = createDraftStore();

let pruneScheduled = false;
function scheduleInitialPrune(store: DraftStore): void {
  if (pruneScheduled || store !== draftStore) return;
  pruneScheduled = true;
  void store.pruneExpired();
}

export interface DraftSessionOptions<T> {
  userId: string | number | null | undefined;
  scope: string;
  getData: () => T;
  isDirty: (data: T) => boolean;
  getMeta?: () => DraftMeta;
  store?: DraftStore;
  debounceMs?: number;
  onSaved?: (record: DraftRecord<T>) => void;
  onCleared?: () => void;
  windowTarget?: EventTargetLike | null;
  documentTarget?: VisibilityDocumentLike | null;
}

export interface DraftSession {
  schedule(): void;
  flush(syncOnly?: boolean): Promise<void>;
  clear(): Promise<void>;
  dispose(): void;
}

export function createDraftSession<T>(options: DraftSessionOptions<T>): DraftSession {
  const store = options.store ?? draftStore;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const g = globalThis as { window?: EventTargetLike; document?: VisibilityDocumentLike };
  const win = options.windowTarget !== undefined ? options.windowTarget : (g.window ?? null);
  const doc = options.documentTarget !== undefined ? options.documentTarget : (g.document ?? null);

  scheduleInitialPrune(store);

  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const isDisposed = () => disposed;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  async function flush(syncOnly = false): Promise<void> {
    if (isDisposed()) return;
    cancelTimer();
    const data = options.getData();
    if (!options.isDirty(data)) {
      await store.clear(options.userId, options.scope);
      if (!isDisposed()) options.onCleared?.();
      return;
    }
    const meta = options.getMeta?.();
    if (syncOnly) {
      const rec = store.saveSyncFallback(options.userId, options.scope, data, meta);
      if (rec) options.onSaved?.(rec);
      return;
    }
    const rec = await store.save(options.userId, options.scope, data, meta);
    if (rec && !isDisposed()) options.onSaved?.(rec);
  }

  function schedule(): void {
    if (disposed) return;
    cancelTimer();
    timer = setTimeout(() => {
      timer = null;
      void flush(false);
    }, debounceMs);
  }

  async function clear(): Promise<void> {
    cancelTimer();
    await store.clear(options.userId, options.scope);
    options.onCleared?.();
  }

  const onBeforeUnload = () => {
    void flush(true);
  };
  const onVisibilityChange = () => {
    if (doc?.visibilityState === 'hidden') {
      void flush(true);
    }
  };
  const onNavigate = () => {
    void flush(true);
    dispose();
  };

  if (win) {
    win.addEventListener('beforeunload', onBeforeUnload);
    win.addEventListener('tasklog:navigate', onNavigate);
    win.addEventListener('popstate', onNavigate);
  }
  if (doc) {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    cancelTimer();
    if (win) {
      win.removeEventListener('beforeunload', onBeforeUnload);
      win.removeEventListener('tasklog:navigate', onNavigate);
      win.removeEventListener('popstate', onNavigate);
    }
    if (doc) {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
  }

  return { schedule, flush, clear, dispose };
}

export function draftBannerHtml(opts: { savedAt?: number; serverChanged?: boolean; discardBtnId: string }): string {
  const timeText = opts.savedAt ? ` (${esc(formatRelativeTimeJa(new Date(opts.savedAt).toISOString()))})` : '';
  const staleNote = opts.serverChanged ? ' サーバー上で新しい更新があります。' : '';
  return `
    <div class="draft-restored-banner" role="status">
      <div class="draft-restored-text">
        <span class="draft-restored-icon">${ICONS.clock}</span>
        <span>下書きを復元しました${timeText}${esc(staleNote)}</span>
      </div>
      <button type="button" class="btn btn-xs" id="${esc(opts.discardBtnId)}">破棄して最新に戻す</button>
    </div>
  `;
}

export function draftStatusHtml(id: string): string {
  return `<span class="draft-status-indicator" id="${esc(id)}" role="status" aria-live="polite"></span>`;
}

export function setDraftStatus(el: DraftStatusTarget | null, status: 'idle' | 'saved'): void {
  if (!el) return;
  if (status === 'saved') {
    el.innerHTML = `${ICONS.check} <span>下書き保存済み</span>`;
    el.classList.add('is-visible');
  } else {
    el.innerHTML = '';
    el.classList.remove('is-visible');
  }
}
