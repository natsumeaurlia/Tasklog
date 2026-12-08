import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext, digitsParam } from '#server/context.ts';
import { completeMultipart, findImport } from '#server/import-api.ts';

// Import API: join the parts of a large attachment
export const POST = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const found = await findImport(env.DB, user, digitsParam(c, 'id'), { write: true });
  if (found.denied) return found.denied;
  return completeMultipart(env, user, found.record, digitsParam(c, 'upload'));
});
