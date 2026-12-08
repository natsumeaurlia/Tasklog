import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext, digitsParam } from '#server/context.ts';
import { findImport, importRefs } from '#server/import-api.ts';

// Import API: the source keys an import has recorded, a page at a time
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const found = await findImport(env.DB, user, digitsParam(c, 'id'), { write: false });
  if (found.denied) return found.denied;
  return importRefs(env.DB, found.record, url.searchParams);
});
