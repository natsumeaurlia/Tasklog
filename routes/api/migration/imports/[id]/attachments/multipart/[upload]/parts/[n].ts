import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext, digitsParam } from '#server/context.ts';
import { findImport, uploadPart } from '#server/import-api.ts';

// Import API: one part of a large attachment
export const PUT = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const found = await findImport(env.DB, user, digitsParam(c, 'id'), { write: true });
  if (found.denied) return found.denied;
  return uploadPart(env, found.record, digitsParam(c, 'upload'), digitsParam(c, 'n'), request);
});
