import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext, digitsParam } from '#server/context.ts';
import { findImport, importAttachment } from '#server/import-api.ts';

// Import API: one attachment, the request body being the file
export const PUT = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const found = await findImport(env.DB, user, digitsParam(c, 'id'), { write: true });
  if (found.denied) return found.denied;
  return importAttachment(env, user, found.record, request);
});
