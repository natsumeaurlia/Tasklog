import { and, count, eq, ne, sql } from 'drizzle-orm';
import type { CloudContext } from 'void';
import { recordAuditLog } from './audit.ts';
import { hashPassword, randomHex, sha256Hex } from './auth.ts';
import { apiContext } from './context.ts';
import { ownsDiagramSpace } from './diagrams/access.ts';
import { nowSql } from './http.ts';
import { resumeCopies, type MemoryEnv } from './memory.ts';
import { orm } from './orm.ts';
import { orgSettings, sessions, users } from './schema.ts';
import { AVATAR_COLORS, deleteUserRow, validEmail } from './users.ts';
import type { UserRow, UserStatus } from './types.ts';

// SCIM 2.0 (RFC 7643 / 7644) user provisioning for identity providers such as Okta and Microsoft Entra ID.
// A SCIM user is a Tasklog account: `userName` is its email and `active` is whether it may sign in.

const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCIM_CONTENT_TYPE = 'application/scim+json';

export type ScimUser = Pick<UserRow, 'id' | 'user_id' | 'email' | 'name' | 'role' | 'status' | 'created_at' | 'updated_at'>;
export const SCIM_USER_COLUMNS = 'id, user_id, email, name, role, status, created_at, updated_at';

export function scimJson(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': SCIM_CONTENT_TYPE, 'Cache-Control': 'no-store', ...headers },
  });
}

/** RFC 7644 3.12 error response. */
export function scimError(status: number, detail: string, scimType?: string): Response {
  return scimJson(
    { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: String(status), detail, ...(scimType && { scimType }) },
    status
  );
}

/** Answers 401 unless SCIM is switched on and the request carries the organization's current bearer token. */
export async function requireScimToken(c: CloudContext): Promise<Response | null> {
  const { request, env } = apiContext(c);
  const org = await orm(env.DB)
    .select({ scim_enabled: orgSettings.scim_enabled, scim_token_hash: orgSettings.scim_token_hash })
    .from(orgSettings)
    .where(eq(orgSettings.id, 1))
    .get();
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  if (!org?.scim_enabled || !org.scim_token_hash || !bearer || (await sha256Hex(bearer)) !== org.scim_token_hash) {
    return scimError(401, 'SCIM is disabled or the bearer token is not valid.');
  }
  return null;
}

/** The request body as a JSON object. Identity providers send `application/scim+json`, which parseBody does not read. */
export async function scimBody(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isoTime(sqlTime: string): string {
  return `${sqlTime.replace(' ', 'T')}Z`;
}

export function userResource(user: ScimUser, origin: string) {
  return {
    schemas: [USER_SCHEMA],
    id: String(user.id),
    userName: user.email,
    name: { formatted: user.name },
    displayName: user.name,
    emails: [{ value: user.email, type: 'work', primary: true }],
    active: user.status === 'active',
    meta: {
      resourceType: 'User',
      created: isoTime(user.created_at),
      lastModified: isoTime(user.updated_at),
      location: `${origin}/api/scim/v2/Users/${user.id}`,
    },
  };
}

/** What a create, replace or patch asks to change. Attributes Tasklog does not keep are left out. */
export interface UserChanges {
  email?: string;
  name?: string;
  givenName?: string;
  familyName?: string;
  active?: boolean;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  return undefined;
}

function primaryEmail(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const emails = value.filter((e): e is { value: string; primary?: unknown } => typeof e?.value === 'string');
  return (emails.find((e) => e.primary === true) ?? emails.at(0))?.value;
}

/** Applies one attribute, addressed by its SCIM path, to the changes. Unknown paths change nothing. */
function applyAttribute(changes: UserChanges, path: string, value: unknown): void {
  const key = path.toLowerCase();
  const str = typeof value === 'string' ? value.trim() : undefined;
  if (key === 'active') changes.active = asBoolean(value);
  else if (key === 'username') changes.email = str;
  else if (key === 'displayname' || key === 'name.formatted') changes.name = str || changes.name;
  else if (key === 'name.givenname') changes.givenName = str;
  else if (key === 'name.familyname') changes.familyName = str;
  else if (key === 'emails') changes.email ??= primaryEmail(value);
  else if (/^emails\[.*\]\.value$/.test(key)) changes.email ??= str;
  else if (key === 'name' && value !== null && typeof value === 'object') {
    for (const [sub, subValue] of Object.entries(value)) applyAttribute(changes, `name.${sub}`, subValue);
  }
}

/** The changes of a full User resource, as POST and PUT send it. */
export function resourceChanges(body: Record<string, unknown>): UserChanges {
  const changes: UserChanges = {};
  for (const [path, value] of Object.entries(body)) applyAttribute(changes, path, value);
  return changes;
}

/**
 * The changes of a PatchOp (RFC 7644 3.5.2). Okta sends `{op: "replace", value: {active: false}}` without a path;
 * Microsoft Entra ID sends `{op: "Replace", path: "active", value: "False"}`. Both read the same here.
 */
export function patchChanges(body: Record<string, unknown>): UserChanges | null {
  if (!Array.isArray(body.Operations)) return null;
  const changes: UserChanges = {};
  for (const operation of body.Operations as unknown[]) {
    if (operation === null || typeof operation !== 'object') return null;
    const { op, path, value } = operation as Record<string, unknown>;
    const kind = String(op).toLowerCase();
    if (kind !== 'add' && kind !== 'replace' && kind !== 'remove') return null;
    if (kind === 'remove') continue;
    if (typeof path === 'string') applyAttribute(changes, path, value);
    else if (value !== null && typeof value === 'object') Object.assign(changes, resourceChanges(value as Record<string, unknown>));
  }
  return changes;
}

/** The display name the changes describe, family name first as Japanese names are written. */
function changedName(changes: UserChanges): string | undefined {
  return changes.name || [changes.familyName, changes.givenName].filter(Boolean).join(' ') || undefined;
}

export async function findUser(db: D1Database, id: string): Promise<ScimUser | null> {
  return /^\d+$/.test(id)
    ? db.prepare(`SELECT ${SCIM_USER_COLUMNS} FROM users WHERE id = ? AND import_staging = 0`).bind(Number(id)).first<ScimUser>()
    : null;
}

async function emailConflict(db: D1Database, email: string, exceptId = 0): Promise<Response | null> {
  const where = and(eq(sql`LOWER(${users.email})`, email.toLowerCase()), ne(users.id, exceptId));
  const row = await orm(db).select({ staged: users.import_staging }).from(users).where(where).get();
  if (!row) return null;
  if (!row.staged) return scimError(409, `A user with userName ${email} already exists.`, 'uniqueness');
  const retry = scimError(503, 'An import has reserved this userName. Search again before retrying.');
  retry.headers.set('Retry-After', '60');
  return retry;
}

// Another request can reserve the same address (and login ID) after the initial check.
async function recheckEmailConflict(error: unknown, db: D1Database, email: string, exceptId = 0): Promise<Response> {
  if (error instanceof Error && /UNIQUE constraint failed: users\.(email|user_id)\b/i.test(error.message)) {
    const conflict = await emailConflict(db, email, exceptId);
    if (conflict) return conflict;
  }
  throw error;
}

/** A free login ID from the email's local part, made unique with a suffix when it is taken. */
async function freeUserId(db: D1Database, email: string): Promise<string> {
  const base =
    email
      .split('@')[0]
      .toLowerCase()
      .replace(/[^a-z0-9_.-]/g, '')
      .slice(0, 24) || 'user';
  for (let candidate = base; ; candidate = `${base}-${randomHex(3)}`) {
    if (!(await orm(db).select({ id: users.id }).from(users).where(eq(users.user_id, candidate)).get())) return candidate;
  }
}

/** Refuses to take the space's last active admin away, which would leave nobody able to administer it. */
async function lastActiveAdmin(db: D1Database, user: ScimUser): Promise<boolean> {
  if (user.role !== 'admin' || user.status !== 'active') return false;
  const row = await orm(db)
    .select({ c: count() })
    .from(users)
    .where(and(eq(users.role, 'admin'), eq(users.status, 'active')))
    .get();
  return (row?.c ?? 0) <= 1;
}

export async function createUser(db: D1Database, changes: UserChanges, request: Request): Promise<ScimUser | Response> {
  const email = changes.email?.toLowerCase();
  if (!validEmail(email)) return scimError(400, 'userName must be the email address of the user.', 'invalidValue');
  const conflict = await emailConflict(db, email);
  if (conflict) return conflict;
  const status: UserStatus = changes.active === false ? 'suspended' : 'active';
  const name = changedName(changes) || email.split('@')[0];
  const res = await orm(db)
    .insert(users)
    .values({
      user_id: await freeUserId(db, email),
      email,
      name,
      password_hash: await hashPassword(randomHex(16)),
      role: 'member',
      status,
      avatar_color: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)],
    })
    .run()
    .catch((err: unknown) => recheckEmailConflict(err, db, email));
  if (res instanceof Response) return res;
  await recordAuditLog(db, { action: 'SCIMでユーザーを作成', category: 'user', target: email, request });
  return (await findUser(db, String(res.meta.last_row_id)))!;
}

/**
 * Applies changes to an existing user. Deactivating makes the account `suspended` and ends its sessions. Every sign-in
 * path and session check requires `active`. Reactivating returns it to `active`, with the copies of its memories outside
 * D1 that suspension removed, and a space administrator can do the same from the Organization Users tab.
 */
export async function updateUser(env: MemoryEnv, user: ScimUser, changes: UserChanges, request: Request): Promise<ScimUser | Response> {
  const db = env.DB;
  const email = changes.email?.toLowerCase();
  if (email !== undefined && email !== user.email && !validEmail(email))
    return scimError(400, 'userName must be the email address of the user.', 'invalidValue');
  if (email && email !== user.email) {
    const conflict = await emailConflict(db, email, user.id);
    if (conflict) return conflict;
  }
  const deactivate = changes.active === false && user.status === 'active';
  if (deactivate && (await lastActiveAdmin(db, user))) {
    return scimError(400, 'The last active admin of the space cannot be deactivated.', 'mutability');
  }
  const status: UserStatus = changes.active === undefined ? user.status : changes.active ? 'active' : 'suspended';
  const name = changedName(changes) || user.name;
  const res = await orm(db)
    .update(users)
    .set({
      email: email || user.email,
      name,
      status,
      updated_at: nowSql(),
      ...(status === 'active' && { invite_token_hash: null, invite_expires_at: null }),
    })
    .where(eq(users.id, user.id))
    .run()
    .catch((err: unknown) => recheckEmailConflict(err, db, email || user.email, user.id));
  if (res instanceof Response) return res;
  if (deactivate) await orm(db).delete(sessions).where(eq(sessions.user_id, user.id));
  if (status === 'active' && user.status === 'suspended') await resumeCopies(env, user.id);
  if (status !== user.status) {
    const action = status === 'active' ? 'SCIMでユーザーを有効化' : 'SCIMでユーザーを無効化';
    await recordAuditLog(db, { action, category: 'user', target: email || user.email, request });
  } else if ((email || user.email) !== user.email || name !== user.name) {
    await recordAuditLog(db, { action: 'SCIMでユーザーを更新', category: 'user', target: email || user.email, request });
  }
  return (await findUser(db, String(user.id)))!;
}

export async function deleteUser(db: D1Database, user: ScimUser, request: Request): Promise<Response | null> {
  if (await lastActiveAdmin(db, user)) return scimError(400, 'The last active admin of the space cannot be deleted.', 'mutability');
  if (await ownsDiagramSpace(db, user.id)) return scimError(409, 'Transfer diagram spaces before deleting their owner.', 'mutability');
  await deleteUserRow(db, user.id);
  await recordAuditLog(db, { action: 'SCIMでユーザーを削除', category: 'user', target: user.email, request });
  return null;
}
