import { defineHandler } from 'void';
import { eventRequest } from '#server/connector/events.ts';
import { challenge, connection as requireConnection } from '#server/connector/oauth.ts';
import { connectorInstructions, scopedTransport, taskOperations, toolScopes } from '#server/connector/tools.ts';
import { json } from '#server/http.ts';
import { createMcpServer, PARSE_ERROR } from '../../../spec/mcp.ts';
import { VERSION } from '../../../spec/version.ts';
import { inProcessTransport } from '../mcp.ts';

const routes = {
  'api/diagrams/index.ts': () => import('../diagrams/index.ts'),
  'api/diagrams/templates/index.ts': () => import('../diagrams/templates/index.ts'),
  'api/diagrams/templates/[template].ts': () => import('../diagrams/templates/[template].ts'),
  'api/diagrams/compose.ts': () => import('../diagrams/compose.ts'),
  'api/diagrams/[id]/index.ts': () => import('../diagrams/[id]/index.ts'),
  'api/diagrams/[id]/content.ts': () => import('../diagrams/[id]/content.ts'),
  'api/diagrams/[id]/revisions/index.ts': () => import('../diagrams/[id]/revisions/index.ts'),
  'api/projects/[key]/index.ts': () => import('../projects/[key]/index.ts'),
  'api/projects/[key]/issues/index.ts': () => import('../projects/[key]/issues/index.ts'),
  'api/issues/[key]/index.ts': () => import('../issues/[key]/index.ts'),
  'api/issues/[key]/comments/index.ts': () => import('../issues/[key]/comments/index.ts'),
  'api/issues/[key]/comments/[id].ts': () => import('../issues/[key]/comments/[id].ts'),
  'api/projects/[key]/wikis/index.ts': () => import('../projects/[key]/wikis/index.ts'),
  'api/projects/[key]/wikis/[...wiki].ts': () => import('../projects/[key]/wikis/[...wiki].ts'),
  'api/projects/[key]/documents/index.ts': () => import('../projects/[key]/documents/index.ts'),
  'api/projects/[key]/documents/[id].ts': () => import('../projects/[key]/documents/[id].ts'),
  'api/projects/[key]/files/index.ts': () => import('../projects/[key]/files/index.ts'),
  'api/projects/[key]/files/folder.ts': () => import('../projects/[key]/files/folder.ts'),
  'api/projects/[key]/files/upload.ts': () => import('../projects/[key]/files/upload.ts'),
  'api/attachments/[id]/index.ts': () => import('../attachments/[id]/index.ts'),
  'api/attachments/[id]/download.ts': () => import('../attachments/[id]/download.ts'),
  'api/memories/index.ts': () => import('../memories/index.ts'),
  'api/memories/recall.ts': () => import('../memories/recall.ts'),
  'api/memories/[id]/index.ts': () => import('../memories/[id]/index.ts'),
  'api/memories/[id]/usage.ts': () => import('../memories/[id]/usage.ts'),
  'api/brain/context.ts': () => import('../brain/context.ts'),
  'api/brain/skills/index.ts': () => import('../brain/skills/index.ts'),
  'api/brain/skills/[id]/index.ts': () => import('../brain/skills/[id]/index.ts'),
  'api/brain/skills/[id]/report.ts': () => import('../brain/skills/[id]/report.ts'),
};

export const POST = defineHandler(async (c) => {
  const request = c.req.raw;
  const grant = await requireConnection(c.env, request);
  if (!grant) return challenge(c.env, new URL(request.url).origin);
  let message: unknown;
  try {
    message = await request.json();
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return json(PARSE_ERROR, 400);
  }
  const answer = createMcpServer({
    version: VERSION,
    oauthScopes: toolScopes,
    instructions: connectorInstructions(grant.scope),
    operations: taskOperations(grant.scope),
    transport: scopedTransport(c.env.DB, grant, inProcessTransport(c, grant.user, routes)),
    events: grant.scope.includes('events:subscribe') ? (method, params) => eventRequest(c.env, grant, method, params, request) : undefined,
  });
  const result = await answer(message);
  return result ? json(result) : new Response(null, { status: 202 });
});

const unsupported = defineHandler(async (c) => {
  const grant = await requireConnection(c.env, c.req.raw);
  if (!grant) return challenge(c.env, new URL(c.req.url).origin);
  return new Response(null, { status: 405, headers: { Allow: 'POST' } });
});

export const GET = unsupported;
export const DELETE = unsupported;
