import { defineHandler } from 'void';
import { requireSession, requestSession } from '#server/auth.ts';
import { apiContext, apiNotFound } from '#server/context.ts';
import { diagramsEnabled, roomAccess } from '#server/diagrams/access.ts';
import { hasDiagramRooms, openRoom } from '#server/diagrams/realtime.ts';
import { error } from '#server/http.ts';

export const GET = defineHandler(async (c) => {
  const { request, env, user } = apiContext(c);
  const auth = requireSession(user, request);
  if (auth.denied) return auth.denied;
  if (!diagramsEnabled(env) || !hasDiagramRooms(env) || auth.user.link) return apiNotFound(c);
  const id = c.req.param('id');
  if (!id) return apiNotFound(c);
  const session = await requestSession(request, env.DB, auth.user.id);
  if (!session) return error('ログインが必要です', 401, 'UNAUTHORIZED');
  const access = await roomAccess(env.DB, id, auth.user.id);
  if (!access) return apiNotFound(c);
  if (!access.canEdit) return error('図の編集権限がありません', 403, 'FORBIDDEN');
  if (access.write_mode !== 'room' || access.format !== 'scene') return error('共同編集の対象外です', 409, 'CONFLICT');
  return openRoom(env, request, id, auth.user.id, session.id, access.epoch);
});
