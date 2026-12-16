import * as Y from 'yjs';
import type { Scene } from '../../spec/diagrams/scene.ts';
import {
  SYNC,
  UPDATE,
  LOCAL,
  REMOTE,
  OP_LIMIT,
  RETRY_WINDOW,
  newRoomDocument,
  readRoomScene,
  writeRoomScene,
  validPresence,
  validSeq,
  packFrame,
  unpackFrame,
  type Presence,
  type RoomBytes,
} from '../../spec/diagrams/collaboration.ts';

type RoomStatus = 'connecting' | 'synced' | 'pending' | 'denied' | 'reset' | 'error';
type Checkpoint = { rev: number; throughSeq: number };
type Operation = { opId: string; bytes: RoomBytes; created: number };
type Recovery = { scene: Scene; updated: number };
type Scope = { diagramId: string; userId: number; epoch: number };

interface Outbox {
  list(): Promise<Operation[]>;
  save(operation: Operation, scene: Scene): Promise<void>;
  remove(opId: string): Promise<void>;
  draft(): Promise<Recovery | undefined>;
  isolate(ids: string[], draft: Recovery): Promise<void>;
  recovery(): Promise<Recovery | undefined>;
  close?(): Promise<void>;
}

export interface RoomOptions extends Scope {
  onScene: (scene: Scene) => void;
  onStatus: (status: RoomStatus) => void;
  onCheckpoint?: (rev: number, throughSeq: number, renderPreview: boolean) => void;
  onPresence?: (p: Presence & { actor: number }) => void;
  onRecovery?: (scene: Scene) => void;
}

interface Transport {
  outbox?: Outbox;
  connect?: () => WebSocket;
  origin?: string;
}

type Control = Partial<Presence & Checkpoint> & {
  type: string;
  actor?: number;
  opId?: string;
  epoch?: number;
  seq?: number;
  count?: number;
  requestId?: string;
  render_preview?: boolean;
  permissions?: { edit: boolean };
};

function roomOutbox(scope: Scope, origin: string): Outbox {
  const key = JSON.stringify([origin, scope.userId, scope.diagramId, scope.epoch]);
  const db = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('tasklog-diagram-rooms-v1', 1);
    request.onupgradeneeded = () => {
      const ops = request.result.createObjectStore('operations', { autoIncrement: true });
      ops.createIndex('scope', 'scope');
      ops.createIndex('id', ['scope', 'opId'], { unique: true });
      request.result.createObjectStore('drafts');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Room outbox unavailable'));
  });
  async function run<T>(mode: IDBTransactionMode, start: (ops: IDBObjectStore, drafts: IDBObjectStore, done: (result: T) => void) => void) {
    const connection = await db;
    return new Promise<T>((resolve, reject) => {
      const tx = connection.transaction(['operations', 'drafts'], mode);
      let value: T;
      tx.onabort = () => reject(tx.error ?? new Error('Room outbox transaction failed'));
      tx.oncomplete = () => resolve(value);
      start(tx.objectStore('operations'), tx.objectStore('drafts'), (result) => {
        value = result;
      });
    });
  }
  const recoveryKey = key + ':recovery';
  return {
    close: async () => (await db).close(),
    // The rejected update and its dependants cannot be applied to the same
    // document again. Keep a separate copy even across a tab close.
    isolate: (ids, draft) =>
      run<void>('readwrite', (ops, drafts) => {
        drafts.put(draft, recoveryKey);
        const replay = new Set(ids);
        const cursor = ops.index('scope').openCursor(key);
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          if (replay.has(row.value.opId)) row.delete();
          row.continue();
        };
      }),
    recovery: () =>
      run<Recovery | undefined>('readonly', (_ops, drafts, done) => {
        const row = drafts.get(recoveryKey);
        row.onsuccess = () => done(row.result as Recovery | undefined);
      }),
    list: () =>
      run<Operation[]>('readonly', (ops, _drafts, done) => {
        const result = ops.index('scope').getAll(key);
        result.onsuccess = () => done(result.result as Operation[]);
      }),
    save: (operation, scene) =>
      run<void>('readwrite', (ops, drafts) => {
        ops.add({ scope: key, ...operation });
        drafts.put({ scene, updated: Date.now() }, key);
      }),
    remove: (opId) =>
      run<void>('readwrite', (ops, drafts) => {
        const lookup = ops.index('id').getKey([key, opId]);
        lookup.onsuccess = () => {
          if (lookup.result === undefined) return;
          ops.delete(lookup.result);
          const remaining = ops.index('scope').count(key);
          remaining.onsuccess = () => {
            if (remaining.result === 0) drafts.delete(key);
          };
        };
      }),
    draft: () =>
      run<Recovery | undefined>('readonly', (_ops, drafts, done) => {
        const record = drafts.get(key);
        record.onsuccess = () => done(record.result as Recovery | undefined);
      }),
  };
}

/** The caller may offer this as a separate diagram; never replay it into a new epoch. */
export async function readRoomDraft(scope: Scope) {
  const outbox = roomOutbox(scope, location.origin);
  try {
    return (await outbox.draft()) ?? (await outbox.recovery());
  } finally {
    await outbox.close?.();
  }
}

export function connectRoom(options: RoomOptions, transport: Transport = {}) {
  const origin = transport.origin ?? location.origin;
  const outbox = transport.outbox ?? roomOutbox(options, origin);
  const url = new URL('/api/diagrams/' + encodeURIComponent(options.diagramId) + '/room', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const clientId = crypto.randomUUID();
  const doc = newRoomDocument();
  const history = new Y.UndoManager(doc.getMap('pages'), { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
  const pending = new Map<string, Operation>();
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let status: RoomStatus | undefined;
  let attempt = 0;
  let seq = 0;
  let members = 0;
  let lastPresence = 0;
  let active = false;
  let synced = false;
  let opened = false;
  let stopped = false;
  let sent: string | undefined;
  let queue = Promise.resolve();
  let persisting = 0;
  let wait:
    | {
        requestId: string;
        resolve: (checkpoint: Checkpoint) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
        throughSeq?: number;
      }
    | undefined;

  function report(next: RoomStatus) {
    if (status !== next) {
      status = next;
      options.onStatus(next);
    }
  }

  function cancelWait() {
    if (!wait) return;
    clearTimeout(wait.timer);
    wait.reject(new Error('保存を確認できませんでした。同期後に再試行してください。'));
    wait = undefined;
  }

  function stop(reason?: 'denied' | 'reset' | 'error', isolate = false) {
    if (stopped) return;
    stopped = true;
    if (retry !== undefined) clearTimeout(retry);
    cancelWait();
    socket?.close();
    socket = undefined;
    history.destroy();
    doc.destroy();
    if (reason) report(reason);
    // Only the current user can request recovery. A revoked session never reopens a cached scene.
    void queue
      .then(async () => {
        try {
          if (reason === 'reset' || reason === 'error') {
            const draft = await outbox.draft();
            if (draft) {
              options.onRecovery?.(draft.scene);
              if (isolate) await outbox.isolate([...pending.keys()], draft);
            }
          }
        } finally {
          await outbox.close?.();
        }
      })
      .catch(() => {
        if (reason !== 'denied' && reason) report('error');
      });
  }

  function send(body: object) {
    socket?.send(body instanceof ArrayBuffer ? body : JSON.stringify(body));
  }

  function pump() {
    if (stopped || !synced || socket?.readyState !== 1 || sent) return;
    const operation = pending.values().next().value;
    if (operation) {
      if (Date.now() - operation.created > RETRY_WINDOW || operation.bytes.length > OP_LIMIT) return stop('reset', true);
      sent = operation.opId;
      send(packFrame(UPDATE, { epoch: options.epoch, opId: sent, seq }, operation.bytes));
      return;
    }
    if (persisting) return;
    report('synced');
    if (wait && wait.throughSeq === undefined) {
      wait.throughSeq = seq;
      send({ type: 'checkpoint', requestId: wait.requestId, throughSeq: seq });
    }
  }

  function schedule(work: () => Promise<void>) {
    queue = queue.then(work).catch(() => stop('error'));
  }

  doc.on('update', (bytes: Uint8Array, source: unknown) => {
    if (stopped || (source !== LOCAL && source !== history)) return;
    const operation = { opId: crypto.randomUUID(), created: Date.now(), bytes: Uint8Array.from(bytes) };
    const scene = readRoomScene(doc);
    report('pending');
    persisting++;
    schedule(async () => {
      // An ACK can reach pump() while this edit is still queued for IndexedDB.
      try {
        await outbox.save(operation, scene);
        pending.set(operation.opId, operation);
      } finally {
        persisting--;
      }
      pump();
    });
    if (source === history) options.onScene(scene);
  });

  function binary(buffer: ArrayBuffer) {
    const { kind, header, bytes } = unpackFrame(buffer);
    if (header.epoch !== options.epoch) return stop('reset');
    if (kind === SYNC) {
      if (!active || synced) return stop('error');
      Y.applyUpdate(doc, bytes, REMOTE);
      for (const op of pending.values()) {
        if (Date.now() - op.created > RETRY_WINDOW || op.bytes.length > OP_LIMIT) return stop('reset', true);
        Y.applyUpdate(doc, op.bytes, REMOTE);
      }
      seq = header.seq;
      synced = true;
      opened = true;
      attempt = 0;
      options.onScene(readRoomScene(doc));
      if (pending.size) report('pending');
      pump();
    } else {
      if (!synced) return stop('error');
      if (header.seq <= seq) return;
      if (header.seq !== seq + 1) return socket?.close();
      Y.applyUpdate(doc, bytes, REMOTE);
      seq = header.seq;
      options.onScene(readRoomScene(doc));
    }
  }

  async function control(body: string) {
    const message = JSON.parse(body) as Control;
    switch (message.type) {
      case 'denied':
        return stop('denied');
      case 'reset':
        return stop('reset');
      case 'invalid':
        return stop('error', true);
      case 'ready':
        if (message.epoch !== options.epoch) return stop('reset');
        if (message.actor !== options.userId || !message.permissions?.edit) return stop('denied');
        if (!opened && options.onRecovery) {
          const recovery = await outbox.recovery();
          if (stopped) return;
          if (recovery) options.onRecovery(recovery.scene);
        }
        active = true;
        send(packFrame(SYNC, { epoch: options.epoch, seq }, Y.encodeStateVector(doc)));
        return;
      case 'ack':
        if (!message.opId || message.opId !== sent || !validSeq(message.seq)) return;
        if (message.seq > seq + 1) return socket?.close();
        seq = Math.max(seq, message.seq);
        await outbox.remove(message.opId);
        pending.delete(message.opId);
        if (sent === message.opId) sent = undefined;
        pump();
        return;
      case 'checkpointed':
        if (!validSeq(message.rev) || !validSeq(message.throughSeq)) return;
        options.onCheckpoint?.(message.rev, message.throughSeq, message.render_preview === true);
        if (wait && wait.requestId === message.requestId && wait.throughSeq !== undefined && message.throughSeq >= wait.throughSeq) {
          clearTimeout(wait.timer);
          wait.resolve({ rev: message.rev, throughSeq: message.throughSeq });
          wait = undefined;
        }
        return;
      case 'members':
        if (validSeq(message.count)) members = message.count;
        return;
      case 'presence':
        if (validSeq(message.actor) && validPresence(message))
          options.onPresence?.({ actor: message.actor, pageId: message.pageId, point: message.point, selectedIds: message.selectedIds });
        return;
    }
  }

  async function retryConnection(checkAccess: boolean) {
    if (stopped) return;
    report(opened || pending.size ? 'pending' : 'connecting');
    if (checkAccess && !transport.connect) {
      // Browser WebSocket failures hide the HTTP status. Distinguish logout/revocation from an outage.
      const response = await fetch('/api/diagrams/' + encodeURIComponent(options.diagramId), { cache: 'no-store' }).catch(() => null);
      if (response && [401, 403, 404].includes(response.status)) return stop('denied');
      if (response?.ok) {
        const info = (await response.json()) as { epoch?: number; write_mode?: string; capabilities?: { can_edit?: boolean } };
        if (info.capabilities?.can_edit === false) return stop('denied');
        if (info.epoch !== options.epoch || info.write_mode !== 'room') return stop('reset');
      }
    }
    const delay = Math.min(30000, 1000 * 2 ** Math.min(5, attempt++));
    retry = setTimeout(connect, delay + Math.floor(Math.random() * 250));
  }

  function connect() {
    if (stopped) return;
    const ws = transport.connect?.() ?? new WebSocket(url);
    socket = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      if (socket === ws) send({ type: 'hello', protocol: 1, epoch: options.epoch, lastSeq: seq, clientId });
    };
    ws.onmessage = (event) => {
      schedule(async () => {
        if (stopped || socket !== ws) return;
        if (typeof event.data === 'string') await control(event.data);
        else if (event.data instanceof ArrayBuffer) {
          try {
            binary(event.data);
          } catch (err) {
            console.warn('Diagram changes could not be merged', err instanceof Error ? err.name : 'Error');
            stop('error', pending.size > 0);
          }
        } else stop('error');
      });
    };
    ws.onclose = (event) => {
      if (socket !== ws || stopped) return;
      const checkAccess = !active;
      active = false;
      synced = false;
      members = 0;
      sent = undefined;
      socket = undefined;
      if (wait?.throughSeq !== undefined) {
        // The interrupted checkpoint may already exist in D1. After resync
        // the next barrier can include additional edits and needs its own ID.
        wait.requestId = crypto.randomUUID();
        wait.throughSeq = undefined;
      }
      if (event.code === 4403) return stop('denied');
      if (event.code === 4409) return stop('reset');
      if (event.code === 4400) return stop('error', true);
      void retryConnection(checkAccess).catch(() => stop('error'));
    };
  }

  function applyHistory(action: 'undo' | 'redo') {
    if (!opened || stopped) return;
    try {
      history[action]();
    } catch (err) {
      console.warn('Diagram history could not be applied', err instanceof Error ? err.name : 'Error');
      stop('error');
    }
  }

  report('connecting');
  schedule(async () => {
    for (const op of await outbox.list()) pending.set(op.opId, op);
    connect();
  });

  return {
    edit(scene: Scene) {
      if (!opened || stopped) return false;
      try {
        writeRoomScene(doc, scene);
        return true;
      } catch (err) {
        console.warn('Diagram edit could not be synchronized', err instanceof Error ? err.name : 'Error');
        stop('error');
        return false;
      }
    },
    undo() {
      applyHistory('undo');
    },
    redo() {
      applyHistory('redo');
    },
    presence(p: Presence) {
      if (!synced || stopped || members < 2 || !validPresence(p)) return;
      const now = Date.now();
      if (now - lastPresence < 100) return;
      lastPresence = now;
      send({ ...p, type: 'presence' });
    },
    checkpoint(): Promise<Checkpoint> {
      if (wait || !synced || stopped) return Promise.reject(new Error('共同編集の同期を待ってから保存してください。'));
      return new Promise((resolve, reject) => {
        wait = { requestId: crypto.randomUUID(), resolve, reject, timer: setTimeout(cancelWait, 30000) };
        schedule(async () => pump());
      });
    },
    dispose() {
      stop();
    },
  };
}
