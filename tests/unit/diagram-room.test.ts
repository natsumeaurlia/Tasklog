import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, it } from 'bun:test';
import * as Y from 'yjs';
import { forbidden } from '../../server/diagrams/errors.ts';
import { RoomLog, InvalidOperation, type RoomCommit, type RoomIO } from '../../server/diagrams/room-log.ts';
import { hasDiagramRooms, openRoom, withRoomPaused } from '../../server/diagrams/realtime.ts';
import {
  OP_LIMIT,
  REMOTE,
  SYNC,
  UPDATE,
  LOCAL,
  newRoomDocument,
  readRoomScene,
  writeRoomScene,
  stageRoomUpdate,
  packFrame,
  unpackFrame,
  type RoomBytes,
} from '../../spec/diagrams/collaboration.ts';
import type { Scene } from '../../spec/diagrams/scene.ts';

function initial(): Scene {
  return { schema: 1, pages: [{ id: 'p_1', name: '受付', elements: [{ id: 'e_1', kind: 'rect', box: [0, 0, 160, 80], text: '申込' }] }] };
}
function clone(source: Y.Doc) {
  const doc = newRoomDocument();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), REMOTE);
  return doc;
}

function change(doc: Y.Doc, modify: (scene: Scene) => void) {
  const scene = readRoomScene(doc);
  modify(scene);
  let update: RoomBytes | undefined;
  doc.once('update', (bytes: Uint8Array) => {
    update = Uint8Array.from(bytes);
  });
  writeRoomScene(doc, scene);
  assert.ok(update);
  return update;
}
function rename(doc: Y.Doc, name: string) {
  return change(doc, (scene) => {
    scene.pages[0].name = name;
  });
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const files = new Map<string, RoomBytes>();
  const commits = new Map<string, RoomCommit>();
  const revoked = new Set<number>();
  let failedD1 = false;
  let failSync = false;
  let alarm: number | null = null;
  const storage = {
    sql: {
      exec(query: string, ...args: SQLInputValue[]) {
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
      },
    },
    transactionSync<T>(fn: () => T): T {
      sqlite.exec('BEGIN');
      try {
        const value = fn();
        sqlite.exec('COMMIT');
        return value;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async sync() {
      if (failSync) {
        failSync = false;
        throw new Error('sync interrupted');
      }
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(at: number) {
      alarm = at;
    },
    async deleteAlarm() {
      alarm = null;
    },
  } as unknown as DurableObjectStorage;
  const io: RoomIO = {
    async readSource() {
      return initial();
    },
    async writeBinary(key, data) {
      files.set(key, data.slice());
    },
    async readBinary(key) {
      return files.get(key)!.slice();
    },
    async commit(input) {
      const previous = commits.get(input.requestId);
      if (previous) assert.deepEqual(input, previous);
      else if (revoked.has(input.actor)) return forbidden();
      else commits.set(input.requestId, input);
      if (failedD1) {
        failedD1 = false;
        throw new Error('D1 response lost');
      }
      return { rev: input.baseRev + 1 };
    },
  };
  return {
    sqlite,
    files,
    commits,
    revoked,
    alarm: () => alarm,
    wake: () => new RoomLog(storage, io),
    loseSync: () => {
      failSync = true;
    },
    loseD1: () => {
      failedD1 = true;
    },
  };
}

function replica(log: RoomLog) {
  const doc = newRoomDocument();
  Y.applyUpdate(doc, log.sync(Uint8Array.from(Y.encodeStateVector(doc))), REMOTE);
  return doc;
}
const validate = async () => {};

describe('diagram room model', () => {
  it('merges independent keys and Y.Text edits; undo only changes local edits', () => {
    const first = newRoomDocument(initial());
    const second = clone(first);
    const history = new Y.UndoManager(first.getMap('pages'), { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
    const left = change(first, (scene) => {
      const item = scene.pages[0].elements[0];
      if (item.kind === 'rect') {
        item.box = [12, 18, 160, 80];
        item.style = { fill: '#abcdef' };
        item.text = '新規申込';
      }
    });
    const right = change(second, (scene) => {
      const item = scene.pages[0].elements[0];
      if (item.kind === 'rect') {
        item.style = { stroke: '#123456' };
        item.text = '申込確認';
      }
    });
    Y.applyUpdate(first, right, REMOTE);
    Y.applyUpdate(second, left, REMOTE);
    assert.deepEqual(readRoomScene(first), readRoomScene(second));
    assert.deepEqual(readRoomScene(first).pages[0].elements[0], {
      id: 'e_1',
      kind: 'rect',
      box: [12, 18, 160, 80],
      style: { fill: '#abcdef', stroke: '#123456' },
      text: '新規申込確認',
    });
    history.undo();
    assert.deepEqual(readRoomScene(first).pages[0].elements[0], {
      id: 'e_1',
      kind: 'rect',
      box: [0, 0, 160, 80],
      style: { stroke: '#123456' },
      text: '申込確認',
    });
    history.redo();
    assert.deepEqual(readRoomScene(first), readRoomScene(second));
  });
  it('does not resurrect deleted elements on concurrent movement', () => {
    const first = newRoomDocument(initial());
    const second = clone(first);
    const remove = change(first, (scene) => {
      scene.pages[0].elements = [];
    });
    const move = change(second, (scene) => {
      const item = scene.pages[0].elements[0];
      if (item.kind === 'rect') item.box = [1, 1, 160, 80];
    });
    Y.applyUpdate(first, move);
    Y.applyUpdate(second, remove);
    assert.deepEqual(readRoomScene(first).pages[0].elements, []);
    assert.deepEqual(readRoomScene(first), readRoomScene(second));
  });
  it('converges with 20 simultaneous editors and deterministic ordering ties', () => {
    const original = newRoomDocument(initial());
    const editors = Array.from({ length: 20 }, () => clone(original));
    const changes = editors.map((editor, i) =>
      change(editor, (scene) => {
        scene.pages[0].elements.push({ kind: 'note', id: 'e_note_' + i, box: [i * 25, 0, 20, 20], text: String(i) });
      })
    );
    for (const [i, doc] of editors.entries()) {
      for (let j = 0; j < changes.length; j++) Y.applyUpdate(doc, changes[(i + j) % changes.length], REMOTE);
      assert.equal(readRoomScene(doc).pages[0].elements.length, 21);
      assert.deepEqual(readRoomScene(doc), readRoomScene(editors[0]));
    }
  });
  it('validates binary framing, payload limits and the entire resulting scene', () => {
    const doc = newRoomDocument(initial());
    const header = { epoch: 2, seq: 1, opId: crypto.randomUUID() };
    const bytes = rename(clone(doc), 'ページ');
    const packet = packFrame(UPDATE, header, bytes);
    assert.equal(new DataView(packet).getUint32(1, false), new TextEncoder().encode(JSON.stringify(header)).length);
    assert.deepEqual(unpackFrame(packet, true), { kind: UPDATE, header, bytes });
    assert.throws(() => unpackFrame(packet.slice(0, 4), true));
    assert.throws(() => packFrame(UPDATE, header, new Uint8Array(OP_LIMIT + 1)));
    assert.throws(() => unpackFrame(packFrame(SYNC, header, new Uint8Array(OP_LIMIT + 1)), true));
    const incomplete = clone(doc);
    const before = Y.encodeStateVector(incomplete);
    incomplete.getMap('pages').delete('p_1');
    assert.throws(() => stageRoomUpdate(doc, Uint8Array.from(Y.encodeStateAsUpdate(incomplete, before))));
    assert.deepEqual(readRoomScene(doc), initial());
  });
});

describe('diagram room SQLite journal', () => {
  it('persists before ack, deduplicates a retry after wake, and restores binary identities after compaction', async () => {
    const store = fixture();
    let log = store.wake();
    await log.load('d_a', 1, 0);
    const editor = replica(log);
    const first = rename(editor, '更新');
    const op = crypto.randomUUID();
    assert.deepEqual(await log.accept(1, op, 1, first, validate), { seq: 1, duplicate: false });
    assert.ok(store.alarm());
    log = store.wake();
    await log.load('d_a', 1, 0);
    assert.deepEqual(await log.accept(1, op, 1, first, validate), { seq: 1, duplicate: true });
    const second = rename(editor, '次の編集');
    await assert.rejects(log.accept(1, op, 1, second, validate), InvalidOperation);
    assert.equal(readRoomScene(replica(log)).pages[0].name, '更新');
    store.loseD1();
    await assert.rejects(log.checkpoint(1), /D1 response lost/);
    assert.equal(store.sqlite.prepare('SELECT seq FROM updates').get()?.seq, 1);
    log = store.wake();
    await log.load('d_a', 1, 1);
    assert.deepEqual(await log.checkpoint(1), { rev: 1, throughSeq: 1 });
    assert.equal(store.commits.size, 1);
    assert.equal(store.sqlite.prepare('SELECT seq FROM updates').all().length, 0);
    assert.equal(store.alarm(), null);
    log = store.wake();
    await log.load('d_a', 1, 1);
    assert.equal((await log.accept(1, op, 1, first, validate)).seq, 1);
    assert.equal((await log.accept(1, crypto.randomUUID(), 1, second, validate)).seq, 2);
    assert.deepEqual(readRoomScene(replica(log)), readRoomScene(editor));
    store.sqlite.close();
  });
  it('does not expose a rejected or failed write, and resolves ambiguous sync outcomes on retry', async () => {
    const store = fixture();
    const log = store.wake();
    await log.load('d_a', 1, 0);
    const bytes = rename(replica(log), '新規');
    const op = crypto.randomUUID();
    await assert.rejects(
      log.accept(1, op, 1, bytes, async () => {
        throw new Error('permission changed');
      }),
      /permission changed/
    );
    assert.equal(log.seq, 0);
    assert.deepEqual(readRoomScene(replica(log)), initial());
    store.sqlite.exec("CREATE TRIGGER fail_write BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'receipt error'); END");
    await assert.rejects(log.accept(1, op, 1, bytes, validate), /receipt error/);
    assert.equal(store.sqlite.prepare('SELECT seq FROM updates').all().length, 0);
    store.sqlite.exec('DROP TRIGGER fail_write');
    await log.load('d_a', 1, 0);
    store.loseSync();
    await assert.rejects(log.accept(1, op, 1, bytes, validate), /sync interrupted/);
    await log.load('d_a', 1, 0);
    assert.deepEqual(await log.accept(1, op, 1, bytes, validate), { seq: 1, duplicate: true });
    store.sqlite.close();
  });
  it('keeps acknowledged work when its editor loses access before the checkpoint', async () => {
    const store = fixture();
    let log = store.wake();
    await log.load('d_a', 1, 0);
    const editor = replica(log);
    const first = change(editor, (scene) => {
      scene.pages[0].elements.push({ id: 'e_2', kind: 'note', box: [180, 0, 100, 100], text: '承認済' });
    });
    await log.accept(1, crypto.randomUUID(), 1, first, validate);
    store.revoked.add(1);
    await assert.rejects(log.checkpoint(1));
    assert.equal(store.commits.size, 0);
    log = store.wake();
    await log.load('d_a', 1, 0);
    assert.equal(log.dirty, 1);
    await log.accept(2, crypto.randomUUID(), 1, rename(editor, '引継ぎ'), validate);
    assert.deepEqual(await log.checkpoint(2), { rev: 1, throughSeq: 2 });
    const commit = store.commits.values().next().value;
    assert.equal(commit?.actor, 2);
    assert.equal(commit.scene.pages[0].name, '引継ぎ');
    assert.deepEqual(
      commit.scene.pages[0].elements.map((item) => item.id),
      ['e_1', 'e_2']
    );
    store.sqlite.close();
  });
  it('requests an automatic checkpoint at exactly 100 accepted edits independently of wall time', async () => {
    const store = fixture();
    const log = store.wake();
    await log.load('d_a', 1, 0);
    const doc = replica(log);
    for (let i = 1; i <= 100; i++) {
      await log.accept(1, crypto.randomUUID(), 1, rename(doc, String(i)), validate);
      assert.equal(log.autoCheckpointDue, i === 100);
    }
    assert.deepEqual(await log.checkpoint(1), { rev: 1, throughSeq: 100 });
    assert.equal(log.autoCheckpointDue, false);
    store.sqlite.close();
  });
  it('recovers the first manual save with no pending edits before validating a new operation', async () => {
    const store = fixture();
    let log = store.wake();
    await log.load('d_a', 1, 0);
    store.loseD1();
    const id = crypto.randomUUID();
    await assert.rejects(log.checkpoint(1, id, 'manual'), /D1 response lost/);
    assert.ok(store.alarm());
    log = store.wake();
    await log.load('d_a', 1, 1);
    assert.equal(log.lastActor, undefined);
    assert.equal(log.pendingActor, 1);
    const recovered: number[] = [];
    await assert.rejects(
      log.accept(
        2,
        crypto.randomUUID(),
        1,
        rename(replica(log), '未確定'),
        async () => {
          throw new Error('rejected');
        },
        async (c) => {
          recovered.push(c.rev);
        }
      ),
      /rejected/
    );
    assert.deepEqual(recovered, [1]);
    assert.deepEqual([...store.commits.keys()], [id]);
    assert.equal(log.pendingActor, undefined);
    store.sqlite.close();
  });
  it('drains the old epoch before restoring and freezes writes even across hibernation', async () => {
    const store = fixture();
    let log = store.wake();
    await log.load('d_a', 1, 0);
    const editor = replica(log);
    await log.accept(1, crypto.randomUUID(), 1, rename(editor, '履歴に残す'), validate);
    await assert.rejects(log.checkpoint(1, crypto.randomUUID(), 'manual', 2), InvalidOperation);
    const requestId = crypto.randomUUID();
    const paused = await log.pause(1, requestId);
    assert.ok(paused && paused.expiresAt > Date.now() / 1000);
    assert.equal(paused.rev, 1);
    assert.equal(paused.throughSeq, 1);
    assert.equal(await log.pause(2, crypto.randomUUID()), null);
    const old = rename(editor, '遅延');
    log = store.wake();
    await log.load('d_a', 1, 1);
    await assert.rejects(log.accept(1, crypto.randomUUID(), 1, old, validate), InvalidOperation);
    store.sqlite.exec('UPDATE room_pauses SET expires=0');
    assert.equal(log.paused, false);
    const next = crypto.randomUUID();
    assert.ok(await log.pause(2, next));
    await log.release(1, 1, requestId);
    assert.equal(log.paused, true);
    await log.release(1, 2, next);
    await log.load('d_a', 2, 2);
    await assert.rejects(log.accept(1, crypto.randomUUID(), 1, old, validate), InvalidOperation);
    assert.equal(store.commits.values().next().value?.scene.pages[0].name, '履歴に残す');
    assert.deepEqual(readRoomScene(replica(log)), initial());
    store.sqlite.close();
  });
});

it('keeps rooms opt-in and forwards only server-issued identity after origin validation', async () => {
  const calls: string[] = [];
  const env = {
    DIAGRAMS_REALTIME: '1',
    DIAGRAM_ROOMS: {
      idFromName: (id: string) => id,
      get: (id: string) => ({
        async fetch(url: string, init: RequestInit) {
          assert.equal(id, 'd_a');
          calls.push(new URL(url).pathname);
          if (new URL(url).pathname === '/connect') {
            assert.ok(init.headers);
            const headers = new Headers(init.headers);
            assert.equal(JSON.parse(headers.get('X-Diagram-Room')!).actor, 7);
            assert.equal(headers.get('Cookie'), null);
          }
          return Response.json({ rev: 4, throughSeq: 9 });
        },
      }),
    },
  };
  assert.equal(hasDiagramRooms({}), false);
  assert.equal(hasDiagramRooms({ DIAGRAMS_REALTIME: '1' }), false);
  assert.ok(hasDiagramRooms(env));
  const request = new Request('https://tasklog.test/api/diagrams/d_a/room', { headers: { Upgrade: 'websocket' } });
  assert.equal((await openRoom(env, request, 'd_a', 7, 123, 2)).status, 403);
  request.headers.set('Origin', 'https://tasklog.test');
  await openRoom(env, request, 'd_a', 7, 123, 2);
  await assert.rejects(
    withRoomPaused(env, 'd_a', 7, 2, async (result) => {
      assert.equal(result.throughSeq, 9);
      throw new Error('compare-and-swap lost');
    }),
    /compare-and-swap lost/
  );
  assert.deepEqual(calls, ['/connect', '/pause', '/release']);
});

it('releases an uncertain pause using the same identity, and retries release without losing the original result', async () => {
  const requests: { path: string; key: string }[] = [];
  const id = crypto.randomUUID();
  let lost = true;
  const env = {
    DIAGRAMS_REALTIME: '1',
    DIAGRAM_ROOMS: {
      idFromName: (s: string) => s,
      get: () => ({
        async fetch(url: string, init: RequestInit) {
          const path = new URL(url).pathname;
          assert.ok(typeof init.body === 'string');
          requests.push({ path, key: JSON.parse(init.body).requestId });
          if (path === '/pause') {
            if (lost) throw new Error('lost pause');
            return Response.json({ rev: 4, throughSeq: 9 });
          }
          if (requests.length === 2) throw new Error('lost release');
          return new Response(null, { status: 204 });
        },
      }),
    },
  };
  await assert.rejects(
    withRoomPaused(env, 'd_a', 7, 2, async () => 0, id),
    /lost pause/
  );
  assert.deepEqual(
    requests,
    ['/pause', '/release', '/release'].map((path) => ({ path, key: id }))
  );
  lost = false;
  assert.equal(await withRoomPaused(env, 'd_a', 7, 2, async (c) => c.rev, id), 4);
});
