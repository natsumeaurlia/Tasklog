import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { IDBFactory as TestIDBFactory } from 'fake-indexeddb';
import { buildDraftKey, createDraftSession, createDraftStore, DRAFT_TTL_MS, type StorageLike } from '../../../src/drafts.ts';
import { diffLines, isConflictError } from '../../../src/conflict-modal.ts';

function createMemoryStorage(opts: { failSet?: boolean; failGet?: boolean } = {}): StorageLike & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    get length() {
      return raw.size;
    },
    key(index: number) {
      return [...raw.keys()][index] ?? null;
    },
    getItem(key: string) {
      if (opts.failGet) throw new Error('Storage read blocked');
      return raw.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (opts.failSet) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      raw.set(key, value);
    },
    removeItem(key: string) {
      raw.delete(key);
    },
  };
}

function resultOf<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDraftDb(factory: IDBFactory, options: { version?: number; uniqueUser?: string } = {}) {
  const request = factory.open('tasklog_drafts', options.version ?? 1);
  request.onupgradeneeded = () => {
    const store = request.result.createObjectStore('drafts', { keyPath: 'key' });
    if (options.uniqueUser) {
      store.createIndex('byUser', 'userId', { unique: true });
      store.put({ key: 'other', userId: options.uniqueUser });
    }
  };
  return resultOf(request);
}

async function draftKeys(factory: IDBFactory) {
  const db = await openDraftDb(factory);
  const keys = resultOf(db.transaction('drafts').objectStore('drafts').getAllKeys());
  db.close();
  return keys;
}

describe('draft store persistence', () => {
  it('saves, loads, isolates by userId and scope, and clears drafts in IndexedDB', async () => {
    const idb = new TestIDBFactory();
    const local = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const errors: string[] = [];

    const store = createDraftStore({
      indexedDB: idb,
      localStorage: local,
      now: () => clock,
      onError: (ctx) => errors.push(ctx),
    });

    const saved = await store.save(
      1,
      'issue-edit:TASK-1',
      { summary: '下書き件名', description: '本文テキスト' },
      { baseUpdatedAt: '2026-12-08 08:00:00' }
    );
    assert.ok(saved);
    assert.equal(saved.key, buildDraftKey(1, 'issue-edit:TASK-1'));
    assert.deepEqual(await draftKeys(idb), [saved.key]);
    assert.equal(local.raw.size, 0);

    const loaded = await store.load(1, 'issue-edit:TASK-1');
    assert.ok(loaded);
    assert.deepEqual(loaded.data, { summary: '下書き件名', description: '本文テキスト' });
    assert.equal(loaded.baseUpdatedAt, '2026-12-08 08:00:00');

    // Different user or scope cannot read user 1's draft.
    assert.equal(await store.load(2, 'issue-edit:TASK-1'), null);
    assert.equal(await store.load(1, 'issue-comment:TASK-1'), null);

    // Sync fallback writes a newer draft to localStorage, and load() returns the fresher one.
    clock += 500;
    store.saveSyncFallback(1, 'issue-edit:TASK-1', { summary: '終了直前の編集', description: '最新本文' });
    const latest = await store.load<{ summary: string }>(1, 'issue-edit:TASK-1');
    assert.equal(latest?.data.summary, '終了直前の編集');

    await store.clear(1, 'issue-edit:TASK-1');
    assert.equal(await store.load(1, 'issue-edit:TASK-1'), null);
    assert.deepEqual(await draftKeys(idb), []);
    assert.equal(local.raw.size, 0);
    assert.deepEqual(errors, []);
  });

  it('falls back to localStorage when a newer IndexedDB version prevents opening', async () => {
    const failingIdb = new TestIDBFactory();
    (await openDraftDb(failingIdb, { version: 2 })).close();
    const local = createMemoryStorage();
    const errors: string[] = [];

    const store = createDraftStore({
      indexedDB: failingIdb,
      localStorage: local,
      onError: (ctx) => errors.push(ctx),
    });

    const saved = await store.save('u1', 'wiki-edit:42', { name: '設計', content: '# 見出し' }, { baseVersion: 3 });
    assert.ok(saved);
    assert.equal(local.raw.size, 1);
    assert.ok(errors.includes('idb-open'));

    const loaded = await store.load('u1', 'wiki-edit:42');
    assert.ok(loaded);
    assert.deepEqual(loaded.data, { name: '設計', content: '# 見出し' });
    assert.equal(loaded.baseVersion, 3);
  });

  it('falls back to localStorage when IndexedDB rejects a write', async () => {
    const idb = new TestIDBFactory();
    (await openDraftDb(idb, { uniqueUser: 'u2' })).close();
    const local = createMemoryStorage();
    const errors: string[] = [];
    const store = createDraftStore({
      indexedDB: idb,
      localStorage: local,
      onError: (ctx) => errors.push(ctx),
    });

    const saved = await store.save('u2', 'doc-edit:7', { title: '仕様書', content: 'メモ' });
    assert.ok(saved);
    assert.ok(errors.includes('idb-write'));
    assert.equal(local.raw.size, 1);
    assert.equal((await store.load<{ title: string }>('u2', 'doc-edit:7'))?.data.title, '仕様書');
  });

  it('degrades to safe no-op and logs errors when storage is unavailable or quota is exceeded', async () => {
    const quotaStorage = createMemoryStorage({ failSet: true });
    const errors: string[] = [];
    const store = createDraftStore({
      indexedDB: null,
      localStorage: quotaStorage,
      onError: (ctx) => errors.push(ctx),
    });

    const saved = await store.save(1, 'issue-new:TASK', { summary: '保存不可テスト' });
    assert.equal(saved, null);
    assert.ok(errors.includes('localstorage-write'));
    assert.equal(await store.load(1, 'issue-new:TASK'), null);
    await store.clear(1, 'issue-new:TASK');

    // Completely unavailable storage (both null) works as no-op without throwing.
    const noopStore = createDraftStore({ indexedDB: null, localStorage: null });
    assert.equal(await noopStore.save(1, 'issue-new:TASK', { summary: 'x' }), null);
    assert.equal(await noopStore.load(1, 'issue-new:TASK'), null);
    assert.equal(await noopStore.pruneExpired(), 0);
  });

  it('recovers cleanly from corrupt JSON or malformed records in storage', async () => {
    const local = createMemoryStorage();
    const idb = new TestIDBFactory();
    const errors: string[] = [];
    const store = createDraftStore({
      indexedDB: idb,
      localStorage: local,
      onError: (ctx) => errors.push(ctx),
    });

    const badJsonKey = buildDraftKey(1, 'issue-comment:TASK-9');
    local.raw.set(badJsonKey, '{not valid json!!!');
    assert.equal(await store.load(1, 'issue-comment:TASK-9'), null);
    assert.equal(local.raw.has(badJsonKey), false);
    assert.ok(errors.includes('localstorage-corrupt-json'));

    const badShapeKey = buildDraftKey(1, 'wiki-new:TASK');
    local.raw.set(badShapeKey, JSON.stringify({ key: badShapeKey, savedAt: 'not-a-number', data: null }));
    assert.equal(await store.load(1, 'wiki-new:TASK'), null);
    assert.equal(local.raw.has(badShapeKey), false);
    assert.ok(errors.includes('localstorage-invalid-record'));

    const badIdbKey = buildDraftKey(1, 'doc-edit:99');
    const db = await openDraftDb(idb);
    await resultOf(
      db.transaction('drafts', 'readwrite').objectStore('drafts').put({ key: badIdbKey, data: 'not-an-object', savedAt: NaN })
    );
    db.close();
    assert.deepEqual(await draftKeys(idb), [badIdbKey]);
    assert.equal(await store.load(1, 'doc-edit:99'), null);
    assert.deepEqual(await draftKeys(idb), []);
    assert.ok(errors.includes('idb-invalid-record'));
  });

  it('expires stale drafts after 14 days on load and via pruneExpired', async () => {
    const idb = new TestIDBFactory();
    const local = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const store = createDraftStore({
      indexedDB: idb,
      localStorage: local,
      now: () => clock,
      ttlMs: DRAFT_TTL_MS,
    });

    await store.save(1, 'issue-new:TASK', { summary: '古い下書き' });
    local.raw.set(
      buildDraftKey(1, 'doc-edit:3'),
      JSON.stringify({
        key: buildDraftKey(1, 'doc-edit:3'),
        userId: '1',
        scope: 'doc-edit:3',
        data: { title: '古いドキュメント' },
        savedAt: clock,
      })
    );
    local.raw.set('unrelated_key', 'keep-me');

    // Just before 14 days: still valid.
    clock += DRAFT_TTL_MS - 1000;
    assert.equal((await store.load<{ summary: string }>(1, 'issue-new:TASK'))?.data.summary, '古い下書き');

    // Save a fresh draft before advancing past 14 days for the old ones.
    await store.save(1, 'wiki-new:TASK', { name: '新しい下書き' });

    // Cross the 14-day TTL boundary for the first two drafts.
    clock += 2000;
    assert.equal(await store.load(1, 'issue-new:TASK'), null);
    assert.deepEqual(await draftKeys(idb), [buildDraftKey(1, 'wiki-new:TASK')]);

    const pruned = await store.pruneExpired();
    assert.equal(pruned, 1);
    assert.equal(local.raw.has(buildDraftKey(1, 'doc-edit:3')), false);
    assert.equal(local.raw.get('unrelated_key'), 'keep-me');
    assert.equal((await store.load<{ name: string }>(1, 'wiki-new:TASK'))?.data.name, '新しい下書き');
  });
});

describe('draft auto-save session', () => {
  it('debounces saves, flushes on beforeunload and hidden visibilitychange, clears when clean, and disposes listeners', async () => {
    const local = createMemoryStorage();
    const store = createDraftStore({ indexedDB: null, localStorage: local });
    const loadContent = async () => (await store.load<{ content: string }>(5, 'issue-comment:TASK-2'))?.data.content;
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });

    let value = '';
    let savedCalls = 0;
    let clearedCalls = 0;

    const session = createDraftSession({
      userId: 5,
      scope: 'issue-comment:TASK-2',
      store,
      debounceMs: 25,
      getData: () => ({ content: value }),
      isDirty: (d) => d.content.trim().length > 0,
      onSaved: () => {
        savedCalls++;
      },
      onCleared: () => {
        clearedCalls++;
      },
      windowTarget: win,
      documentTarget: doc,
    });

    assert.equal(getEventListeners(win, 'beforeunload').length, 1);
    assert.equal(getEventListeners(doc, 'visibilitychange').length, 1);

    // Rapid typing coalesces into one debounced save.
    value = '一文字';
    session.schedule();
    value = '下書きのテスト';
    session.schedule();
    assert.equal(savedCalls, 0);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(savedCalls, 1);
    assert.equal(await loadContent(), '下書きのテスト');

    // visibilitychange to visible does not flush, hidden flushes immediately.
    value = 'タブ切替前のテキスト';
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(savedCalls, 1);

    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(savedCalls, 2);
    assert.equal(await loadContent(), 'タブ切替前のテキスト');

    // beforeunload flushes synchronously.
    value = '閉じる直前のテキスト';
    win.dispatchEvent(new Event('beforeunload'));
    assert.equal(savedCalls, 3);
    assert.equal(await loadContent(), '閉じる直前のテキスト');

    // Clearing text removes draft on flush.
    value = '   ';
    await session.flush();
    assert.equal(clearedCalls, 1);
    assert.equal(await store.load(5, 'issue-comment:TASK-2'), null);

    session.dispose();
    assert.equal(getEventListeners(win, 'beforeunload').length, 0);
    assert.equal(getEventListeners(doc, 'visibilitychange').length, 0);
  });
});

describe('conflict detection and diff helpers', () => {
  it('identifies structured 409 CONFLICT errors distinctly from other errors', () => {
    const conflictErr = Object.assign(new Error('conflict'), {
      status: 409,
      code: 'CONFLICT',
      current: { id: 1, updated_at: '2026-12-08 08:10:00' },
    });
    assert.equal(isConflictError(conflictErr), true);

    const dupNameErr = Object.assign(new Error('duplicate name'), {
      status: 409,
      code: 'ERROR',
    });
    assert.equal(isConflictError(dupNameErr), false);

    const badReqErr = Object.assign(new Error('bad request'), {
      status: 400,
      code: 'CONFLICT',
      current: { id: 1 },
    });
    assert.equal(isConflictError(badReqErr), false);
    assert.equal(isConflictError('not an error'), false);
  });

  it('aligns identical and changed lines side-by-side', () => {
    const rows = diffLines('line 1\nlocal line\nline 3', 'line 1\nserver line\nserver extra\nline 3');
    assert.deepEqual(rows[0], { localText: 'line 1', serverText: 'line 1', localKind: 'same', serverKind: 'same' });
    assert.deepEqual(rows[1], { localText: 'local line', serverText: 'server line', localKind: 'changed', serverKind: 'changed' });
    assert.deepEqual(rows[2], { localText: null, serverText: 'server extra', localKind: 'empty', serverKind: 'changed' });
    assert.deepEqual(rows[3], { localText: 'line 3', serverText: 'line 3', localKind: 'same', serverKind: 'same' });
  });
});
