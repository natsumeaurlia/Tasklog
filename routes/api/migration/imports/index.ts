import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, parseBody } from '#server/http.ts';
import { startImport } from '#server/import-api.ts';
import type { RequestBody } from '#server/types.ts';

// Import API: create the project from an export's header, or resume the import of the same source project
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const body = ((await parseBody(request)) as RequestBody | null) ?? {};
  try {
    return await startImport(env.DB, user, body);
  } catch (e) {
    return error((e as Error).message, 400, 'IMPORT_FAILED');
  }
});
