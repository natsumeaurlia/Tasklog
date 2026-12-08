import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { decideCliAuthRequest, showCliAuthRequest } from '#server/cli-auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { parseBody } from '#server/http.ts';

/** The CLI sign-in a user code names, for the approval screen. */
export const GET = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireSession(c.get('currentUser'), request);
  if (denied) return denied;
  return showCliAuthRequest(env.DB, user, rawParam(c, 'code'));
});

/** Approves or denies the CLI sign-in a user code names. */
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireSession(c.get('currentUser'), request);
  if (denied) return denied;
  return decideCliAuthRequest(env.DB, user, request, rawParam(c, 'code'), await parseBody(request));
});
