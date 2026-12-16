import * as Y from 'yjs';
import {
  newRoomDocument,
  readRoomScene,
  stageRoomUpdate,
  validId,
  validSeq,
  OP_LIMIT,
  SYNC_LIMIT,
  REMOTE,
  RETRY_WINDOW,
  type RoomBytes,
} from '../../spec/diagrams/collaboration.ts';
import type { Scene } from '../../spec/diagrams/scene.ts';
import { DiagramError } from './errors.ts';
import type { Checkpoint } from './realtime.ts';

type LocalStore = Pick<DurableObjectStorage, 'sql' | 'transactionSync' | 'sync' | 'setAlarm' | 'getAlarm' | 'deleteAlarm'>;

export interface RoomCommit {
  diagramId: string;
  actor: number;
  epoch: number;
  baseRev: number;
  throughSeq: number;
  requestId: string;
  purpose: 'manual' | 'auto';
  scene: Scene;
}

export interface RoomIO {
  readSource: (id: string, rev: number) => Promise<Scene>;
  readBinary: (key: string) => Promise<RoomBytes>;
  writeBinary: (key: string, data: RoomBytes) => Promise<void>;
  commit: (input: RoomCommit) => Promise<{ rev: number }>;
}

type Snapshot = { diagram_id: string; epoch: number; seq: number; rev: number; state_key: string };
type Batch = { actor: number; request_id: string; purpose: 'manual' | 'auto'; through_seq: number };
type Receipt = { digest: string; seq: number };

export class InvalidOperation extends Error {}

async function digest(bytes: RoomBytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * One log per diagram. The socket adapter serializes entry, including awaits across R2 and D1.
 * SQLite is the durability boundary; a memory-only Y.Doc is never the last copy of a received op.
 */
export class RoomLog {
  private readonly storage: LocalStore;
  private readonly io: RoomIO;
  private readonly sql: SqlStorage;
  private ready?: { snapshot: Snapshot; doc: Y.Doc; seq: number };

  constructor(storage: LocalStore, io: RoomIO) {
    this.storage = storage;
    this.io = io;
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS checkpoints(
      epoch INTEGER PRIMARY KEY, diagram_id TEXT NOT NULL, seq INTEGER NOT NULL, rev INTEGER NOT NULL, state_key TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS updates(
      epoch INTEGER NOT NULL, seq INTEGER NOT NULL, actor INTEGER NOT NULL, op_id TEXT NOT NULL, update_blob BLOB NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(epoch,seq), UNIQUE(epoch,actor,op_id))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS receipts(
      epoch INTEGER NOT NULL, actor INTEGER NOT NULL, op_id TEXT NOT NULL, digest TEXT NOT NULL, seq INTEGER NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY(epoch,actor,op_id))`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS receipts_created ON receipts(created)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS batches(
      epoch INTEGER PRIMARY KEY, actor INTEGER NOT NULL, request_id TEXT NOT NULL, purpose TEXT NOT NULL, through_seq INTEGER NOT NULL)`);
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS room_pauses(epoch INTEGER PRIMARY KEY, actor INTEGER NOT NULL, request_id TEXT NOT NULL, expires INTEGER NOT NULL)'
    );
  }

  latest() {
    return this.sql.exec<Snapshot>('SELECT * FROM checkpoints ORDER BY epoch DESC LIMIT 1').toArray().at(0);
  }

  private get live() {
    if (!this.ready) throw new Error('Room not loaded');
    return this.ready;
  }

  get epoch() {
    return this.live.snapshot.epoch;
  }
  get id() {
    return this.live.snapshot.diagram_id;
  }
  get seq() {
    return this.live.seq;
  }
  get rev() {
    return this.live.snapshot.rev;
  }
  get dirty() {
    return this.seq - this.live.snapshot.seq;
  }
  get autoCheckpointDue() {
    return this.dirty >= 100;
  }
  get lastActor() {
    return this.sql
      .exec<{ actor: number }>('SELECT actor FROM updates WHERE epoch = ? ORDER BY seq DESC LIMIT 1', this.epoch)
      .toArray()
      .at(0)?.actor;
  }

  /** Actor/request retained by a durable checkpoint batch, even when no update row exists. */
  get pendingActor() {
    return this.batch(this.epoch)?.actor;
  }

  private async storeState(id: string, epoch: number, seq: number, doc: Y.Doc) {
    const bytes = Uint8Array.from(Y.encodeStateAsUpdate(doc));
    if (bytes.length > SYNC_LIMIT) throw new Error('Diagram too large to sync');
    const key = 'diagrams/v1/' + id + '/rooms/' + epoch + '/' + seq + '-' + (await digest(bytes)) + '.yjs';
    await this.io.writeBinary(key, bytes);
    return key;
  }

  async load(diagramId: string, epoch: number, head: number) {
    if (this.ready?.snapshot.epoch === epoch && this.ready.snapshot.diagram_id === diagramId) return;
    const previous = this.latest();
    if (previous && (previous.diagram_id !== diagramId || previous.epoch > epoch)) throw new Error('Old room epoch');
    if (previous?.epoch !== epoch) {
      if (previous && (this.sql.exec('SELECT 1 FROM updates LIMIT 1').toArray().length || this.batch(previous.epoch)))
        throw new Error('Previous room has uncheckpointed updates');
      // Save the initial binary too. Recreating it from JSON would change all Yjs identities.
      const doc = newRoomDocument(await this.io.readSource(diagramId, head));
      const key = await this.storeState(diagramId, epoch, 0, doc);
      this.sql.exec('INSERT INTO checkpoints(epoch,diagram_id,seq,rev,state_key) VALUES(?,?,0,?,?)', epoch, diagramId, head, key);
      await this.storage.sync();
      this.ready = { snapshot: { diagram_id: diagramId, epoch, rev: head, seq: 0, state_key: key }, seq: 0, doc };
      return;
    }
    const bytes = await this.io.readBinary(previous.state_key);
    if (!previous.state_key.endsWith('-' + (await digest(bytes)) + '.yjs')) throw new Error('Invalid room snapshot');
    const doc = newRoomDocument();
    Y.applyUpdate(doc, bytes, REMOTE);
    let seq = previous.seq;
    const updates = this.sql.exec<{ seq: number; update_blob: ArrayBuffer }>(
      'SELECT seq,update_blob FROM updates WHERE epoch=? AND seq>? ORDER BY seq ASC',
      epoch,
      seq
    );
    for (const row of updates) {
      if (row.seq !== ++seq) throw new Error('Room log gap');
      Y.applyUpdate(doc, new Uint8Array(row.update_blob), REMOTE);
    }
    readRoomScene(doc);
    this.ready = { snapshot: previous, seq, doc };
  }

  sync(vector: RoomBytes) {
    try {
      return Y.encodeStateAsUpdate(this.live.doc, vector);
    } catch {
      throw new InvalidOperation('Invalid state vector');
    }
  }

  private batch(epoch: number) {
    return this.sql.exec<Batch>('SELECT actor,request_id,purpose,through_seq FROM batches WHERE epoch=?', epoch).toArray().at(0);
  }

  private pauseRecord() {
    return this.sql
      .exec<{ actor: number; request_id: string; expires: number }>(
        'SELECT actor,request_id,expires FROM room_pauses WHERE epoch=? AND expires>?',
        this.epoch,
        Date.now()
      )
      .toArray()
      .at(0);
  }

  get paused() {
    return !!this.pauseRecord();
  }

  async pause(actor: number, requestId: string) {
    const fence = this.pauseRecord();
    if (fence && (fence.actor !== actor || fence.request_id !== requestId)) return null;
    const result = await this.checkpoint(actor);
    // The D1 write is allowed only before the lease deadline. Keep an extra
    // five seconds on the room side before accepting edits after a lost release.
    const expires = fence?.expires ?? Date.now() + 65000;
    if (!fence) {
      this.sql.exec(
        'INSERT OR REPLACE INTO room_pauses(epoch,actor,request_id,expires) VALUES(?,?,?,?)',
        this.epoch,
        actor,
        requestId,
        expires
      );
      await this.storage.sync();
    }
    return { ...result, expiresAt: Math.floor((expires - 5000) / 1000) };
  }

  async release(epoch: number, actor: number, requestId: string) {
    this.sql.exec('DELETE FROM room_pauses WHERE epoch=? AND actor=? AND request_id=?', epoch, actor, requestId);
    await this.storage.sync();
  }

  async accept(
    actor: number,
    opId: string,
    epoch: number,
    bytes: RoomBytes,
    validate: (scene: Scene) => Promise<void>,
    recovered?: (checkpoint: Checkpoint) => Promise<void>
  ) {
    if (epoch !== this.epoch || this.paused || !validId(opId) || bytes.length > OP_LIMIT || !bytes.length)
      throw new InvalidOperation('Invalid operation');
    const hash = await digest(bytes);
    const receipt = this.sql
      .exec<Receipt>('SELECT seq,digest FROM receipts WHERE epoch=? AND actor=? AND op_id=?', epoch, actor, opId)
      .toArray()
      .at(0);
    if (receipt) {
      if (receipt.digest !== hash) throw new InvalidOperation('Operation ID conflict');
      return { seq: receipt.seq, duplicate: true };
    }
    if (this.batch(epoch)) {
      const saved = await this.checkpoint(actor);
      await recovered?.(saved);
    }
    let candidate: Y.Doc;
    let scene: Scene;
    try {
      ({ candidate, scene } = stageRoomUpdate(this.live.doc, bytes));
    } catch {
      throw new InvalidOperation('Invalid diagram update');
    }
    // Recheck edit permission and assets after validation, just before committing.
    if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now() + 30000);
    await validate(scene);
    const seq = this.seq + 1;
    try {
      this.storage.transactionSync(() => {
        this.sql.exec(
          'INSERT INTO updates(epoch,seq,actor,op_id,update_blob,digest) VALUES(?,?,?,?,?,?)',
          epoch,
          seq,
          actor,
          opId,
          bytes,
          hash
        );
        this.sql.exec(
          'INSERT INTO receipts(epoch,actor,op_id,digest,seq,created) VALUES(?,?,?,?,?,?)',
          epoch,
          actor,
          opId,
          hash,
          seq,
          Date.now()
        );
      });
      await this.storage.sync();
    } catch (err) {
      // A failed sync has an unknown outcome. Reload SQLite before handling a retry.
      this.ready = undefined;
      throw err;
    }
    this.live.doc = candidate;
    this.live.seq = seq;
    return { seq, duplicate: false };
  }

  /** Keep the same D1 request ID across a worker restart, even after a lost response from D1. */
  async checkpoint(
    actor: number,
    requestId: string = crypto.randomUUID(),
    purpose: 'auto' | 'manual' = 'auto',
    throughSeq = this.seq
  ): Promise<Checkpoint> {
    if (!validSeq(throughSeq) || throughSeq > this.seq || !validId(requestId)) throw new InvalidOperation('Invalid checkpoint');
    let batch = this.batch(this.epoch);
    if (!batch && !this.dirty && (this.rev > 0 || purpose === 'auto')) return { rev: this.rev, throughSeq: this.seq };
    if (!batch) {
      // The first manual save can have no edits and therefore no update alarm.
      if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now() + 30000);
      batch = { actor, request_id: requestId, purpose, through_seq: this.seq };
      this.sql.exec(
        'INSERT INTO batches(epoch,actor,request_id,purpose,through_seq) VALUES(?,?,?,?,?)',
        this.epoch,
        actor,
        requestId,
        purpose,
        this.seq
      );
      await this.storage.sync();
    }
    if (batch.through_seq !== this.seq) throw new Error('Checkpoint sequence drift');
    const key = await this.storeState(this.id, this.epoch, this.seq, this.live.doc);
    let rev: number;
    try {
      ({ rev } = await this.io.commit({
        diagramId: this.id,
        epoch: this.epoch,
        baseRev: this.rev,
        throughSeq: this.seq,
        actor: batch.actor,
        requestId: batch.request_id,
        purpose: batch.purpose,
        scene: readRoomScene(this.live.doc),
      }));
    } catch (err) {
      // commitRoomCheckpoint first replays any committed D1 receipt, even if
      // the editor has since lost access. A definitive refusal means nothing
      // was committed. Let the next authorized editor checkpoint the same log.
      if (err instanceof DiagramError && ['FORBIDDEN', 'NOT_FOUND', 'IDEMPOTENCY_CONFLICT'].includes(err.code)) {
        this.sql.exec('DELETE FROM batches WHERE epoch=? AND request_id=?', this.epoch, batch.request_id);
        await this.storage.sync();
        if (err.code === 'IDEMPOTENCY_CONFLICT') throw new InvalidOperation('Conflicting checkpoint id');
        if (actor !== batch.actor) return this.checkpoint(actor, requestId, purpose, throughSeq);
      }
      throw err;
    }
    if (!validSeq(rev) || rev <= this.rev) throw new Error('Checkpoint was not committed');
    try {
      this.storage.transactionSync(() => {
        this.sql.exec('UPDATE checkpoints SET seq=?,rev=?,state_key=? WHERE epoch=?', this.seq, rev, key, this.epoch);
        this.sql.exec('DELETE FROM updates WHERE epoch=? AND seq<=?', this.epoch, this.seq);
        this.sql.exec('DELETE FROM batches WHERE epoch=?', this.epoch);
        this.sql.exec('DELETE FROM receipts WHERE created<?', Date.now() - RETRY_WINDOW);
      });
      await this.storage.sync();
    } catch (err) {
      this.ready = undefined;
      throw err;
    }
    this.live.snapshot = { ...this.live.snapshot, rev, seq: this.seq, state_key: key };
    try {
      await this.storage.deleteAlarm();
    } catch (err) {
      // The old alarm can safely fire and find no pending revision.
      console.warn('Diagram checkpoint alarm cleanup pending', err instanceof Error ? err.name : 'Error');
    }
    return { rev, throughSeq: this.seq };
  }
}
