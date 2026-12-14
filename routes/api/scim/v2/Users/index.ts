import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import {
  SCIM_USER_COLUMNS,
  createUser,
  requireScimToken,
  resourceChanges,
  scimBody,
  scimError,
  scimJson,
  userResource,
} from '#server/scim.ts';
import type { ScimUser } from '#server/scim.ts';

const MAX_PAGE = 200;

/** The value of a `userName eq "..."` filter, the one filter identity providers use to look a user up. */
function userNameFilter(filter: string): string | null {
  const quoted = /^\s*userName\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i.exec(filter)?.[1];
  if (!quoted) return null;
  try {
    return String(JSON.parse(quoted));
  } catch {
    return null;
  }
}

function positiveInt(text: string | null, fallback: number): number {
  return text && /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : fallback;
}

// SCIM 2.0 Users collection: GET lists or looks up by userName, POST provisions a user.
export const GET = defineHandler(async (c) => {
  const denied = await requireScimToken(c);
  if (denied) return denied;
  const { env, url } = apiContext(c);
  const filter = url.searchParams.get('filter');
  const userName = filter === null ? null : userNameFilter(filter);
  if (filter !== null && userName === null) return scimError(400, 'Only the filter userName eq "<email>" is supported.', 'invalidFilter');

  const startIndex = positiveInt(url.searchParams.get('startIndex'), 1);
  const count = Math.min(positiveInt(url.searchParams.get('count'), 100), MAX_PAGE);
  const where = userName === null ? 'WHERE import_staging = 0' : 'WHERE import_staging = 0 AND LOWER(email) = ?';
  const params = userName === null ? [] : [userName.toLowerCase()];
  const [totalRes, usersRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS c FROM users ${where}`).bind(...params),
    env.DB.prepare(`SELECT ${SCIM_USER_COLUMNS} FROM users ${where} ORDER BY id ASC LIMIT ? OFFSET ?`).bind(
      ...params,
      count,
      startIndex - 1
    ),
  ]);
  const total = totalRes.results[0] as { c: number } | undefined;
  const results = usersRes.results as ScimUser[];
  return scimJson({
    schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
    totalResults: total?.c ?? 0,
    startIndex,
    itemsPerPage: results.length,
    Resources: results.map((u) => userResource(u, url.origin)),
  });
});

export const POST = defineHandler(async (c) => {
  const denied = await requireScimToken(c);
  if (denied) return denied;
  const { request, env, url } = apiContext(c);
  const body = await scimBody(request);
  if (!body) return scimError(400, 'The request body must be a SCIM User resource in JSON.', 'invalidSyntax');
  const created = await createUser(env.DB, resourceChanges(body), request);
  if (created instanceof Response) return created;
  const resource = userResource(created, url.origin);
  return scimJson(resource, 201, { Location: resource.meta.location });
});
