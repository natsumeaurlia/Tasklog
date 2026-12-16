import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { snapshotRooms } from '#server/diagrams/recheck.ts';
import {
  deleteUser,
  findUser,
  patchChanges,
  requireScimToken,
  resourceChanges,
  scimBody,
  scimError,
  scimJson,
  updateUser,
  userResource,
} from '#server/scim.ts';
import type { ScimUser, UserChanges } from '#server/scim.ts';

/** Checks the token, then finds the user the URL names. */
async function scimTarget(c: CloudContext): Promise<{ denied: Response; user: null } | { denied: null; user: ScimUser }> {
  const denied = await requireScimToken(c);
  if (denied) return { denied, user: null };
  const user = await findUser(c.env.DB, rawParam(c, 'id'));
  if (!user) return { denied: scimError(404, 'User not found.'), user: null };
  return { denied: null, user };
}

/** Reads the body with `read`, applies it to the user and answers with the updated resource. */
async function changeUser(c: CloudContext, read: (body: Record<string, unknown>) => UserChanges | null): Promise<Response> {
  const { denied, user } = await scimTarget(c);
  if (denied) return denied;
  const { request, env, url } = apiContext(c);
  const body = await scimBody(request);
  const changes = body && read(body);
  if (!changes) return scimError(400, 'The request body is not a valid SCIM request.', 'invalidSyntax');
  const refresh = changes.active === false && user.status === 'active' ? await snapshotRooms(apiContext(c), { user: user.id }) : undefined;
  try {
    const updated = await updateUser(env.DB, user, changes, request);
    return updated instanceof Response ? updated : scimJson(userResource(updated, url.origin));
  } finally {
    refresh?.();
  }
}

// SCIM 2.0 User resource: GET reads, PUT replaces, PATCH changes attributes (`active: false` deactivates), DELETE removes.
export const GET = defineHandler(async (c) => {
  const { denied, user } = await scimTarget(c);
  if (denied) return denied;
  return scimJson(userResource(user, apiContext(c).url.origin));
});

export const PUT = defineHandler((c) => changeUser(c, resourceChanges));

export const PATCH = defineHandler((c) => changeUser(c, patchChanges));

export const DELETE = defineHandler(async (c) => {
  const { denied, user } = await scimTarget(c);
  if (denied) return denied;
  const refresh = await snapshotRooms(apiContext(c), { user: user.id });
  try {
    const error = await deleteUser(c.env.DB, user, c.req.raw);
    return error ?? new Response(null, { status: 204 });
  } finally {
    refresh?.();
  }
});
