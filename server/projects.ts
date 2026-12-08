import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { requireAuth } from './auth.ts';
import { apiContext, apiNotFound, digitsParam, rawParam } from './context.ts';
import { getProjectByKeyOrId } from './db.ts';
import { error, isValidHexColor, json, parseBody } from './http.ts';
import type { AuthUser, ProjectRow, RequestBody, UserRole } from './types.ts';

/**
 * What a user may do in one project: a space admin acts as a project admin everywhere,
 * everyone else holds the role of their `project_members` row, and null means no access.
 */
export async function projectRole(db: D1Database, user: AuthUser, projectId: number): Promise<UserRole | null> {
  if (user.role === 'admin') return 'admin';
  const row = await db
    .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
    .bind(projectId, user.id)
    .first<{ role: UserRole }>();
  return roleFromMembership(user, row?.role ?? null);
}

/** `projectRole` for a caller that read the user's `project_members.role` (null without a row) along with other rows. */
export function roleFromMembership(user: AuthUser, memberRole: UserRole | null): UserRole | null {
  if (user.role === 'admin') return 'admin';
  if (!memberRole) return null;
  // A stored `admin` can outlive the user's demotion to guest, or arrive with an import.
  return user.role === 'guest' ? 'member' : memberRole;
}

/** Parses a boolean flag from JSON or form payloads (`true`, `1`, `'1'`, `'true'`). */
export function parseBoolFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === '1' || normalized === 'true';
  }
  return false;
}

/** Whether the user is treated as a guest, either at the space level or within the project. */
export function isGuestRole(user: AuthUser, role?: UserRole | null): boolean {
  return user.role === 'guest' || role === 'guest';
}

/** Whether the user is a guest for `projectId`. Space admins are never guests. */
export async function isProjectGuest(db: D1Database, user: AuthUser, projectId: number): Promise<boolean> {
  if (user.role === 'admin') return false;
  if (user.role === 'guest') return true;
  return (await projectRole(db, user, projectId)) === 'guest';
}

/**
 * The SQL condition that hides internal-only rows (`is_internal = 1`) from guests in cross-project queries.
 * `projectCol` names the project id column and `internalCol` names the integer flag column.
 */
export function visibleInternalSql(user: AuthUser, projectCol: string, internalCol: string): { sql: string; params: number[] } {
  if (user.role === 'admin') return { sql: '1 = 1', params: [] };
  if (user.role === 'guest') return { sql: `${internalCol} = 0`, params: [] };
  return {
    sql: `(${internalCol} = 0 OR EXISTS (SELECT 1 FROM project_members pm_int WHERE pm_int.project_id = ${projectCol} AND pm_int.user_id = ? AND pm_int.role != 'guest'))`,
    params: [user.id],
  };
}

/**
 * The SQL condition that keeps cross-project queries to the projects `user` belongs to.
 * `column` names the project id column of the query, such as `p.id` or `i.project_id`.
 */
export function visibleProjects(user: AuthUser, column: string): { sql: string; params: number[] } {
  if (user.role === 'admin') return { sql: '1 = 1', params: [] };
  return { sql: `${column} IN (SELECT project_id FROM project_members WHERE user_id = ?)`, params: [user.id] };
}

/**
 * Either a response to return as-is, or the signed-in user, the project named by `:key` and the user's role in it.
 * Destructure it so that returning `denied` narrows `user` and `project` to non-null.
 */
export type ProjectGuard =
  { denied: Response; user: null; project: null; role: null } | { denied: null; user: AuthUser; project: ProjectRow; role: UserRole };

/**
 * The checks every `/api/projects/:key(/...)` request passes first: sign-in, the project lookup, then membership.
 * A project the user does not belong to answers the same 404 as a missing one, so its key does not leak.
 * `notFoundCode` is the error code of that 404, for the routes that name one.
 */
export async function requireProject(c: CloudContext, notFoundCode?: string): Promise<ProjectGuard> {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return { denied, user: null, project: null, role: null };

  const projectKey = decodeURIComponent(rawParam(c, 'key'));
  const project = await getProjectByKeyOrId(env.DB, projectKey);
  const role = project ? await projectRole(env.DB, user, project.id) : null;
  if (!project || !role) return { denied: error('プロジェクトが見つかりません', 404, notFoundCode), user: null, project: null, role: null };
  return { denied: null, user, project, role };
}

/** `requireProject`, then the project admin role that project settings, members and integrations need. */
export async function requireProjectAdmin(c: CloudContext, notFoundCode?: string): Promise<ProjectGuard> {
  const guard = await requireProject(c, notFoundCode);
  if (guard.denied || guard.role === 'admin') return guard;
  return { denied: error('変更にはプロジェクト管理者の権限が必要です。', 403, 'FORBIDDEN'), user: null, project: null, role: null };
}

/**
 * Any request under `/api/projects/:key` that no route serves: these answer 401, then the project 404,
 * and only then the generic API 404.
 */
export const projectFallback = defineHandler(async (c) => {
  const { denied } = await requireProject(c, 'NOT_FOUND');
  if (denied) return denied;
  return apiNotFound(c);
});

export type ProjectFeature = 'chart' | 'wiki' | 'files' | 'git';

const FEATURE_LABELS: Record<ProjectFeature, string> = { chart: 'チャート', wiki: 'Wiki', files: 'ファイル共有', git: 'Git' };

/** A 403 when the project turned `feature` off in its settings, otherwise null. */
export function featureDisabled(project: ProjectRow, feature: ProjectFeature): Response | null {
  if (project[`${feature}_enabled`]) return null;
  return error(`このプロジェクトでは${FEATURE_LABELS[feature]}を使用しない設定になっています`, 403, 'FEATURE_DISABLED');
}

export async function withProjectBody(
  c: CloudContext,
  guard: ProjectGuard,
  fn: (ctx: { env: CloudContext['env']; project: ProjectRow; user: AuthUser; body: RequestBody }) => Promise<Response>
): Promise<Response> {
  if (guard.denied) return guard.denied;
  return fn({ env: c.env, project: guard.project, user: guard.user, body: await parseBody(c.req.raw) });
}

/**
 * Adds an issue type, status or category at the end of the project's order. An empty `defaultColor` lets the item
 * have no colour, which only categories allow.
 */
export async function createColorOrderedResource(
  c: CloudContext,
  guard: ProjectGuard,
  {
    table,
    key,
    emptyNameError,
    defaultColor,
    withClosed = false,
  }: { table: 'issue_types' | 'statuses' | 'categories'; key: string; emptyNameError: string; defaultColor: string; withClosed?: boolean }
): Promise<Response> {
  return withProjectBody(c, guard, async ({ env, project, body }) => {
    if (!body.name) return error(emptyNameError, 400);
    const color = body.color === undefined || body.color === '' ? defaultColor : String(body.color).trim();
    if (color === '' ? table !== 'categories' : !isValidHexColor(color)) return error('色は #RRGGBB 形式で指定してください', 400);
    // Categories list by name until someone orders them by hand, so a new one joins the end only of a hand-made order.
    const orderSubquery =
      table === 'categories'
        ? `(SELECT CASE WHEN MAX(display_order) > 0 THEN MAX(display_order) + 1 ELSE 0 END FROM ${table} WHERE project_id = ?)`
        : `(SELECT COALESCE(MAX(display_order), 0) + 1 FROM ${table} WHERE project_id = ?)`;
    const isClosed = body.is_closed ? 1 : 0;
    const hiddenOnBoard = parseBoolFlag(body.hidden_on_board) ? 1 : 0;
    const sql = withClosed
      ? `INSERT INTO ${table} (project_id, name, color, display_order, is_closed, hidden_on_board) VALUES (?, ?, ?, ${orderSubquery}, ?, ?)`
      : `INSERT INTO ${table} (project_id, name, color, display_order) VALUES (?, ?, ?, ${orderSubquery})`;
    const binds: (string | number)[] = [project.id, String(body.name).trim(), color, project.id];
    if (withClosed) binds.push(isClosed, hiddenOnBoard);
    const res = await env.DB.prepare(sql)
      .bind(...binds)
      .run();
    const item: Record<string, unknown> = { id: res.meta.last_row_id, project_id: project.id, name: body.name, color };
    if (withClosed) Object.assign(item, { is_closed: isClosed, hidden_on_board: hiddenOnBoard });
    return json({ [key]: item }, 201);
  });
}

type UpdatableField = 'name' | 'color' | 'display_order' | 'is_closed' | 'hidden_on_board';

/**
 * Changes the fields of a status or category that the body carries, among `fields`. An empty colour is allowed only
 * when `allowNoColor` is set, as categories may have none.
 */
export async function updateProjectResource(
  c: CloudContext,
  guard: ProjectGuard,
  {
    table,
    key,
    fields,
    emptyNameError,
    allowNoColor = false,
  }: { table: 'statuses' | 'categories'; key: string; fields: readonly UpdatableField[]; emptyNameError: string; allowNoColor?: boolean }
): Promise<Response> {
  if (guard.denied) return guard.denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  return withProjectBody(c, guard, async ({ env, project, body }) => {
    const set: Record<string, string | number> = {};
    for (const field of fields) {
      const value = body[field];
      if (value === undefined) continue;
      if (field === 'name') {
        const name = String(value ?? '').trim();
        if (!name) return error(emptyNameError, 400);
        set.name = name;
      } else if (field === 'color') {
        const color = String(value ?? '').trim();
        if (color === '' ? !allowNoColor : !isValidHexColor(color)) return error('色は #RRGGBB 形式で指定してください', 400);
        set.color = color;
      } else if (field === 'display_order') {
        const order = Number(value);
        if (!Number.isInteger(order) || order < 0) return error('並び順には 0 以上の整数を指定してください', 400);
        set.display_order = order;
      } else {
        set[field] = parseBoolFlag(value) ? 1 : 0;
      }
    }
    const cols = Object.keys(set);
    if (cols.length === 0) return error('変更する項目を指定してください', 400);
    const [updated, read] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${table} SET ${cols.map((col) => `${col} = ?`).join(', ')} WHERE id = ? AND project_id = ?`).bind(
        ...cols.map((col) => set[col]),
        Number(id),
        project.id
      ),
      env.DB.prepare(`SELECT * FROM ${table} WHERE id = ? AND project_id = ?`).bind(Number(id), project.id),
    ]);
    if (updated.meta.changes === 0) return apiNotFound(c);
    return json({ [key]: read.results[0] });
  });
}

/**
 * Sets the order of a project's statuses or categories in one statement: `ids` names every one of them, first to last.
 * A list that leaves one out or names another project's changes nothing and answers 409, as the list changed meanwhile.
 */
export async function reorderProjectResource(
  c: CloudContext,
  guard: ProjectGuard,
  { table, key }: { table: 'statuses' | 'categories'; key: string }
): Promise<Response> {
  return withProjectBody(c, guard, async ({ env, project, body }) => {
    const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
    if (ids.length === 0 || !ids.every(Number.isSafeInteger) || new Set(ids).size !== ids.length) {
      return error('ids に並べる順の ID を重複なく指定してください', 400);
    }
    const [updated, read] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE ${table} SET display_order = (SELECT j.key + 1 FROM json_each(?1) j WHERE j.value = ${table}.id)
          WHERE project_id = ?2
            AND (SELECT COUNT(*) FROM ${table} WHERE project_id = ?2) = ?3
            AND (SELECT COUNT(*) FROM ${table} WHERE project_id = ?2 AND id IN (SELECT value FROM json_each(?1))) = ?3`
      ).bind(JSON.stringify(ids), project.id, ids.length),
      env.DB.prepare(`SELECT * FROM ${table} WHERE project_id = ? ORDER BY display_order, id`).bind(project.id),
    ]);
    if (updated.meta.changes !== ids.length) return error('一覧が変わっています。読み込み直してから並べ替えてください', 409, 'CONFLICT');
    return json({ [key]: read.results });
  });
}

export async function deleteProjectResource(
  c: CloudContext,
  guard: ProjectGuard,
  table: string,
  { idCol = 'id', checkZeroId = false }: { idCol?: string; checkZeroId?: boolean } = {}
): Promise<Response> {
  if (guard.denied) return guard.denied;
  const id = digitsParam(c, 'id');
  if (id === null || (checkZeroId && !Number(id))) return apiNotFound(c);
  await c.env.DB.prepare(`DELETE FROM ${table} WHERE ${idCol} = ? AND project_id = ?`).bind(Number(id), guard.project.id).run();
  return json({ ok: true });
}
