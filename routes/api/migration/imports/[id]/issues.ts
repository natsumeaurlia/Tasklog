import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext, digitsParam } from '#server/context.ts';
import { findImport, importIssueChunk } from '#server/import-api.ts';

// Import API: one request of issues with their comments and checklists
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const found = await findImport(env.DB, user, digitsParam(c, 'id'), { write: true });
  if (found.denied) return found.denied;
  return importIssueChunk(env.DB, user, found.record, await request.text());
});
