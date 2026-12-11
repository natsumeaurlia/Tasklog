import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { error, json, parseBody } from '#server/http.ts';
import { getUserNotificationMode, parseNotificationMode, setUserNotificationMode } from '#server/notification-prefs.ts';

// GET /api/notifications/preferences
export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const mode = await getUserNotificationMode(c.env.DB, user.id);
  return json({ mode });
});

// PATCH /api/notifications/preferences
export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(c.req.raw);
  const mode = parseNotificationMode(body.mode);
  if (!mode) {
    return error("mode は 'all' または 'mentions_only' を指定してください", 400, 'INVALID_BODY');
  }
  await setUserNotificationMode(c.env.DB, user.id, mode);
  return json({ mode });
});
