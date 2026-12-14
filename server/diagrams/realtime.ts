import { getClientIp } from '../ip-guard.ts';
import { error } from '../http.ts';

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
}

function control(env: unknown, diagramId: string, command: string, input: object) {
  return stub(env, diagramId).fetch('https://room.internal/' + command, { method: 'POST', body: JSON.stringify({ diagramId, ...input }) });
}

export async function notifyRoomAccessChanged(env: unknown, diagramId: string): Promise<void> {
  if (!(env as RoomEnvironment).DIAGRAM_ROOMS) return;
  const answer = await control(env, diagramId, 'recheck', {});
  if (!answer.ok) throw new Error('Diagram access refresh failed');
}

async function release(env: unknown, diagramId: string, identity: object) {
  const response = await control(env, diagramId, 'release', identity);
  if (!response.ok) throw new Error('Diagram pause could not be released');
}

/** Freeze accepted updates before the caller performs the head + epoch compare-and-swap. */
export async function withRoomPaused<T>(
  env: unknown,
  diagramId: string,
  actor: number,
  epoch: number,
  callback: (checkpoint: Checkpoint) => Promise<T>,
  requestId: string = crypto.randomUUID()
): Promise<T> {
  const identity = { actor, epoch, requestId };
  const result = await control(env, diagramId, 'pause', identity);
  if (!result.ok) throw new Error('Diagram cannot be paused');
  try {
    const checkpoint = await result.json<Checkpoint>();
    return await callback(checkpoint);
  } finally {
    // An interrupted switch is fail-closed; the same server operation ID can resume it.
    await release(env, diagramId, identity);
  }
}
