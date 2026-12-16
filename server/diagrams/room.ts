import {
  SYNC,
  UPDATE,
  packFrame,
  unpackFrame,
  validId,
  validSeq,
  validPresence,
  type Presence,
} from '../../spec/diagrams/collaboration.ts';
import { evaluateIpRestriction } from '../ip-guard.ts';
import { CAN_EDIT_ROOM, roomAccess } from './access.ts';
import { checkRoomManifestSize, commitRoomCheckpoint, revisionScene } from './revisions.ts';
import { validateSceneAssets } from './storage.ts';
import { DiagramError } from './errors.ts';
import { RoomLog, InvalidOperation } from './room-log.ts';

type Bindings = { DB: D1Database; STORAGE: R2Bucket };
type RoomSocket = ReturnType<DurableObjectState['getWebSockets']>[number];
type Identity = { diagramId: string; actor: number; sessionId: number; epoch: number; ip: string; phase: 'new' | 'ready' | 'live' };
type Control = Partial<Presence> & {
  type?: string;
  protocol?: number;
  epoch?: number;
  lastSeq?: number;
  clientId?: string;
  requestId?: string;
  throughSeq?: number;
};
type Admin = { diagramId: string; actor: number; epoch: number; requestId: string; expected?: { head: number; updated_at?: string } };

function parseControl(text: string): Control {
  if (text.length > 16384) throw new InvalidOperation('Control too large');
  let message: Control | null;
  try {
    message = JSON.parse(text) as Control | null;
  } catch {
    throw new InvalidOperation('Invalid control');
  }
  if (!message) throw new InvalidOperation('Missing control');
  return message;
}

function attachment(ws: RoomSocket): Identity {
  return ws.deserializeAttachment() as Identity;
}

function send(ws: RoomSocket, body: object) {
  if (ws.readyState !== 1) return;
  try {
    ws.send(body instanceof ArrayBuffer ? body : JSON.stringify(body));
  } catch (err) {
    console.warn('Diagram broadcast failed', err instanceof Error ? err.name : 'Error');
    // Reconnect through sync rather than leaving a live peer with a missed update.
    try {
      ws.close(1011, 'Resync required');
    } catch (closeError) {
      console.warn('Diagram socket already closed', closeError instanceof Error ? closeError.name : 'Error');
    }
  }
}

function deny(ws: RoomSocket, epoch?: number) {
  if (epoch === undefined) send(ws, { type: 'denied' });
  else send(ws, { type: 'reset', epoch, reason: 'epoch' });
  ws.close(epoch === undefined ? 4403 : 4409, 'Room unavailable');
}

type AccessRow = {
  ip_restriction_enabled: number;
  allowed_ips_json: string;
  format: string;
  write_mode: string;
  epoch: number;
  head: number;
};

// Session and membership are always live. Preserve positions so duplicate tabs
// and missing or revoked sessions cannot shift another recipient's result.
function accessQuery(db: D1Database, identities: Identity[]) {
  const keys = identities.map(({ diagramId, sessionId, actor }) => [diagramId, sessionId, actor]);
  return db
    .prepare(
      `SELECT j.key AS position, o.ip_restriction_enabled,o.allowed_ips_json,
       diagrams.head,diagrams.epoch,diagrams.format,diagrams.write_mode
     FROM json_each(?) j
     JOIN sessions s ON s.id=json_extract(j.value,'$[1]') AND s.user_id=json_extract(j.value,'$[2]')
     JOIN users u ON u.id=s.user_id AND u.status='active'
     JOIN org_settings o ON o.id=1
     JOIN diagrams ON diagrams.id=json_extract(j.value,'$[0]') AND diagrams.archived_at IS NULL
     WHERE s.expires_at > datetime('now') AND ${CAN_EDIT_ROOM}
       AND (s.auth_method='sso' OR NOT o.require_mfa OR u.mfa_enabled_at IS NOT NULL)`
    )
    .bind(JSON.stringify(keys));
}

function allowed(who: Identity, row: AccessRow | null | undefined, ws?: RoomSocket) {
  if (!row || !evaluateIpRestriction(new Request('https://room.internal/', { headers: { 'CF-Connecting-IP': who.ip } }), row).allowed) {
    if (ws) deny(ws);
    return null;
  }
  if (row.format !== 'scene' || row.write_mode !== 'room' || row.epoch !== who.epoch) {
    if (ws) deny(ws, row.epoch);
    return null;
  }
  return row;
}

/** A private external binding. Only the application's authenticated GET handler may open a socket. */
export class DiagramRoom {
  private readonly state: DurableObjectState;
  private readonly env: Bindings;
  private readonly log: RoomLog;
  private readonly lastPresence = new WeakMap<RoomSocket, number>();
  private queue = Promise.resolve();

  constructor(state: DurableObjectState, env: Bindings) {
    this.state = state;
    this.env = env;
    this.log = new RoomLog(state.storage, {
      readSource: (id, head) => revisionScene(env.DB, env.STORAGE, id, head),
      readBinary: async (key) => {
        const result = await env.STORAGE.get(key);
        if (!result) throw new Error('Missing room snapshot');
        return new Uint8Array(await result.arrayBuffer());
      },
      writeBinary: async (key, bytes) => {
        if (!(await env.STORAGE.put(key, bytes))) throw new Error('Room snapshot not stored');
      },
      commit: (input) => commitRoomCheckpoint(env.DB, env.STORAGE, input),
    });
  }

  // R2/D1 awaits do not close the Durable Object input gate. FIFO also orders a restore after accepted edits.
  private serialized<T>(handler: () => Promise<T>): Promise<T> {
    const result = this.queue.then(handler);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async authorize(who: Identity, ws?: RoomSocket) {
    return allowed(who, await accessQuery(this.env.DB, [who]).first<AccessRow>(), ws);
  }

  /** A socket's attachment is a lookup key, never a durable authorization grant. */
  private async liveAccess(except?: RoomSocket, includePending = false) {
    const candidates = this.state
      .getWebSockets()
      .filter((ws) => ws !== except && ws.readyState === 1 && (includePending || attachment(ws).phase === 'live'));
    const recipients = new Map<RoomSocket, AccessRow>();
    for (let offset = 0; offset < candidates.length; offset += 25) {
      const sockets = candidates.slice(offset, offset + 25);
      const identities = sockets.map(attachment);
      const { results } = await accessQuery(this.env.DB, identities).all<AccessRow & { position: number }>();
      const access = new Map(results.map((row) => [row.position, row]));
      for (const [index, ws] of sockets.entries()) {
        if (ws.readyState !== 1) continue;
        const row = allowed(identities[index], access.get(index), ws);
        if (row) recipients.set(ws, row);
      }
    }
    return recipients;
  }

  private async recipients(except?: RoomSocket, includePending = false) {
    return [...(await this.liveAccess(except, includePending)).keys()];
  }

  // Presence does not mutate the document. Check sender and receivers together
  // before forwarding, without retaining any access decisions between frames.
  private async presence(ws: RoomSocket, who: Identity, message: Control) {
    if (who.phase !== 'live' || !validPresence(message)) throw new InvalidOperation('Invalid presence');
    const now = Date.now();
    if (now - (this.lastPresence.get(ws) ?? 0) < 100) return;
    this.lastPresence.set(ws, now);
    const peers = await this.liveAccess();
    const access = peers.get(ws);
    if (!access) return;
    await this.log.load(who.diagramId, who.epoch, access.head);
    if (this.log.paused) return ws.close(1012, 'Room switch pending');
    const { pageId, point, selectedIds } = message;
    for (const peer of peers.keys()) {
      if (peer !== ws) send(peer, { type: 'presence', actor: who.actor, pageId, point, selectedIds });
    }
  }

  private async broadcast(body: object, except?: RoomSocket) {
    const recipients = await this.recipients(except);
    for (const ws of recipients) send(ws, body);
  }

  private async announceCheckpoint(result: { rev: number; throughSeq: number }, requestId?: string, preferred?: RoomSocket) {
    const recipients = await this.recipients();
    const renderer = preferred && recipients.includes(preferred) ? preferred : recipients[0];
    for (const ws of recipients) send(ws, { type: 'checkpointed', requestId, ...result, render_preview: ws === renderer });
  }

  private async announceMembers() {
    const recipients = await this.recipients();
    for (const ws of recipients) send(ws, { type: 'members', count: recipients.length });
  }

  fetch(request: Request): Promise<Response> {
    return this.serialized(async () => {
      const url = new URL(request.url);
      if (url.origin !== 'https://room.internal') return new Response(null, { status: 404 });
      if (request.method === 'GET' && url.pathname === '/connect' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
        const identity = JSON.parse(request.headers.get('X-Diagram-Room') ?? 'null') as Identity | null;
        if (
          !identity ||
          !identity.actor ||
          !identity.sessionId ||
          !identity.diagramId ||
          (this.state.id.name && this.state.id.name !== identity.diagramId)
        )
          return new Response(null, { status: 403 });
        const access = await this.authorize(identity);
        if (!access) return new Response(null, { status: 403 });
        await this.log.load(identity.diagramId, identity.epoch, access.head);
        if (this.log.paused) return new Response(null, { status: 409 });
        if ((this.log.dirty || this.log.pendingActor) && (await this.state.storage.getAlarm()) === null)
          await this.state.storage.setAlarm(Date.now() + 30000);
        const pair = new WebSocketPair();
        this.state.acceptWebSocket(pair[1]);
        pair[1].serializeAttachment({ ...identity, phase: 'new' });
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      if (request.method !== 'POST') return new Response(null, { status: 404 });
      const command = await request.json<Admin>();
      if (!command.diagramId || (this.state.id.name && this.state.id.name !== command.diagramId))
        return new Response(null, { status: 403 });
      if (url.pathname === '/recheck') {
        await this.recipients(undefined, true);
        return new Response(null, { status: 204 });
      }
      if (!validId(command.requestId)) return new Response(null, { status: 422 });
      if (url.pathname === '/release') {
        await this.log.release(command.epoch, command.actor, command.requestId);
        await this.recipients(undefined, true);
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/pause') {
        const access = await roomAccess(this.env.DB, command.diagramId, command.actor);
        if (!access?.canEdit || access.format !== 'scene' || access.write_mode !== 'room' || access.epoch !== command.epoch)
          return new Response(null, { status: 409 });
        if (
          command.expected &&
          (access.head !== command.expected.head ||
            (command.expected.updated_at !== undefined && access.updated_at !== command.expected.updated_at))
        )
          return new Response(null, { status: 409 });
        await this.log.load(command.diagramId, command.epoch, access.head);
        const checkpoint = await this.log.pause(command.actor, command.requestId);
        return checkpoint ? Response.json(checkpoint) : new Response(null, { status: 409 });
      }
      return new Response(null, { status: 404 });
    });
  }

  private async control(ws: RoomSocket, who: Identity, message: Control) {
    if (
      message.type === 'hello' &&
      who.phase === 'new' &&
      message.protocol === 1 &&
      validId(message.clientId) &&
      validSeq(message.lastSeq)
    ) {
      if (message.epoch !== this.log.epoch) return deny(ws, this.log.epoch);
      ws.serializeAttachment({ ...who, phase: 'ready' });
      send(ws, {
        type: 'ready',
        actor: who.actor,
        epoch: this.log.epoch,
        seq: this.log.seq,
        checkpointRev: this.log.rev,
        permissions: { edit: true },
      });
      return;
    }
    if (who.phase !== 'live') throw new InvalidOperation('Handshake required');
    if (message.type === 'checkpoint' && validId(message.requestId) && validSeq(message.throughSeq)) {
      const result = await this.log.checkpoint(who.actor, message.requestId, 'manual', message.throughSeq);
      await this.announceCheckpoint(result, message.requestId, ws);
      return;
    }
    throw new InvalidOperation('Unknown diagram message');
  }

  private async binary(ws: RoomSocket, who: Identity, buffer: ArrayBuffer) {
    let frame: ReturnType<typeof unpackFrame>;
    try {
      frame = unpackFrame(buffer, true);
    } catch {
      throw new InvalidOperation('Invalid frame');
    }
    const { kind, header, bytes } = frame;
    if (header.epoch !== who.epoch) return deny(ws, this.log.epoch);
    if (kind === SYNC && who.phase === 'ready') {
      const diff = this.log.sync(bytes);
      ws.serializeAttachment({ ...who, phase: 'live' });
      send(ws, packFrame(SYNC, { epoch: this.log.epoch, seq: this.log.seq }, diff));
      await this.announceMembers();
      return;
    }
    if (kind !== UPDATE || who.phase !== 'live' || !header.opId) throw new InvalidOperation('Unexpected frame');
    const result = await this.log.accept(
      who.actor,
      header.opId,
      header.epoch,
      bytes,
      async (scene) => {
        checkRoomManifestSize(scene);
        await validateSceneAssets(this.env.DB, who.diagramId, who.actor, scene);
        if (!(await this.authorize(who, ws))) throw new InvalidOperation('Editing stopped');
      },
      (saved) => this.announceCheckpoint(saved)
    );
    // accept() completed both the SQLite transaction and storage.sync() before either send.
    send(ws, { type: 'ack', opId: header.opId, seq: result.seq });
    if (!result.duplicate) await this.broadcast(packFrame(UPDATE, { ...header, seq: result.seq }, bytes), ws);
    if (this.log.autoCheckpointDue) await this.flush();
  }

  webSocketMessage(ws: RoomSocket, message: string | ArrayBuffer) {
    return this.serialized(async () => {
      try {
        const who = attachment(ws);
        const control = typeof message === 'string' ? parseControl(message) : null;
        if (control?.type === 'presence') {
          await this.presence(ws, who, control);
          return;
        }
        const access = await this.authorize(who, ws);
        if (!access) return;
        await this.log.load(who.diagramId, who.epoch, access.head);
        if (this.log.paused) return ws.close(1012, 'Room switch pending');
        if (control) await this.control(ws, who, control);
        else if (typeof message !== 'string') await this.binary(ws, who, message);
      } catch (err) {
        if (ws.readyState !== 1) return;
        if (err instanceof InvalidOperation) {
          send(ws, { type: 'invalid' });
          ws.close(4400, 'Invalid diagram operation');
        } else {
          // Transient failures leave the outbox intact and retry through a fresh sync.
          ws.close(1011, 'Diagram temporarily unavailable');
        }
      }
    });
  }

  private async flush() {
    const snapshot = this.log.latest();
    if (!snapshot) return;
    await this.log.load(snapshot.diagram_id, snapshot.epoch, snapshot.rev);
    const actor = this.log.pendingActor ?? this.log.lastActor;
    if (!actor) return;
    let checkpoint;
    try {
      checkpoint = await this.log.checkpoint(actor);
    } catch (err) {
      if (!(err instanceof DiagramError && (err.code === 'FORBIDDEN' || err.code === 'NOT_FOUND'))) throw err;
      // Only another currently authorized participant may commit the same log.
      // With no eligible participant, keep the log and resume on connection.
      const peer = (await this.recipients()).map(attachment).find((p) => p.actor !== actor);
      if (!peer) return;
      checkpoint = await this.log.checkpoint(peer.actor);
    }
    await this.announceCheckpoint(checkpoint);
  }

  alarm() {
    return this.serialized(async () => {
      try {
        await this.flush();
      } catch (err) {
        console.warn('Diagram checkpoint pending', err instanceof Error ? err.name : 'Error');
        // Cloudflare has a finite alarm retry count. Keep the durable intent until D1/R2 recover.
        await this.state.storage.setAlarm(Date.now() + 60000);
      }
    });
  }

  webSocketClose(ws: RoomSocket) {
    return this.serialized(async () => {
      if (!this.state.getWebSockets().some((other) => other !== ws && other.readyState === 1)) await this.flush();
      else await this.announceMembers();
    });
  }

  webSocketError(ws: RoomSocket) {
    ws.close(1011, 'Connection interrupted');
    return this.webSocketClose(ws);
  }
}

// No HTTP entrypoint to the room internals, even when the worker is previewed independently.
export default { fetch: () => new Response(null, { status: 404 }) };
