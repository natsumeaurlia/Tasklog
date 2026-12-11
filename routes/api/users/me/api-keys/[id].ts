import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { refuseApiKey, requireAuth } from '#server/auth.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { apiKeys } from '#server/schema.ts';

/** Deletes one of the caller's own keys. Another user's key answers 404 like a key that does not exist. */
export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const keyRefused = refuseApiKey(request);
  if (keyRefused) return keyRefused;
  const db = orm(env.DB);
  const key = await db
    .select({ id: apiKeys.id, memo: apiKeys.memo })
    .from(apiKeys)
    .where(and(eq(apiKeys.id, Number(id)), eq(apiKeys.user_id, user.id)))
    .get();
  if (!key) return error('APIキーが見つかりません', 404, 'NOT_FOUND');
  await db.delete(apiKeys).where(eq(apiKeys.id, key.id));
  await recordAuditLog(env.DB, { user, action: 'APIキーを削除', category: 'security', target: key.memo || `#${key.id}`, request });
  return json({ ok: true });
});
