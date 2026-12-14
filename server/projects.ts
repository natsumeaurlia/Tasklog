import { and, eq, exists, inArray, sql } from 'drizzle-orm';
import type { SQL, SQLWrapper } from 'drizzle-orm';
import { QueryBuilder, SQLiteAsyncDialect, alias } from 'drizzle-orm/sqlite-core';
import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { requireAuth } from './auth.ts';
import { apiContext, apiNotFound, digitsParam, rawParam } from './context.ts';
import { getProjectByKeyOrId } from './db.ts';
import { error, isValidHexColor, json, parseBody } from './http.ts';
import { projectMembers, projects } from './schema.ts';
import type { AuthUser, ProjectRow, RequestBody, UserRole } from './types.ts';

/**
 * What a user may do in one project: a space admin acts as a project admin everywhere,
 * everyone else holds the role of their `project_members` row, and null means no access.
 */
export async function projectRole(db: D1Database, user: AuthUser, projectId: number): Promise<UserRole | null> {
  const row = await db
    .prepare(
      'SELECT p.importing, pm.role FROM projects p LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ? WHERE p.id = ?'
    )
    .bind(user.id, projectId)
    .first<{ importing: number; role: UserRole | null }>();
  if (!row || row.importing) return null;
  if (user.link) return user.link.project_id === projectId ? 'guest' : null;
  if (user.role === 'admin') return 'admin';
  if (!row.role) return null;
  // A stored `admin` can outlive the user's demotion to guest, or arrive with an import.
  return user.role === 'guest' ? 'member' : row.role;
}

// Every project page loads its milestones and categories whole, and any member can add to them.
export const MAX_NAME_LENGTH = 100;
export const MAX_LIST_ROWS_PER_PROJECT = 300;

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

const dialect = new SQLiteAsyncDialect();
const render = (condition: SQL) => {
  const query = dialect.sqlToQuery(condition);
  if (!query.params.every((value) => typeof value === 'number')) throw new TypeError('Expected numeric visibility binds');
  return { sql: query.sql, params: query.params };
};

/**
 * `visibleInternalWhere` rendered for raw SQL. `projectCol` and `internalCol` are SQL expressions of the query,
 * such as `w.project_id` and `COALESCE(w.is_internal, 0)`.
 */
export function visibleInternalSql(user: AuthUser, projectCol: string, internalCol: string): { sql: string; params: number[] } {
  return render(visibleInternalWhere(user, sql.raw(projectCol), sql.raw(internalCol)));
}

/** `visibleProjectsWhere` rendered for raw SQL. `column` is the project id column of the query, such as `p.id`. */
export function visibleProjects(user: AuthUser, column: string): { sql: string; params: number[] } {
  return render(visibleProjectsWhere(user, sql.raw(column)));
}

// Callers put these inside OR and NOT too, so an admin gets a condition that holds, never undefined.
const qb = new QueryBuilder(dialect);
const pmInt = alias(projectMembers, 'pm_int');

export function visibleInternalWhere(user: AuthUser, projectCol: SQLWrapper, internalCol: SQLWrapper): SQL {
  if (user.role === 'admin') return sql`1 = 1`;
  const open = sql`${internalCol} = 0`;
  if (user.role === 'guest') return open;
  const member = qb
    .select({ one: sql`1` })
    .from(pmInt)
    .where(and(eq(pmInt.project_id, projectCol), eq(pmInt.user_id, user.id), sql`${pmInt.role} != 'guest'`));
  return sql`(${open} or ${exists(member)})`;
}

export function visibleProjectsWhere(user: AuthUser, column: SQLWrapper): SQL {
  const visible = alias(projects, 'visible_project');
  const published = qb.select({ id: visible.id }).from(visible).where(eq(visible.importing, 0));
  if (user.link) return and(eq(column, user.link.project_id), inArray(column, published))!;
  if (user.role === 'admin') return inArray(column, published);
  return inArray(
    column,
    qb
      .select({ project_id: projectMembers.project_id })
      .from(projectMembers)
      .where(and(eq(projectMembers.user_id, user.id), inArray(projectMembers.project_id, published)))
  );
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
  if (!project || project.importing) {
    return { denied: error('プロジェクトが見つかりません', 404, notFoundCode), user: null, project: null, role: null };
  }
  const role = user.role === 'admin' ? 'admin' : await projectRole(env.DB, user, project.id);
  if (!role) return { denied: error('プロジェクトが見つかりません', 404, notFoundCode), user: null, project: null, role: null };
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

export async function createColorOrderedResource(
  c: CloudContext,
  guard: ProjectGuard,
  {
    table,
    key,
    emptyNameError,
    defaultColor,
    withClosed = false,
  }: { table: 'issue_types' | 'statuses'; key: string; emptyNameError: string; defaultColor: string; withClosed?: boolean }
): Promise<Response> {
  return withProjectBody(c, guard, async ({ env, project, body }) => {
    if (!body.name) return error(emptyNameError, 400);
    const color = body.color === undefined || body.color === '' ? defaultColor : String(body.color).trim();
    if (!isValidHexColor(color)) return error('色は #RRGGBB 形式で指定してください', 400);
    const orderSubquery = `(SELECT COALESCE(MAX(display_order), 0) + 1 FROM ${table} WHERE project_id = ?)`;
    const isClosed = body.is_closed ? 1 : 0;
    const sql = withClosed
      ? `INSERT INTO ${table} (project_id, name, color, display_order, is_closed) VALUES (?, ?, ?, ${orderSubquery}, ?)`
      : `INSERT INTO ${table} (project_id, name, color, display_order) VALUES (?, ?, ?, ${orderSubquery})`;
    const binds: (string | number)[] = [project.id, String(body.name).trim(), color, project.id];
    if (withClosed) binds.push(isClosed);
    const res = await env.DB.prepare(sql)
      .bind(...binds)
      .run();
    const item: Record<string, unknown> = { id: res.meta.last_row_id, project_id: project.id, name: body.name, color };
    if (withClosed) item.is_closed = isClosed;
    return json({ [key]: item }, 201);
  });
}

export async function deleteProjectResource(
  c: CloudContext,
  guard: ProjectGuard,
  table: string,
  { idCol = 'id', checkZeroId = false, notFoundMessage }: { idCol?: string; checkZeroId?: boolean; notFoundMessage?: string } = {}
): Promise<Response> {
  if (guard.denied) return guard.denied;
  const id = digitsParam(c, 'id');
  if (id === null || (checkZeroId && !Number(id))) return notFoundMessage ? error(notFoundMessage, 404) : apiNotFound(c);
  const res = await c.env.DB.prepare(`DELETE FROM ${table} WHERE ${idCol} = ? AND project_id = ?`).bind(Number(id), guard.project.id).run();
  return notFoundMessage && !res.meta.changes ? error(notFoundMessage, 404) : json({ ok: true });
}

// `.` and `..` are read as path steps in a page URL. Pages are looked up by name before id, so a guest's
// digits-only name would answer for the page that has that id.
export function wikiNameProblem(name: string, guest: boolean): string | null {
  if (name === '.' || name === '..') return 'Wikiページ名に「.」「..」は使えません';
  if (guest && /^\d+$/.test(name)) return 'ゲストユーザーは数字だけのWikiページ名を付けられません';
  return null;
}
