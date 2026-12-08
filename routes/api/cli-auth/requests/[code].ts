import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { refuseApiKey, requireAuth } from '#server/auth.ts';
import type { AuthGuard } from '#server/auth.ts';
import { decideCliAuthRequest, showCliAuthRequest } from '#server/cli-auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { parseBody } from '#server/http.ts';

/** A signed-in browser session: an API key cannot approve the issue of another key. */
function sessionGuard(c: CloudContext): AuthGuard {
  const guard = requireAuth(c.get('currentUser'));
  if (guard.denied) return guard;
  const keyRefused = refuseApiKey(c.req.raw);
  return keyRefused ? { denied: keyRefused, user: null } : guard;
}

/** The CLI sign-in a user code names, for the approval screen. */
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = sessionGuard(c);
  if (denied) return denied;
  return showCliAuthRequest(env.DB, user, rawParam(c, 'code'));
});

/** Approves or denies the CLI sign-in a user code names. */
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = sessionGuard(c);
  if (denied) return denied;
  return decideCliAuthRequest(env.DB, user, request, rawParam(c, 'code'), await parseBody(request));
});
