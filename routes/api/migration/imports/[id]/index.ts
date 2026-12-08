import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext, digitsParam } from '#server/context.ts';
import { findImport, importStatus } from '#server/import-api.ts';

// Import API: the state of one import and how much it has imported
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const found = await findImport(env.DB, user, digitsParam(c, 'id'), { write: false });
  if (found.denied) return found.denied;
  return importStatus(env.DB, found.record);
});
