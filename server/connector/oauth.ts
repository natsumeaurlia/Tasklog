import { hmacSha256Hex, randomHex, requestSession } from '../auth.ts';
import { diagramsEnabled } from '../diagrams/access.ts';
import { error, json, parseBody } from '../http.ts';
import { visibleProjects } from '../projects.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from '../rate-limit.ts';
import { constantTimeEqual } from '../totp.ts';
import type { AuthUser } from '../types.ts';
import { eventOrigins, type EventEnv as ConnectorEnv } from './webhook.ts';

export const RESOURCE_PATH = '/api/connector/mcp';
const SCOPES = [
  'tasks:read',
  'tasks:write',
  'content:read',
  'content:write',
  'diagrams:read',
  'diagrams:write',
  'items:delete',
  'events:subscribe',
  'memory:read',
  'memory:propose',
  'skills:read',
  'offline_access',
];
const CODE_MS = 5 * 60_000;
const ACCESS_SECONDS = 3600;
const REFRESH_MS = 90 * 86400_000;
const utf8 = new TextEncoder();
const scopesFor = (env: ConnectorEnv) =>
  SCOPES.filter((scope) => {
    if (scope === 'events:subscribe') return eventOrigins(env).length > 0;
    return !scope.startsWith('diagrams:') || diagramsEnabled(env);
  });
export const configured = (env: ConnectorEnv) => (env.MCP_CONNECTOR_SECRET?.length ?? 0) >= 32;
export const unavailable = () => error('このスペースでは AI 連携の設定が完了していません。', 503, 'CONNECTOR_DISABLED');
const invalid = (code = 'invalid_request') => json({ error: code }, 400);

export function metadata(env: ConnectorEnv, url: URL): Response | null {
  const origin = url.origin;
  const resource = origin + RESOURCE_PATH;
  const base = '/.well-known/oauth-protected-resource';
  if (url.pathname === base || url.pathname === base + RESOURCE_PATH) {
    return json({ resource, authorization_servers: [origin], scopes_supported: scopesFor(env), bearer_methods_supported: ['header'] });
  }
  if (url.pathname !== '/.well-known/oauth-authorization-server') return null;
  return json({
    issuer: origin,
    authorization_endpoint: origin + '/connect',
    token_endpoint: origin + '/api/connector/token',
    registration_endpoint: origin + '/api/connector/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    scopes_supported: scopesFor(env),
  });
}

export function challenge(env: ConnectorEnv, origin: string): Response {
  return error('Tasklog に接続してください。', 401, 'UNAUTHORIZED', {
    'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${RESOURCE_PATH}", scope="${scopesFor(env).join(' ')}"`,
  });
}

export function digest(env: ConnectorEnv, text: string) {
  return hmacSha256Hex(env.MCP_CONNECTOR_SECRET!, text);
}

function clientName(uri: string) {
  if (/^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[\w-]+)$/.test(uri)) return 'ChatGPT';
  if (uri === 'https://claude.ai/api/mcp/auth_callback') return 'Claude';
  return null;
}

async function publicLimit(env: ConnectorEnv, request: Request) {
  if (!configured(env)) return unavailable();
  const limit = await consumeRateLimit(env.DB, { key: 'connector:' + clientRateKey(request), limit: 120, windowSec: 60 });
  return limit.allowed ? null : rateLimitError(limit.retryAfterSec);
}

// A public client is bound to exactly one supported redirect. No untrusted client metadata is fetched or stored.
export async function register(env: ConnectorEnv, request: Request) {
  const limited = await publicLimit(env, request);
  if (limited) return limited;
  const { redirect_uris: redirects, token_endpoint_auth_method: method } = await parseBody(request);
  if (!Array.isArray(redirects) || redirects.length !== 1 || typeof redirects[0] !== 'string' || !clientName(redirects[0]))
    return invalid('invalid_redirect_uri');
  if (method && method !== 'none') return invalid('invalid_client_metadata');
  return json(
    {
      client_id: await digest(env, 'client:' + redirects[0]),
      redirect_uris: redirects,
      client_name: clientName(redirects[0]),
      token_endpoint_auth_method: 'none',
      response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'],
    },
    201
  );
}

function hasDuplicateKeys(params: URLSearchParams) {
  const keys = [...params.keys()];
  return new Set(keys).size !== keys.length;
}

export async function authorization(env: ConnectorEnv, url: URL) {
  const q = url.searchParams;
  const redirect = q.get('redirect_uri') ?? '';
  const name = clientName(redirect);
  const id = q.get('client_id') ?? '';
  const pkce = q.get('code_challenge') ?? '';
  const resource = url.origin + RESOURCE_PATH;
  const scope = q.has('scope') ? (q.get('scope') ?? '').split(/\s+/) : SCOPES;
  if (
    !name ||
    !constantTimeEqual(id, await digest(env, 'client:' + redirect)) ||
    q.get('response_type') !== 'code' ||
    q.get('code_challenge_method') !== 'S256' ||
    !/^[\w-]{43}$/.test(pkce) ||
    (q.has('resource') && q.get('resource') !== resource) ||
    !scope.includes('tasks:read') ||
    scope.some((s) => !SCOPES.includes(s)) ||
    hasDuplicateKeys(q)
  )
    return null;
  const supported = scopesFor(env);
  return { name, id, redirect, pkce, resource, scope: scope.filter((s) => supported.includes(s)) };
}

export interface ProjectChoice {
  id: number;
  project_key: string;
  name: string;
  icon_color: string;
}

export function sharedProject(projects: ProjectChoice[], ref: string) {
  const key = ref.toUpperCase();
  return /^\d+$/.test(key) ? projects.find((p) => p.id === Number(key)) : projects.find((p) => p.project_key === key);
}

export async function availableProjects(db: D1Database, user: AuthUser, ids?: string) {
  const visible = visibleProjects(user, 'p.id');
  const filter = ids === undefined ? '' : ' AND p.id IN (SELECT value FROM json_each(?))';
  const rows = await db
    .prepare(
      `SELECT p.id,p.project_key,p.name,p.icon_color FROM projects p WHERE p.archived=0 AND ${visible.sql}${filter} ORDER BY p.name,p.id`
    )
    .bind(...visible.params, ...(ids === undefined ? [] : [ids]))
    .all<ProjectChoice>();
  return rows.results;
}

export async function selectedProjects(db: D1Database, user: AuthUser, ids: unknown) {
  if (!Array.isArray(ids) || !ids.length || !ids.every(Number.isSafeInteger)) return null;
  const projects = JSON.stringify(ids);
  return (await availableProjects(db, user, projects)).length === ids.length ? projects : null;
}

export async function grantAccess(env: ConnectorEnv, request: Request, user: AuthUser) {
  if (!configured(env)) return unavailable();
  const url = new URL(request.url);
  const client = await authorization(env, url);
  const session = await requestSession(request, env.DB, user.id);
  if (!client || !session) return error('接続リクエストが無効です。連携元でやり直してください。', 400);
  const body = await parseBody(request);
  if (body.userId !== user.id) return error('ログイン中のアカウントが変わりました。', 409);
  const callback = new URL(client.redirect);
  callback.searchParams.set('iss', url.origin);
  if (url.searchParams.has('state')) callback.searchParams.set('state', url.searchParams.get('state')!);
  if (body.action === 'deny') {
    callback.searchParams.set('error', 'access_denied');
    return json({ redirect: callback.href, decision: 'deny', client: client.name });
  }
  const projects = body.action === 'allow' && (await selectedProjects(env.DB, user, body.projects));
  if (!projects) return error('共有するプロジェクトを選び直してください。', 400);
  const canWrite = client.scope.includes('tasks:write') && body.write === true;
  const canReadContent = client.scope.includes('content:read') && body.content === true;
  const canWriteContent = canReadContent && client.scope.includes('content:write') && body.contentWrite === true;
  const allowed = new Set(['tasks:read', 'offline_access']);
  if (canWrite) allowed.add('tasks:write');
  if (canReadContent) allowed.add('content:read');
  if (canWriteContent) allowed.add('content:write');
  if (client.scope.includes('diagrams:read') && body.diagrams === true) {
    allowed.add('diagrams:read');
    if (body.diagramsWrite === true) allowed.add('diagrams:write');
  }
  if ((canWrite || canWriteContent) && body.delete === true) allowed.add('items:delete');
  if (body.events === true) allowed.add('events:subscribe');
  // Shared memories are opt-in per connection: a grant made before they existed never reads or proposes one.
  if (body.memoryRead === true) allowed.add('memory:read');
  if (body.memoryPropose === true) allowed.add('memory:propose');
  if (body.skillsRead === true) allowed.add('skills:read');
  const scope = client.scope.filter((s) => allowed.has(s)).join(' ');
  const code = randomHex(32);
  await env.DB.prepare(
    `INSERT INTO mcp_grants (user_id,client_id,client_name,redirect_uri,resource,project_ids,scope,auth_method,code_hash,challenge,access_until,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,0,?)`
  )
    .bind(
      user.id,
      client.id,
      client.name,
      client.redirect,
      client.resource,
      projects,
      scope,
      session.auth_method,
      await digest(env, 'code:' + code),
      client.pkce,
      Date.now() + CODE_MS
    )
    .run();
  callback.searchParams.set('code', code);
  return json({ redirect: callback.href, decision: 'allow', client: client.name });
}

export async function exchange(env: ConnectorEnv, request: Request) {
  const limited = await publicLimit(env, request);
  if (limited) return limited;
  const params = new URLSearchParams(await request.text());
  if (hasDuplicateKeys(params)) return invalid();
  const client = params.get('client_id');
  const resource = new URL(request.url).origin + RESOURCE_PATH;
  const type = params.get('grant_type');
  if (!client || (params.has('resource') && params.get('resource') !== resource)) return invalid('invalid_target');
  const now = Date.now();
  let condition: string;
  let values: string[];
  if (type === 'authorization_code') {
    const verifier = params.get('code_verifier') ?? '';
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return invalid('invalid_grant');
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(verifier)));
    const challenge = btoa(String.fromCharCode(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
    condition = 'code_hash=? AND redirect_uri=? AND challenge=?';
    values = [await digest(env, 'code:' + (params.get('code') ?? '')), params.get('redirect_uri') ?? '', challenge];
  } else if (type === 'refresh_token') {
    condition = 'refresh_hash=?';
    values = [await digest(env, 'refresh:' + (params.get('refresh_token') ?? ''))];
  } else return invalid('unsupported_grant_type');

  // Consuming a code or a rotating refresh token and issuing its successor is a single conditional write.
  const access = 'tlm_' + randomHex(32);
  const refresh = 'tlr_' + randomHex(32);
  const grant = await env.DB.prepare(
    `UPDATE mcp_grants SET code_hash=NULL,challenge=NULL,access_hash=?,
      refresh_hash=CASE WHEN instr(' '||scope||' ',' offline_access ')>0 THEN ? END,access_until=?,
      expires_at=CASE WHEN instr(' '||scope||' ',' offline_access ')>0 THEN ? ELSE ? END
    WHERE client_id=? AND resource=? AND expires_at>? AND ${condition}
    AND EXISTS(SELECT 1 FROM users u WHERE u.id=mcp_grants.user_id AND u.status='active')
    RETURNING scope`
  )
    .bind(
      await digest(env, 'access:' + access),
      await digest(env, 'refresh:' + refresh),
      now + ACCESS_SECONDS * 1000,
      now + REFRESH_MS,
      now + ACCESS_SECONDS * 1000,
      client,
      resource,
      now,
      ...values
    )
    .first<{ scope: string }>();
  if (!grant) return invalid('invalid_grant');
  return json({
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_SECONDS,
    refresh_token: grant.scope.split(' ').includes('offline_access') ? refresh : undefined,
    scope: grant.scope,
  });
}

export interface Connection {
  id: number;
  user: AuthUser;
  scope: string[];
  projects: ProjectChoice[];
  resource: string;
}

export const LIVE_USER = `u.status='active' AND (g.auth_method='sso' OR o.require_mfa=0 OR u.mfa_enabled_at IS NOT NULL)`;

export async function connection(env: ConnectorEnv, request: Request): Promise<Connection | null> {
  const token = /^Bearer (tlm_[a-f0-9]{64})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token || !configured(env)) return null;
  const resource = new URL(request.url).origin + RESOURCE_PATH;
  const row = await env.DB.prepare(
    `SELECT g.id grant_id,g.scope,g.project_ids,g.client_name,u.id,u.user_id,u.email,u.name,u.role,u.avatar_color,u.avatar_url,u.created_at
    FROM mcp_grants g JOIN users u ON u.id=g.user_id JOIN org_settings o ON o.id=1
    WHERE g.access_hash=? AND g.resource=? AND g.access_until>? AND g.expires_at>? AND ${LIVE_USER}`
  )
    .bind(await digest(env, 'access:' + token), resource, Date.now(), Date.now())
    .first<AuthUser & { grant_id: number; scope: string; project_ids: string; client_name: string }>();
  if (!row) return null;
  const { grant_id, scope, project_ids, client_name, ...user } = row;
  return {
    id: grant_id,
    scope: scope.split(' ').filter((s) => !s.startsWith('diagrams:') || diagramsEnabled(env)),
    user: { ...user, connector: { grantId: grant_id, name: client_name } },
    projects: await availableProjects(env.DB, user, project_ids),
    resource,
  };
}
