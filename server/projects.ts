import { and, eq, exists, inArray, sql } from 'drizzle-orm';
import type { SQL, SQLWrapper } from 'drizzle-orm';
import { QueryBuilder, SQLiteAsyncDialect, alias } from 'drizzle-orm/sqlite-core';
import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import * as v from 'valibot';
import { requireAuth } from './auth.ts';
import { categoryRemovalStatements } from './categories.ts';
import { apiContext, apiNotFound, digitsParam, rawParam } from './context.ts';
import { getProjectByKeyOrId } from './db.ts';
import { error, isValidHexColor, json, nowSql, parseBody } from './http.ts';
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
  return row && !row.importing ? membershipRole(user, projectId, row.role) : null;
}

/** The caller has already checked that the project exists and is not being imported. */
export function membershipRole(user: AuthUser, projectId: number, role: UserRole | null): UserRole | null {
  if (user.link) return user.link.project_id === projectId ? 'guest' : null;
  if (user.role === 'admin') return 'admin';
  if (!role) return null;
  // A stored `admin` can outlive the user's demotion to guest, or arrive with an import.
  return user.role === 'guest' ? 'member' : role;
}

// Every project page loads its milestones and categories whole, and any member can add to them.
export const MAX_NAME_LENGTH = 100;
export const MAX_LIST_ROWS_PER_PROJECT = 300;

/** Parses a boolean flag from JSON or form payloads (`true`, `1`, `'1'`, `'true'`, `'on'`). */
export function parseBoolFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === '1' || normalized === 'true' || normalized === 'on';
  }
  return false;
}

/** Whether the user is treated as a guest, either at the space level or within the project. */
export function isGuestRole(user: AuthUser, role?: UserRole | null): boolean {
  return user.role === 'guest' || role === 'guest';
}

/** OAuth connections only see public comments and Wiki pages, even for project admins. */
export function hidesInternal(user: AuthUser, role: UserRole | null): boolean {
  return !!user.connector || isGuestRole(user, role);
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

// Queries already joining projects as p can check publication on that row.
export function visibleJoinedProject(user: AuthUser): { sql: string; params: number[] } {
  if (user.link) return { sql: '(p.importing=0 AND p.id=?)', params: [user.link.project_id] };
  if (user.role === 'admin') return { sql: 'p.importing=0', params: [] };
  return { sql: '(p.importing=0 AND p.id IN (SELECT project_id FROM project_members WHERE user_id=?))', params: [user.id] };
}

/** A public comment can become internal after notification delivery. Apply the
 * same current audience to the inbox, its counters and the initial page badge. */
export function visibleNotifications(user: AuthUser) {
  const projects = visibleProjects(user, 'n.project_id');
  const note = visibleInternalSql(user, 'n.project_id', '(SELECT cm.is_internal FROM issue_comments cm WHERE cm.id=n.comment_id)');
  return {
    sql: `n.user_id = ? AND n.reason != 'reaction' AND (n.project_id IS NULL OR ${projects.sql}) AND (n.comment_id IS NULL OR ${note.sql})`,
    params: [user.id, ...projects.params, ...note.params],
  };
}

// Callers put these inside OR and NOT too, so an admin gets a condition that holds, never undefined.
const qb = new QueryBuilder(dialect);
const pmInt = alias(projectMembers, 'pm_int');

// Add to the write itself so sharing cannot be withdrawn between the read and the commit.
export function connectorWriteWhere(user: AuthUser, projectId: number) {
  if (!user.connector) return undefined;
  return sql`EXISTS (SELECT 1 FROM mcp_grants g JOIN projects p ON p.id=${projectId}
    WHERE g.id=${user.connector.grantId} AND g.user_id=${user.id} AND g.expires_at>${Date.now()}
    AND p.archived=0 AND p.id IN (SELECT value FROM json_each(g.project_ids)) AND ${visibleProjectsWhere(user, sql`p.id`)})`;
}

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
      .innerJoin(visible, eq(visible.id, projectMembers.project_id))
      .where(and(eq(projectMembers.user_id, user.id), eq(visible.importing, 0)))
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

const COLOR_ERROR = '色は #RRGGBB 形式で指定してください';
const ORDER_ERROR = 'ids に並べる順の ID を重複なく指定してください';

const trimmedNameSchema = (emptyError: string) => v.pipe(v.string(emptyError), v.trim(), v.minLength(1, emptyError));

const hexColorSchema = (allowEmpty: boolean, emptyDefault?: string) =>
  v.pipe(
    v.string(COLOR_ERROR),
    v.transform((s) => (emptyDefault !== undefined && s === '' ? emptyDefault : s.trim())),
    v.check((s) => (allowEmpty && s === '') || isValidHexColor(s), COLOR_ERROR)
  );

const boolFlagSchema = v.pipe(
  v.union(
    [
      v.boolean(),
      v.picklist([0, 1]),
      v.pipe(
        v.string(),
        v.transform((s) => s.trim().toLowerCase()),
        v.picklist(['0', '1', 'true', 'false', 'on', 'off'])
      ),
    ],
    '真偽値が正しくありません'
  ),
  v.transform((val) => (parseBoolFlag(val) ? 1 : 0))
);

const patchSchemas = {
  statuses: (emptyNameError: string) =>
    v.pipe(
      v.object({
        name: v.optional(trimmedNameSchema(emptyNameError)),
        color: v.optional(hexColorSchema(false)),
        is_closed: v.optional(boolFlagSchema),
        hidden_on_board: v.optional(boolFlagSchema),
      }),
      v.check((o) => Object.keys(o).length > 0, '変更する項目を指定してください')
    ),
  categories: (emptyNameError: string) =>
    v.pipe(
      v.object({
        name: v.optional(trimmedNameSchema(emptyNameError)),
        color: v.optional(hexColorSchema(true)),
      }),
      v.check((o) => Object.keys(o).length > 0, '変更する項目を指定してください')
    ),
} as const;

const StatusCreateFlagsSchema = v.object({
  is_closed: v.nullish(boolFlagSchema, 0),
  hidden_on_board: v.nullish(boolFlagSchema, 0),
});

const OrderIdsSchema = v.object(
  {
    ids: v.pipe(
      v.array(v.pipe(v.number(ORDER_ERROR), v.safeInteger(ORDER_ERROR), v.minValue(1, ORDER_ERROR)), ORDER_ERROR),
      v.minLength(1, ORDER_ERROR),
      v.check((ids) => new Set(ids).size === ids.length, ORDER_ERROR)
    ),
  },
  ORDER_ERROR
);

/** A project's statuses or categories as it lists them: categories go by name until someone orders them by hand. */
const listStatement = (db: D1Database, table: 'statuses' | 'categories', projectId: number) =>
  db
    .prepare(`SELECT * FROM ${table} WHERE project_id = ? ORDER BY display_order ASC${table === 'categories' ? ', name ASC' : ''}, id ASC`)
    .bind(projectId);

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
    // Any member can add a category, so its name and its list are bounded as a milestone's are.
    const bounded = table === 'categories';
    const parsed = v.safeParse(
      v.object(
        {
          name: trimmedNameSchema(emptyNameError),
          color: v.optional(hexColorSchema(bounded, defaultColor), defaultColor),
        },
        emptyNameError
      ),
      body,
      { abortEarly: true }
    );
    if (!parsed.success) return error(parsed.issues[0].message, 400);
    const { name, color } = parsed.output;
    if (bounded && name.length > MAX_NAME_LENGTH) return error(`カテゴリー名は${MAX_NAME_LENGTH}文字以内で入力してください`, 400);
    const flags = withClosed ? v.safeParse(StatusCreateFlagsSchema, body, { abortEarly: true }) : null;
    if (flags && !flags.success) return error(flags.issues[0].message, 400);

    // Categories list by name until someone orders them by hand, so a new one joins the end only of a hand-made order.
    const orderSubquery = bounded
      ? `(SELECT CASE WHEN MAX(display_order) > 0 THEN MAX(display_order) + 1 ELSE 0 END FROM ${table} WHERE project_id = ?)`
      : `(SELECT COALESCE(MAX(display_order), 0) + 1 FROM ${table} WHERE project_id = ?)`;
    const isClosed = flags ? flags.output.is_closed : 0;
    const hiddenOnBoard = flags ? flags.output.hidden_on_board : 0;
    // Counting in the INSERT itself keeps parallel requests from passing the limit together.
    const room = bounded ? ` WHERE (SELECT COUNT(*) FROM ${table} WHERE project_id = ?) < ?` : '';
    const sql = withClosed
      ? `INSERT INTO ${table} (project_id, name, color, display_order, is_closed, hidden_on_board) SELECT ?, ?, ?, ${orderSubquery}, ?, ?${room}`
      : `INSERT INTO ${table} (project_id, name, color, display_order) SELECT ?, ?, ?, ${orderSubquery}${room}`;
    const binds: (string | number)[] = [project.id, name, color, project.id];
    if (withClosed) binds.push(isClosed, hiddenOnBoard);
    if (bounded) binds.push(project.id, MAX_LIST_ROWS_PER_PROJECT);
    const insert = env.DB.prepare(sql).bind(...binds);
    // The answer carries the list as well: only the server knows where the new row went.
    const [res, list] = await env.DB.batch(table === 'issue_types' ? [insert] : [insert, listStatement(env.DB, table, project.id)]);
    if (!res.meta.changes) {
      return error(`カテゴリーは1プロジェクトに${MAX_LIST_ROWS_PER_PROJECT}件まで登録できます`, 400, 'LIMIT_EXCEEDED');
    }
    const item: Record<string, unknown> = { id: res.meta.last_row_id, project_id: project.id, name, color };
    if (withClosed) Object.assign(item, { is_closed: isClosed, hidden_on_board: hiddenOnBoard });
    return json({ [key]: item, ...(table !== 'issue_types' && { [table]: list.results }) }, 201);
  });
}

// A name two statuses share does not say which of them an old log meant, so only a name one status holds gets its ID.
const soleStatusId = (side: 'old' | 'new') =>
  `(SELECT s.id FROM statuses s WHERE s.project_id = ?1 AND s.name = json_extract(j.value, '$.${side}')
      AND NOT EXISTS (SELECT 1 FROM statuses twin WHERE twin.project_id = ?1 AND twin.name = s.name AND twin.id <> s.id))`;

// An entry gains an ID on a side that has no ID key yet. A key that is there stays as it is, a null too: the status
// was changed from or to none. Nothing is written for a name no single status holds, so a later rename can still fill it.
const gainsStatusId = (side: 'old' | 'new') =>
  `CASE WHEN CASE WHEN j.type = 'object' THEN json_extract(j.value, '$.field') END = 'status_id'
     THEN json_type(j.value, '$.${side}_id') IS NULL AND ${soleStatusId(side)} IS NOT NULL END`;

const backfillStatusHistorySql = (side: 'old' | 'new') => `UPDATE issue_comments
SET change_log_json = (
  SELECT json_group_array(
    CASE
      WHEN ${gainsStatusId(side)} THEN json_set(j.value, '$.${side}_id', ${soleStatusId(side)})
      WHEN j.type IN ('object', 'array') THEN json(j.value)
      WHEN j.type = 'true' THEN json('true')
      WHEN j.type = 'false' THEN json('false')
      ELSE j.value
    END
  )
  FROM json_each(issue_comments.change_log_json) j
)
WHERE issue_id IN (SELECT id FROM issues WHERE project_id = ?1)
  AND EXISTS (SELECT 1 FROM statuses WHERE id = ?2 AND project_id = ?1)
  AND change_log_json LIKE '%"status_id"%'
  AND json_valid(change_log_json)
  AND json_type(change_log_json) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(issue_comments.change_log_json) j WHERE ${gainsStatusId(side)})`;
const BACKFILL_STATUS_HISTORY_SQL = [backfillStatusHistorySql('old'), backfillStatusHistorySql('new')];

export async function updateProjectResource(
  c: CloudContext,
  guard: ProjectGuard,
  { table, key, emptyNameError }: { table: 'statuses' | 'categories'; key: string; emptyNameError: string }
): Promise<Response> {
  if (guard.denied) return guard.denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  return withProjectBody(c, guard, async ({ env, project, body }) => {
    const defined = Object.fromEntries(Object.entries(body).filter(([, val]) => val !== undefined));
    const parsed = v.safeParse(patchSchemas[table](emptyNameError), defined, { abortEarly: true });
    if (!parsed.success) return error(parsed.issues[0].message, 400);

    const resourceId = Number(id);
    const entries = Object.entries(parsed.output);
    const cols = entries.map(([col]) => col);
    const vals = entries.map(([, val]) => val);
    // Stamp pre-rename status IDs onto name-only logs in the same transaction before the status name changes.
    const stmts: D1PreparedStatement[] =
      table === 'statuses' && parsed.output.name !== undefined
        ? BACKFILL_STATUS_HISTORY_SQL.map((sql) => env.DB.prepare(sql).bind(project.id, resourceId))
        : [];
    const updateIdx = stmts.length;
    stmts.push(
      env.DB.prepare(`UPDATE ${table} SET ${cols.map((col) => `${col} = ?`).join(', ')} WHERE id = ? AND project_id = ?`).bind(
        ...vals,
        resourceId,
        project.id
      ),
      env.DB.prepare(`SELECT * FROM ${table} WHERE id = ? AND project_id = ?`).bind(resourceId, project.id),
      listStatement(env.DB, table, project.id)
    );
    const res = await env.DB.batch(stmts);
    if (res[updateIdx].meta.changes === 0) return apiNotFound(c);
    // A renamed category may have moved, so the answer carries the list as well.
    return json({ [key]: res[updateIdx + 1].results[0], [table]: res[updateIdx + 2].results });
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
    const parsed = v.safeParse(OrderIdsSchema, body, { abortEarly: true });
    if (!parsed.success) return error(parsed.issues[0].message, 400);

    const { ids } = parsed.output;
    const [updated, read] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE ${table} SET display_order = (SELECT j.key + 1 FROM json_each(?1) j WHERE j.value = ${table}.id)
          WHERE project_id = ?2
            AND (SELECT COUNT(*) FROM ${table} WHERE project_id = ?2) = ?3
            AND (SELECT COUNT(*) FROM ${table} WHERE project_id = ?2 AND id IN (SELECT value FROM json_each(?1))) = ?3`
      ).bind(JSON.stringify(ids), project.id, ids.length),
      listStatement(env.DB, table, project.id),
    ]);
    // The refusal carries the list as it is now, so the caller can order that one.
    if (updated.meta.changes !== ids.length) {
      const message = '一覧が変わっています。いまの並びを確かめて、もう一度並べ替えてください';
      return json({ error: { code: 'CONFLICT', message }, current: read.results }, 409);
    }
    return json({ [key]: read.results });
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
  const remove = c.env.DB.prepare(`DELETE FROM ${table} WHERE ${idCol} = ? AND project_id = ?`).bind(Number(id), guard.project.id);
  if (table !== 'statuses' && table !== 'categories') {
    const res = await remove.run();
    return notFoundMessage && !res.meta.changes ? error(notFoundMessage, 404) : json({ ok: true });
  }
  const before = table === 'categories' ? categoryRemovalStatements(c.env.DB, guard.project.id, Number(id), guard.user.id, nowSql()) : [];
  const results = await c.env.DB.batch([...before, remove, listStatement(c.env.DB, table, guard.project.id)]);
  return json({ ok: true, [table]: results.at(-1)!.results });
}

// `.` and `..` are read as path steps in a page URL. Pages are looked up by name before id, so a guest's
// digits-only name would answer for the page that has that id.
export function wikiNameProblem(name: string, guest: boolean): string | null {
  if (name === '.' || name === '..') return 'Wikiページ名に「.」「..」は使えません';
  if (guest && /^\d+$/.test(name)) return 'ゲストユーザーは数字だけのWikiページ名を付けられません';
  return null;
}
