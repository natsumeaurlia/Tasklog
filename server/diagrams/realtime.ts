import { getClientIp } from '../ip-guard.ts';
import { error } from '../http.ts';
import { DiagramError } from './errors.ts';

interface RoomEnvironment {
  DIAGRAM_ROOMS?: DurableObjectNamespace;
  DIAGRAMS_REALTIME?: string;
}

export function hasDiagramRooms(env: unknown): boolean {
  const binding = env as RoomEnvironment;
  return !!binding.DIAGRAM_ROOMS && ['1', 'true'].includes(binding.DIAGRAMS_REALTIME ?? '');
}

function stub(env: unknown, id: string) {
  const rooms = (env as RoomEnvironment).DIAGRAM_ROOMS;
  if (!rooms) throw new Error('Diagram room binding not available');
  return rooms.get(rooms.idFromName(id));
}

export async function openRoom(
  env: unknown,
  request: Request,
  diagramId: string,
  actor: number,
  sessionId: number,
  epoch: number
): Promise<Response> {
  if (request.headers.get('Origin') !== new URL(request.url).origin) return error('同じサイトから接続してください', 403, 'FORBIDDEN');
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return error('WebSocket 接続が必要です', 426, 'UPGRADE_REQUIRED');
  // Construct a new internal request, never forward external identity headers, query parameters or credentials.
  const result = await stub(env, diagramId).fetch('https://room.internal/connect', {
    headers: { Upgrade: 'websocket', 'X-Diagram-Room': JSON.stringify({ diagramId, actor, sessionId, epoch, ip: getClientIp(request) }) },
  });
  // Stub responses have immutable headers. The app's edge middleware needs a
  // mutable 101 response that still carries the WebSocket upgrade.
  if (result.status === 101 && result.webSocket) {
    return new Response(null, { status: 101, webSocket: result.webSocket });
  }
  return new Response(result.body, { status: result.status, headers: result.headers });
}

export interface Checkpoint {
  rev: number;
  throughSeq: number;
  expiresAt?: number;
}

function control(env: unknown, diagramId: string, command: string, input: object) {
  return stub(env, diagramId).fetch('https://room.internal/' + command, { method: 'POST', body: JSON.stringify({ diagramId, ...input }) });
}

export async function notifyRoomAccessChanged(env: unknown, diagramId: string): Promise<void> {
  if (!(env as RoomEnvironment).DIAGRAM_ROOMS) return;
  const answer = await control(env, diagramId, 'recheck', {});
  if (!answer.ok) throw new Error('Diagram access refresh failed');
}

// A lost pause or release response must not mask the result of the catalog
// transaction. The durable lease is a final backstop if the Worker is killed.
export async function releaseRoom(env: unknown, diagramId: string, identity: object) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await control(env, diagramId, 'release', identity);
      if (response.ok) return;
    } catch (err) {
      console.warn('Diagram pause release failed', err instanceof Error ? err.name : 'Error');
    }
  }
  console.warn('Diagram pause cleanup deferred until the room lease expires');
}

/** Freeze accepted updates before the caller performs the head + epoch compare-and-swap. */
export async function withRoomPaused<T>(
  env: unknown,
  diagramId: string,
  actor: number,
  epoch: number,
  callback: (checkpoint: Checkpoint) => Promise<T>,
  requestId: string = crypto.randomUUID(),
  expected?: { head: number; updated_at?: string }
): Promise<T> {
  if (!hasDiagramRooms(env)) throw new DiagramError('共同編集の接続を確認してください', 503, 'ROOM_UNAVAILABLE');
  const identity = { actor, epoch, requestId };
  try {
    const result = await control(env, diagramId, 'pause', { ...identity, expected });
    if (result.status === 409) throw new DiagramError('図が更新されています。最新版を確認してください', 409, 'CONFLICT');
    if (!result.ok) throw new DiagramError('共同編集を一時停止できませんでした', 503, 'ROOM_UNAVAILABLE');
    return await callback(await result.json<Checkpoint>());
  } finally {
    await releaseRoom(env, diagramId, identity);
  }
}
