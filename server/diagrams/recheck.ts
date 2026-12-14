import type { ApiContext } from '../context.ts';
import { EDITABLE_SPACES } from './access.ts';
import { hasDiagramRooms, notifyRoomAccessChanged } from './realtime.ts';

type Scope = { user: number } | { project: number } | { space: string };
type Context = Pick<ApiContext, 'env' | 'ctx'>;

/**
 * Snapshot IDs before a permission change. Account or project deletion can erase
 * the membership rows needed to find the rooms. Queue rechecks only after the
 * mutation succeeds. Each room still authorizes every incoming and outgoing edit.
 */
export async function snapshotRooms({ env, ctx }: Context, scope: Scope) {
  if (!hasDiagramRooms(env)) return undefined;
  const [predicate, value] =
    'user' in scope
      ? [`space_id IN (${EDITABLE_SPACES})`, scope.user]
      : 'project' in scope
        ? ['space_id IN (SELECT id FROM diagram_spaces WHERE project_id=?)', scope.project]
        : ['space_id=?', scope.space];
  const { results } = await env.DB.prepare(
    `SELECT id FROM diagrams
    WHERE write_mode='room' AND archived_at IS NULL AND ${predicate}
    ORDER BY updated_at DESC, id DESC`
  )
    .bind(value)
    .all<{ id: string }>();
  return () => {
    if (results.length) ctx.waitUntil(refresh(env, results));
  };
}

async function refresh(env: unknown, rooms: { id: string }[]) {
  // Bound concurrent subrequests; a failed recheck must not skip later rooms.
  let failed = 0;
  for (let start = 0; start < rooms.length; start += 5) {
    const outcomes = await Promise.allSettled(rooms.slice(start, start + 5).map(({ id }) => notifyRoomAccessChanged(env, id)));
    failed += outcomes.filter((result) => result.status === 'rejected').length;
  }
  if (failed) throw new Error(`Diagram access refresh failed for ${failed} room(s)`);
}
