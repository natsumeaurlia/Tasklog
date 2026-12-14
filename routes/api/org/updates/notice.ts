import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { updates } from '#server/updates.ts';

export const POST = defineHandler((c) => {
  const { denied } = requireSession(c.get('currentUser'), c.req.raw);
  if (denied) return denied;
  return updates(apiContext(c), 'notice');
});
