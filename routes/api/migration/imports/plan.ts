import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { parseBody } from '#server/http.ts';
import { planImport } from '#server/import-api.ts';
import type { RequestBody } from '#server/types.ts';

// Import API: what an import would link and create, without writing
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const body = ((await parseBody(request)) as RequestBody | null) ?? {};
  return planImport(env.DB, user, body);
});
