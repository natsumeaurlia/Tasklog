import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound } from '#server/context.ts';
import { inboxPage } from '#server/notification-inbox.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (user.link || user.connector) return apiNotFound(c);
  return inboxPage(c, user);
});
