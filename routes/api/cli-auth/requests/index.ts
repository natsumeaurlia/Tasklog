import { defineHandler } from 'void';
import { startCliAuth } from '#server/cli-auth.ts';
import { apiContext } from '#server/context.ts';
import { parseBody } from '#server/http.ts';

/** Starts a CLI sign-in with `{ client_name?, client_version? }`. Anyone may start one; only a signed-in browser approves it. */
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  return startCliAuth(env.DB, request, await parseBody(request));
});
