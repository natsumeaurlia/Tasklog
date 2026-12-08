import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext, digitsParam } from '#server/context.ts';
import { parseBody } from '#server/http.ts';
import { findImport, startMultipart } from '#server/import-api.ts';
import type { RequestBody } from '#server/types.ts';

// Import API: start or resume the upload of an attachment larger than one request
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const found = await findImport(env.DB, user, digitsParam(c, 'id'), { write: true });
  if (found.denied) return found.denied;
  const body = ((await parseBody(request)) as RequestBody | null) ?? {};
  return startMultipart(env, found.record, body);
});
