import assert from 'node:assert/strict';
import { describe, it } from 'bun:test';
import * as Y from 'yjs';
import {
  SYNC,
  UPDATE,
  RETRY_WINDOW,
  newRoomDocument,
  readRoomScene,
  writeRoomScene,
  packFrame,
  unpackFrame,
  type RoomBytes,
} from '../../spec/diagrams/collaboration.ts';
import type { Scene } from '../../spec/diagrams/scene.ts';

// Keep the browser's DOM types in its own project, as in the other view tests.
const modulePath = '../../src/diagrams/sync.ts';
const { connectRoom } = await import(modulePath);

type Operation = { opId: string; bytes: RoomBytes; created: number };
class Box {
  pending: Operation[] = [];
  cached?: Scene;
  rescued?: { scene: Scene; updated: number };
  async isolate(ids: string[], draft: { scene: Scene; updated: number }) {
    this.pending = this.pending.filter((item) => !ids.includes(item.opId));
    this.rescued = draft;
    this.cached = undefined;
  }
  async recovery() {
    return this.rescued;
  }
  barrier = Promise.resolve();
  async list() {
    return this.pending.slice();
  }
  async save(operation: Operation, scene: Scene) {
    await this.barrier;
    this.cached = scene;
    this.pending.push(operation);
  }
  async remove(opId: string) {
    this.pending = this.pending.filter((item) => item.opId !== opId);
    if (!this.pending.length) this.cached = undefined;
  }
  async draft() {
    return this.cached ? { scene: this.cached, updated: Date.now() } : undefined;
  }
}

class Socket {
  sent: (string | ArrayBuffer)[] = [];
  readyState = 1;
  onopen!: () => void;
  onmessage!: (event: { data: string | ArrayBuffer }) => void;
  onclose!: (event: { code: number }) => void;
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose({ code });
  }
  receive(data: object) {
    this.onmessage({ data: data instanceof ArrayBuffer ? data : JSON.stringify(data) });
  }
  takeControl() {
    const raw = this.sent.shift();
    assert.equal(typeof raw, 'string');
    return JSON.parse(raw as string);
  }
  takeFrame() {
    const raw = this.sent.shift();
    assert.ok(raw instanceof ArrayBuffer);
    return unpackFrame(raw);
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const initial = (name = '原本'): Scene => ({ schema: 1, pages: [{ id: 'p_1', name, elements: [] }] });
async function client(outbox = new Box(), actor = 7) {
  const sockets: Socket[] = [];
  let resolveReconnect!: (ws: Socket) => void;
  const reconnect = new Promise<Socket>((resolve) => {
    resolveReconnect = resolve;
  });
  const status: string[] = [];
  const scenes: Scene[] = [];
  const recovery: Scene[] = [];
  const room = connectRoom(
    {
      diagramId: 'd_a',
      epoch: 1,
      userId: actor,
      onScene: (scene: Scene) => scenes.push(scene),
      onStatus: (next: string) => status.push(next),
      onRecovery: (scene: Scene) => recovery.push(scene),
    },
    {
      origin: 'https://tasklog.test',
      outbox,
      connect: () => {
        const ws = new Socket();
        sockets.push(ws);
        if (sockets.length === 2) resolveReconnect(ws);
        return ws;
      },
    }
  );
  await tick();
  const ws = sockets[0];
  ws.onopen();
  const hello = ws.takeControl();
  assert.equal(hello.type, 'hello');
  assert.equal(hello.lastSeq, 0);
  async function sync(server: Y.Doc, seq = 0, ws = sockets[0]) {
    ws.receive({ type: 'ready', epoch: 1, actor, permissions: { edit: true } });
    await tick();
    const vector = ws.takeFrame();
    assert.equal(vector.kind, SYNC);
    ws.receive(packFrame(SYNC, { epoch: 1, seq }, Y.encodeStateAsUpdate(server, vector.bytes)));
    await tick();
  }
  return { room, ws, sync, outbox, status, scenes, recovery, reconnect };
}

describe('diagram room browser protocol', () => {
  it('commits to the outbox before sending, retries the same operation after a lost ACK and gates checkpoint on the matching receipt', async () => {
    const server = newRoomDocument(initial());
    const first = await client();
    assert.equal(first.room.edit(initial('before handshake')), false);
    await first.sync(server);
    let release!: () => void;
    first.outbox.barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    assert.equal(first.room.edit(initial('再送')), true);
    await tick();
    assert.equal(first.status.at(-1), 'pending');
    assert.equal(first.ws.sent.length, 0);
    release();
    await tick();
    const update = first.ws.takeFrame();
    assert.equal(update.kind, UPDATE);
    assert.equal(first.outbox.pending[0].opId, update.header.opId);
    Y.applyUpdate(server, update.bytes);
    first.ws.close(1006);
    first.room.dispose();

    const second = await client(first.outbox);
    await second.sync(server, 1);
    assert.deepEqual(second.scenes.at(-1), readRoomScene(server));
    const resend = second.ws.takeFrame();
    assert.equal(resend.header.opId, update.header.opId);
    assert.deepEqual(resend.bytes, update.bytes);
    const check = second.room.checkpoint();
    second.ws.receive({ type: 'ack', opId: crypto.randomUUID(), seq: 1 });
    await tick();
    assert.equal(second.outbox.pending.length, 1);
    assert.equal(second.ws.sent.length, 0);
    second.ws.receive({ type: 'ack', opId: update.header.opId, seq: 1 });
    await tick();
    assert.equal(second.outbox.pending.length, 0);
    assert.equal(second.status.at(-1), 'synced');
    const checkpoint = second.ws.takeControl();
    assert.equal(checkpoint.type, 'checkpoint');
    assert.equal(checkpoint.throughSeq, 1);
    second.room.edit(initial('この変更は次の版'));
    second.ws.receive({ type: 'checkpointed', requestId: checkpoint.requestId, rev: 3, throughSeq: 1 });
    assert.deepEqual(await check, { rev: 3, throughSeq: 1 });
    assert.equal(second.status.at(-1), 'pending');
    assert.equal(second.outbox.pending.length, 1);
    second.room.dispose();
  });
  it('waits for a second local edit queued behind a delayed acknowledgement before saving', async () => {
    const f = await client();
    await f.sync(newRoomDocument(initial()));
    f.room.edit(initial('先の変更'));
    await tick();
    const first = f.ws.takeFrame();
    const release = Promise.withResolvers<void>();
    const remove = f.outbox.remove.bind(f.outbox);
    f.outbox.remove = async (id) => {
      await release.promise;
      await remove(id);
    };
    f.ws.receive({ type: 'ack', opId: first.header.opId, seq: 1 });
    await tick();
    const savedLocally = Promise.withResolvers<void>();
    f.outbox.barrier = savedLocally.promise;
    f.room.edit(initial('保存前の変更'));
    const saved = f.room.checkpoint();
    release.resolve();
    await tick();
    assert.equal(f.status.at(-1), 'pending');
    assert.equal(f.ws.sent.length, 0);
    savedLocally.resolve();
    await tick();
    const last = f.ws.takeFrame();
    f.ws.receive({ type: 'ack', opId: last.header.opId, seq: 2 });
    await tick();
    const checkpoint = f.ws.takeControl();
    assert.equal(checkpoint.throughSeq, 2);
    f.ws.receive({ type: 'checkpointed', requestId: checkpoint.requestId, rev: 1, throughSeq: 2 });
    assert.deepEqual(await saved, { rev: 1, throughSeq: 2 });
    f.room.dispose();
  });
  it('automatically reconnects after a lost checkpoint and waits through new offline edits', async () => {
    const server = newRoomDocument(initial());
    const first = await client();
    await first.sync(server);
    first.room.edit(initial('一度目'));
    await tick();
    const sent = first.ws.takeFrame();
    Y.applyUpdate(server, sent.bytes);
    first.ws.receive({ type: 'ack', opId: sent.header.opId, seq: 1 });
    const saved = first.room.checkpoint();
    await tick();
    const previous = first.ws.takeControl();
    first.ws.close(1006);
    assert.equal(first.room.edit(initial('再接続までの変更')), true);
    const concurrent = readRoomScene(server);
    concurrent.pages[0].elements.push({ id: 'e_peer', kind: 'note', box: [8, 12, 150, 40], text: '別の人の付箋' });
    writeRoomScene(server, concurrent);
    const next = await first.reconnect;
    next.onopen();
    assert.equal(next.takeControl().lastSeq, 1);
    await first.sync(server, 2, next);
    const offline = next.takeFrame();
    Y.applyUpdate(server, offline.bytes);
    const merged = structuredClone(concurrent);
    merged.pages[0].name = '再接続までの変更';
    assert.deepEqual(readRoomScene(server), merged);
    assert.deepEqual(first.scenes.at(-1), merged);
    next.receive({ type: 'ack', opId: offline.header.opId, seq: 3 });
    await tick();
    const barrier = next.takeControl();
    assert.notEqual(previous.requestId, barrier.requestId);
    assert.equal(barrier.throughSeq, 3);
    next.receive({ type: 'checkpointed', requestId: barrier.requestId, rev: 1, throughSeq: 1 });
    next.receive({ type: 'checkpointed', requestId: barrier.requestId, rev: 2, throughSeq: 3 });
    assert.deepEqual(await saved, { rev: 2, throughSeq: 3 });
    first.room.undo();
    await tick();
    Y.applyUpdate(server, next.takeFrame().bytes);
    assert.deepEqual(readRoomScene(server), concurrent);
    assert.deepEqual(first.scenes.at(-1), concurrent);
    first.room.dispose();
  });
  it('A11: two disconnected editors converge on separate shapes, and Undo preserves the peer edit', async () => {
    const original = initial();
    original.pages[0].elements = [
      { id: 'e_left', kind: 'rect', box: [0, 0, 100, 40], text: '受付' },
      { id: 'e_right', kind: 'rect', box: [160, 0, 100, 40], text: '確認' },
    ];
    const server = newRoomDocument(original);
    const [a, b] = await Promise.all([client(), client(new Box(), 8)]);
    try {
      await Promise.all([a.sync(server), b.sync(server)]);
      a.ws.close(1006);
      b.ws.close(1006);
      const left = structuredClone(original);
      const right = structuredClone(original);
      const first = left.pages[0].elements[0];
      const second = right.pages[0].elements[1];
      assert.equal(first.kind, 'rect');
      assert.equal(second.kind, 'rect');
      first.text = '受付済み';
      second.text = '確認済み';
      assert.equal(a.room.edit(left), true);
      assert.equal(b.room.edit(right), true);
      await tick();
      assert.deepEqual([a.outbox.pending.length, b.outbox.pending.length], [1, 1]);
      const [one, two] = await Promise.all([a.reconnect, b.reconnect]);
      for (const ws of [one, two]) {
        ws.onopen();
        assert.equal(ws.takeControl().lastSeq, 0);
      }
      await Promise.all([a.sync(server, 0, one), b.sync(server, 0, two)]);
      async function deliver(sender: Socket, peer: Socket, seq: number) {
        const frame = sender.takeFrame();
        assert.equal(frame.kind, UPDATE);
        Y.applyUpdate(server, frame.bytes);
        peer.receive(packFrame(UPDATE, { ...frame.header, seq }, frame.bytes));
        sender.receive({ type: 'ack', seq, opId: frame.header.opId });
        await tick();
      }
      await deliver(one, two, 1);
      await deliver(two, one, 2);
      const merged = structuredClone(left);
      merged.pages[0].elements[1] = second;
      for (const scene of [readRoomScene(server), a.scenes.at(-1), b.scenes.at(-1)]) assert.deepEqual(scene, merged);
      a.room.undo();
      await tick();
      await deliver(one, two, 3);
      for (const scene of [readRoomScene(server), a.scenes.at(-1), b.scenes.at(-1)]) assert.deepEqual(scene, right);
      assert.deepEqual([a.outbox.pending, b.outbox.pending], [[], []]);
    } finally {
      a.room.dispose();
      b.room.dispose();
      server.destroy();
    }
  });
  it('keeps offline work in FIFO order and offers a separate draft on reset or expiry', async () => {
    const server = newRoomDocument(initial());
    const first = await client();
    await first.sync(server);
    first.ws.close(1006);
    assert.equal(first.room.edit(initial('一手目')), true);
    assert.equal(first.room.edit(initial('二手目')), true);
    await tick();
    assert.equal(first.outbox.pending.length, 2);
    assert.equal(first.ws.sent.length, 0);
    first.room.dispose();
    const resume = await client(first.outbox);
    await resume.sync(server);
    assert.deepEqual(resume.scenes.at(-1), initial('二手目'));
    const op1 = resume.ws.takeFrame();
    assert.equal(op1.header.opId, first.outbox.pending[0].opId);
    assert.equal(resume.ws.sent.length, 0);
    resume.ws.receive({ type: 'ack', opId: op1.header.opId, seq: 1 });
    await tick();
    const op2 = resume.ws.takeFrame();
    assert.equal(op2.header.opId, first.outbox.pending[0].opId);
    resume.ws.receive({ type: 'reset', epoch: 2 });
    await tick();
    assert.deepEqual(resume.recovery, [initial('二手目')]);
    first.outbox.pending[0].created = Date.now() - RETRY_WINDOW - 1;
    const expired = await client(first.outbox);
    await expired.sync(server);
    assert.equal(expired.status.at(-1), 'reset');
    assert.deepEqual(expired.recovery, [initial('二手目')]);
    assert.equal(expired.ws.sent.length, 0);
    assert.equal(expired.scenes.length, 0);
    assert.equal(first.outbox.pending.length, 0);
    const reopened = await client(first.outbox);
    await reopened.sync(server);
    assert.equal(reopened.status.at(-1), 'synced');
    assert.deepEqual(reopened.recovery, [initial('二手目')]);
    assert.deepEqual(reopened.scenes.at(-1), readRoomScene(server));
    assert.equal(reopened.ws.sent.length, 0);
    reopened.room.dispose();
  });
  it('does not show cached content to the wrong account and stops on access loss', async () => {
    const first = await client();
    await first.sync(newRoomDocument(initial()));
    first.room.edit(initial('下書き'));
    first.ws.receive({ type: 'denied' });
    await tick();
    assert.equal(first.status.at(-1), 'denied');
    assert.equal(first.room.edit(initial('続き')), false);
    assert.equal(first.recovery.length, 0);
    const next = await client(first.outbox);
    next.ws.receive({ type: 'ready', epoch: 1, actor: 8, permissions: { edit: true } });
    await tick();
    assert.equal(next.status.at(-1), 'denied');
    assert.equal(next.scenes.length, 0);
    assert.equal(next.ws.sent.length, 0);
    assert.equal(next.recovery.length, 0);
    const other = await client(new Box(), 8);
    await other.sync(newRoomDocument(initial('別アカウント')));
    assert.equal(other.status.at(-1), 'synced');
    assert.deepEqual(other.scenes, [initial('別アカウント')]);
    assert.deepEqual(other.recovery, []);
    assert.equal(other.ws.sent.length, 0);
    other.room.dispose();
  });
  it('suppresses solo and repeated presence without logging operations', async () => {
    const local = await client();
    await local.sync(newRoomDocument(initial()));
    const presence = { pageId: 'p_1', point: [1, 2], selectedIds: [] };
    local.room.presence(presence);
    assert.equal(local.ws.sent.length, 0);
    local.ws.receive({ type: 'members', count: 2 });
    await tick();
    local.room.presence(presence);
    local.room.presence(presence);
    assert.deepEqual(local.ws.takeControl(), { type: 'presence', ...presence });
    assert.equal(local.ws.sent.length, 0);
    assert.equal(local.outbox.pending.length, 0);
    local.room.dispose();
  });
});
