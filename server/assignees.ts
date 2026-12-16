import { and, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { attachCategories, categoryHydrationStatement } from './categories.ts';
import type { CategoryHydrationRow, IssueCategoryHydration } from './categories.ts';
import { commitIssueChange } from './connector/events.ts';
import { recordActivity, notifyUsersAndEmail } from './db.ts';
import type { BackgroundContext } from './db.ts';
import { nextUpdatedAt } from './http.ts';
import { orm } from './orm.ts';
import { issueAssignees, issueBallHolders, issueComments, issues, users } from './schema.ts';
import type { AuthUser, Env, IssueAssigneeRole, IssueRow, RequestBody, UserRow } from './types.ts';
import { dispatchProjectWebhooks } from './webhooks.ts';

// Look up the user's rows via both covering indexes. IN de-duplicates issues
// whose primary assignee is also present in the multi-assignee table.
function assignedTo(filter: '= ?' | 'IN (SELECT value FROM json_each(?))') {
  return `i.id IN (SELECT id FROM issues WHERE assignee_id ${filter}
     UNION ALL SELECT issue_id FROM issue_assignees WHERE user_id ${filter} AND role='assignee')`;
}
const indexedAssignments = assignedTo('= ?');

// Use project indexes for restricted viewers. They may still be assigned to
// many issues in projects they no longer have access to.
export function assignedToUser(viewer: AuthUser): string {
  return viewer.role === 'admin' && !viewer.link
    ? indexedAssignments
    : `(i.assignee_id = ? OR EXISTS (SELECT 1 FROM issue_assignees ia
        WHERE ia.issue_id = i.id AND ia.role = 'assignee' AND ia.user_id = ?))`;
}
export const ASSIGNED_TO_USERS = assignedTo('IN (SELECT value FROM json_each(?))');

export interface IssuePerson {
  id: number;
  user_id: string;
  name: string;
  avatar_color: string;
}

export interface IssuePeopleHydration {
  assignees: IssuePerson[];
  reviewers: IssuePerson[];
  assignee_ids: number[];
  reviewer_ids: number[];
  ball_holder_id: number | null;
  ball_holder_name: string | null;
  ball_holder_color: string | null;
}

export type HydratableIssue = {
  id: number;
  assignee_id?: number | null;
  assignee_name?: string | null;
  assignee_handle?: string | null;
  assignee_color?: string | null;
  categories_json?: string | null;
};

export type HydratedIssue<T extends HydratableIssue> = Omit<T, 'categories_json'> & IssuePeopleHydration & IssueCategoryHydration;

export interface ParsedPeopleInput {
  assigneeIds: number[] | undefined;
  reviewerIds: number[] | undefined;
  ballHolderId: number | null | undefined;
}

export interface CurrentIssuePeople {
  assigneeIds: number[];
  reviewerIds: number[];
  ballHolderId: number | null;
}

export interface PeopleChangeEntry {
  field: 'assignee_id' | 'reviewer_ids' | 'ball_holder_id';
  label: string;
  old: string;
  new: string;
}

type AssigneeQueryRow = IssuePerson & {
  issue_id: number;
  role: IssueAssigneeRole;
};

type BallQueryRow = {
  issue_id: number;
  user_id: number;
  name: string;
  avatar_color: string;
};

function parseIdArray(raw: unknown, label: string): { ids: number[]; error: null } | { ids: null; error: string } {
  if (!Array.isArray(raw)) {
    return { ids: null, error: `${label}はユーザーIDの配列で指定してください` };
  }
  const seen = new Set<number>();
  const ids: number[] = [];
  for (const item of raw) {
    if (item === '' || item === null || item === undefined) {
      return { ids: null, error: `${label}には正しいユーザーIDを指定してください` };
    }
    const n = Number(item);
    if (!Number.isInteger(n) || n <= 0) {
      return { ids: null, error: `${label}には正しいユーザーIDを指定してください` };
    }
    if (!seen.has(n)) {
      seen.add(n);
      ids.push(n);
    }
  }
  return { ids, error: null };
}

export function parseNullableUserId(raw: unknown, label: string): { id: number | null; error: null } | { id: null; error: string } {
  if (raw === null || raw === '') return { id: null, error: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    return { id: null, error: `${label}には正しいユーザーIDを指定してください` };
  }
  return { id: n, error: null };
}

/**
 * Extracts and validates `assignee_ids`, `assignee_id`, `reviewer_ids`, and `ball_holder_id` from a request body.
 * When `assignee_ids` is present it is authoritative and overrides `assignee_id`; when only `assignee_id` is sent,
 * it is normalized to a 0- or 1-element `assigneeIds` list.
 */
export function parsePeopleInput(body: RequestBody): { value: ParsedPeopleInput; error: null } | { value: null; error: string } {
  let assigneeIds: number[] | undefined;
  if (body.assignee_ids !== undefined) {
    const parsed = parseIdArray(body.assignee_ids, '担当者');
    if (parsed.error !== null) return { value: null, error: parsed.error };
    assigneeIds = parsed.ids;
  } else if (body.assignee_id !== undefined) {
    const parsed = parseNullableUserId(body.assignee_id, '担当者');
    if (parsed.error !== null) return { value: null, error: parsed.error };
    assigneeIds = parsed.id === null ? [] : [parsed.id];
  }

  let reviewerIds: number[] | undefined;
  if (body.reviewer_ids !== undefined) {
    const parsed = parseIdArray(body.reviewer_ids, '確認者');
    if (parsed.error !== null) return { value: null, error: parsed.error };
    reviewerIds = parsed.ids;
  }

  let ballHolderId: number | null | undefined;
  if (body.ball_holder_id !== undefined) {
    const parsed = parseNullableUserId(body.ball_holder_id, 'ボール持ち');
    if (parsed.error !== null) return { value: null, error: parsed.error };
    ballHolderId = parsed.id;
  }

  return { value: { assigneeIds, reviewerIds, ballHolderId }, error: null };
}

/** Keeps the primary assignee at index 0 while preserving insertion order for secondary assignees. */
function orderWithPrimary<T>(items: T[], primaryId: number | null | undefined, getId: (item: T) => number): T[] {
  if (!primaryId || items.length <= 1) return items;
  const idx = items.findIndex((item) => getId(item) === primaryId);
  if (idx <= 0) return items;
  return [items[idx], ...items.slice(0, idx), ...items.slice(idx + 1)];
}

/** Reads the current assignees, reviewers, and ball holder for one issue in a single D1 batch. */
export async function readCurrentIssuePeople(db: D1Database, issue: Pick<IssueRow, 'id' | 'assignee_id'>): Promise<CurrentIssuePeople> {
  const q = orm(db);
  const [roleRows, ballRows] = await q.batch([
    q
      .select({ user_id: issueAssignees.user_id, role: issueAssignees.role })
      .from(issueAssignees)
      .where(eq(issueAssignees.issue_id, issue.id))
      .orderBy(sql`rowid ASC`),
    q.select({ user_id: issueBallHolders.user_id }).from(issueBallHolders).where(eq(issueBallHolders.issue_id, issue.id)),
  ]);
  const rawAssignees = roleRows.filter((r) => r.role === 'assignee').map((r) => r.user_id);
  const assigneeIds =
    rawAssignees.length > 0
      ? orderWithPrimary(rawAssignees, issue.assignee_id, (id) => id)
      : issue.assignee_id !== null
        ? [issue.assignee_id]
        : [];
  const reviewerIds = roleRows.filter((r) => r.role === 'reviewer').map((r) => r.user_id);
  return { assigneeIds, reviewerIds, ballHolderId: ballRows[0]?.user_id ?? null };
}

/**
 * Ensures every newly referenced assignee, reviewer, and ball holder belongs to the project (or is a space admin).
 * Existing members already stored on the issue pass so issues can still be edited after a member leaves.
 */
export async function validatePeopleMembership(
  db: D1Database,
  projectId: number,
  input: ParsedPeopleInput,
  current: CurrentIssuePeople | null
): Promise<string | null> {
  const checkAssignees = (input.assigneeIds ?? []).filter((id) => !current?.assigneeIds.includes(id));
  const checkReviewers = (input.reviewerIds ?? []).filter((id) => !current?.reviewerIds.includes(id));
  const checkBall = input.ballHolderId != null && input.ballHolderId !== current?.ballHolderId ? [input.ballHolderId] : [];
  const allIds = [...new Set([...checkAssignees, ...checkReviewers, ...checkBall])];
  if (allIds.length === 0) return null;

  const { results } = await db
    .prepare(
      `SELECT u.id FROM users u
        WHERE u.id IN (SELECT value FROM json_each(?))
          AND (u.role = 'admin'
            OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ? AND pm.user_id = u.id))`
    )
    .bind(JSON.stringify(allIds), projectId)
    .all<{ id: number }>();

  const valid = new Set(results.map((r) => r.id));
  if (checkAssignees.some((id) => !valid.has(id))) {
    return '担当者にはこのプロジェクトのメンバーを指定してください';
  }
  if (checkReviewers.some((id) => !valid.has(id))) {
    return '確認者にはこのプロジェクトのメンバーを指定してください';
  }
  if (checkBall.some((id) => !valid.has(id))) {
    return 'ボール持ちにはこのプロジェクトのメンバーを指定してください';
  }
  return null;
}

/** Builds the statements that replace assignees/reviewers and upsert ball holder for an issue, each applied only under `guard`. */
export function buildPeopleSyncStatements(
  d1: D1Database,
  issueId: number,
  input: ParsedPeopleInput,
  now: string,
  guard: SQL = sql`1`
): BatchItem<'sqlite'>[] {
  const db = orm(d1);
  // Each SELECT below fills its table by position, so it lists every column in the order schema.ts declares them.
  const stmts: BatchItem<'sqlite'>[] = [];
  for (const [role, ids] of [
    ['assignee', input.assigneeIds],
    ['reviewer', input.reviewerIds],
  ] as const) {
    if (ids === undefined) continue;
    stmts.push(db.delete(issueAssignees).where(and(eq(issueAssignees.issue_id, issueId), eq(issueAssignees.role, role), sql`(${guard})`)));
    for (const uid of ids) {
      stmts.push(db.insert(issueAssignees).select(sql`SELECT ${issueId}, ${uid}, ${role}, ${now} WHERE ${guard}`));
    }
  }
  if (input.ballHolderId !== undefined) {
    stmts.push(
      db
        .insert(issueBallHolders)
        .select(sql`SELECT ${issueId}, ${input.ballHolderId}, ${now} WHERE ${guard}`)
        .onConflictDoUpdate({
          target: issueBallHolders.issue_id,
          set: { user_id: sql`excluded.user_id`, updated_at: sql`excluded.updated_at` },
        })
    );
  }
  return stmts;
}

/** Resolves a set of numeric user IDs to display names in a single query. */
export async function loadUserNameMap(db: D1Database, userIds: (number | null | undefined)[]): Promise<Map<number, string>> {
  const unique = [...new Set(userIds.filter((id): id is number => typeof id === 'number' && id > 0))];
  const map = new Map<number, string>();
  if (unique.length === 0) return map;
  const { results } = await db
    .prepare('SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(unique))
    .all<Pick<UserRow, 'id' | 'name'>>();
  for (const row of results) map.set(row.id, row.name);
  return map;
}

export function formatUserNames(ids: number[], nameMap: Map<number, string>): string {
  if (ids.length === 0) return '未設定';
  return ids.map((id) => nameMap.get(id) ?? String(id)).join(', ');
}

export function sameIdList(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

export function peopleHydrationStatements(db: D1Database, idsJson: string): [D1PreparedStatement, D1PreparedStatement] {
  return [
    db
      .prepare(
        `SELECT ia.issue_id, ia.role, u.id, u.user_id, u.name, u.avatar_color
           FROM issue_assignees ia
           JOIN users u ON u.id = ia.user_id
          WHERE ia.issue_id IN (SELECT value FROM json_each(?))
          ORDER BY ia.issue_id ASC, ia.rowid ASC`
      )
      .bind(idsJson),
    db
      .prepare(
        `SELECT ib.issue_id, ib.user_id, u.name, u.avatar_color
           FROM issue_ball_holders ib
           JOIN users u ON u.id = ib.user_id
          WHERE ib.issue_id IN (SELECT value FROM json_each(?))
            AND ib.user_id IS NOT NULL`
      )
      .bind(idsJson),
  ];
}

export async function applyPeopleHydration<T extends HydratableIssue>(
  db: D1Database,
  issues: T[],
  [roleRes, ballRes, categoryRes]: [D1Result, D1Result, D1Result | null]
): Promise<HydratedIssue<T>[]> {
  if (issues.length === 0) return [];
  const assigneesMap = new Map<number, IssuePerson[]>();
  const reviewersMap = new Map<number, IssuePerson[]>();
  for (const row of roleRes.results as AssigneeQueryRow[]) {
    const person: IssuePerson = { id: row.id, user_id: row.user_id, name: row.name, avatar_color: row.avatar_color };
    const target = row.role === 'reviewer' ? reviewersMap : assigneesMap;
    const list = target.get(row.issue_id);
    if (list) list.push(person);
    else target.set(row.issue_id, [person]);
  }

  const ballMap = new Map<number, BallQueryRow>();
  for (const row of ballRes.results as BallQueryRow[]) {
    ballMap.set(row.issue_id, row);
  }

  const fallbackUserIds = new Set<number>();
  for (const issue of issues) {
    if (issue.assignee_id && !assigneesMap.has(issue.id)) {
      if (!(issue.assignee_name && issue.assignee_handle && issue.assignee_color)) {
        fallbackUserIds.add(issue.assignee_id);
      }
    }
  }

  const fallbackUsers = new Map<number, IssuePerson>();
  if (fallbackUserIds.size > 0) {
    const { results } = await db
      .prepare('SELECT id, user_id, name, avatar_color FROM users WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify([...fallbackUserIds]))
      .all<IssuePerson>();
    for (const u of results) fallbackUsers.set(u.id, u);
  }

  return attachCategories(issues, (categoryRes?.results ?? []) as CategoryHydrationRow[]).map((issue) => {
    let rawAssignees = assigneesMap.get(issue.id) ?? [];
    if (rawAssignees.length === 0 && issue.assignee_id) {
      const fromRow =
        issue.assignee_name && issue.assignee_handle && issue.assignee_color
          ? {
              id: issue.assignee_id,
              user_id: issue.assignee_handle,
              name: issue.assignee_name,
              avatar_color: issue.assignee_color,
            }
          : fallbackUsers.get(issue.assignee_id);
      if (fromRow) rawAssignees = [fromRow];
    }
    const assignees = orderWithPrimary(rawAssignees, issue.assignee_id, (p) => p.id);
    const reviewers = reviewersMap.get(issue.id) ?? [];
    const ball = ballMap.get(issue.id);
    return {
      ...issue,
      assignees,
      reviewers,
      assignee_ids: assignees.map((p) => p.id),
      reviewer_ids: reviewers.map((p) => p.id),
      ball_holder_id: ball?.user_id ?? null,
      ball_holder_name: ball?.name ?? null,
      ball_holder_color: ball?.avatar_color ?? null,
    };
  });
}

/**
 * Hydrates assignees, reviewers, ball holder, and categories onto an array of issues using batched D1 queries (no N+1).
 * Falls back cleanly to `issue.assignee_id` when a row exists in `issues` without a matching `issue_assignees` row.
 */
export async function hydrateIssuesWithPeople<T extends HydratableIssue>(db: D1Database, issues: T[]): Promise<HydratedIssue<T>[]> {
  if (issues.length === 0) return [];
  const idsJson = JSON.stringify([...new Set(issues.map((i) => i.id))]);
  const [roleStmt, ballStmt] = peopleHydrationStatements(db, idsJson);
  if (issues.every((i) => typeof i.categories_json === 'string')) {
    const [roleRes, ballRes] = await db.batch([roleStmt, ballStmt]);
    return applyPeopleHydration(db, issues, [roleRes, ballRes, null]);
  }
  const [roleRes, ballRes, categoryRes] = await db.batch([roleStmt, ballStmt, categoryHydrationStatement(db, idsJson)]);
  return applyPeopleHydration(db, issues, [roleRes, ballRes, categoryRes]);
}

export type PassBallResult =
  | { error: string; issue: null; changeLog: null; commentId: null }
  | { error: null; issue: HydratedIssue<IssueRow>; changeLog: PeopleChangeEntry[]; commentId: number | null };

/**
 * Lightweight 1-click ball-holder change for `PATCH /api/issues/:key/ball`.
 * Validates project membership, records a change-log comment and activity, and notifies the new ball holder.
 */
export async function passIssueBall(
  env: Env,
  ctx: BackgroundContext,
  user: AuthUser,
  issue: IssueRow,
  body: RequestBody,
  origin: string
): Promise<PassBallResult> {
  if (!Object.hasOwn(body, 'ball_holder_id')) {
    return { error: 'ball_holder_id を指定してください', issue: null, changeLog: null, commentId: null };
  }
  const parsed = parseNullableUserId(body.ball_holder_id, 'ボール持ち');
  if (parsed.error !== null) {
    return { error: parsed.error, issue: null, changeLog: null, commentId: null };
  }
  const nextBallId = parsed.id;
  const current = await readCurrentIssuePeople(env.DB, issue);
  const membershipError = await validatePeopleMembership(
    env.DB,
    issue.project_id,
    { assigneeIds: undefined, reviewerIds: undefined, ballHolderId: nextBallId },
    current
  );
  if (membershipError) {
    return { error: membershipError, issue: null, changeLog: null, commentId: null };
  }

  if (nextBallId === current.ballHolderId) {
    const [hydrated] = await hydrateIssuesWithPeople(env.DB, [issue]);
    return { error: null, issue: hydrated, changeLog: [], commentId: null };
  }

  const nameMap = await loadUserNameMap(env.DB, [current.ballHolderId, nextBallId]);
  const changeLog: PeopleChangeEntry[] = [
    {
      field: 'ball_holder_id',
      label: 'ボール持ち',
      old: current.ballHolderId !== null ? (nameMap.get(current.ballHolderId) ?? String(current.ballHolderId)) : '未設定',
      new: nextBallId !== null ? (nameMap.get(nextBallId) ?? String(nextBallId)) : '未設定',
    },
  ];

  const now = nextUpdatedAt(issue.updated_at);
  const [ballUpsert] = buildPeopleSyncStatements(
    env.DB,
    issue.id,
    { assigneeIds: undefined, reviewerIds: undefined, ballHolderId: nextBallId },
    now
  );
  const db = orm(env.DB);
  const noHolder = { ball_holder_id: null, ball_holder_name: null, ball_holder_color: null };
  const change = {
    projectId: issue.project_id,
    event: 'issue.updated',
    actor: user,
    payload: {
      issue_id: issue.id,
      issue_key: issue.issue_key,
      summary: issue.summary,
      comment: '',
      change_log: changeLog,
    },
  };
  const {
    results: [, [updated = issue], [{ id: commentId }], [ball = noHolder]],
    queued,
  } = await commitIssueChange(env, change, [
    ballUpsert,
    db.update(issues).set({ updated_by: user.id, updated_at: now }).where(eq(issues.id, issue.id)).returning(),
    db
      .insert(issueComments)
      .values({
        issue_id: issue.id,
        content: '',
        change_log_json: JSON.stringify(changeLog),
        created_by: user.id,
        created_at: now,
        updated_at: now,
      })
      .returning({ id: issueComments.id }),
    // Read with the write: the answer names the holder this request set, also when another request sets one right after.
    db
      .select({ ball_holder_id: users.id, ball_holder_name: users.name, ball_holder_color: users.avatar_color })
      .from(issueBallHolders)
      .innerJoin(users, eq(users.id, issueBallHolders.user_id))
      .where(eq(issueBallHolders.issue_id, issue.id)),
  ]);

  const activityId = await recordActivity(env.DB, {
    projectId: issue.project_id,
    type: 2,
    issueId: issue.id,
    commentId,
    content: {
      issue_key: issue.issue_key,
      summary: issue.summary,
      comment: '',
      change_log: changeLog,
    },
    userId: user.id,
  });

  if (nextBallId !== null) {
    await notifyUsersAndEmail(env, ctx, {
      userIds: [nextBallId],
      sender: user,
      origin,
      projectId: issue.project_id,
      issueId: issue.id,
      issueKey: issue.issue_key,
      summary: issue.summary,
      commentId,
      changes: changeLog,
      activityId,
      reason: 'ball',
      ballHolderId: nextBallId,
    });
  }

  dispatchProjectWebhooks(env, ctx, change, queued);

  const [hydrated] = await hydrateIssuesWithPeople(env.DB, [updated]);
  return { error: null, issue: { ...hydrated, ...ball }, changeLog, commentId };
}
