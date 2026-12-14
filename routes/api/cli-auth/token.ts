import { defineHandler } from 'void';
import { pollCliAuth } from '#server/cli-auth.ts';
import { apiContext } from '#server/context.ts';
import { parseBody } from '#server/http.ts';

/** The CLI polls with `{ device_code }` and receives its API key once the sign-in is approved. */
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  return pollCliAuth(env.DB, request, await parseBody(request));
});
