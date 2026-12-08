import { attachCategories, categoryHydrationStatement } from './categories.ts';
import type { CategoryHydrationRow, IssueCategoryHydration } from './categories.ts';
import { recordActivity, notifyUsersAndEmail } from './db.ts';
import type { BackgroundContext } from './db.ts';
import { nowSql } from './http.ts';
import type { AuthUser, Env, IssueAssigneeRole, IssueRow, RequestBody, UserRow } from './types.ts';
import { dispatchProjectWebhooks } from './webhooks.ts';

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
  category_id?: number | null;
  assignee_id?: number | null;
  assignee_name?: string | null;
  assignee_handle?: string | null;
  assignee_color?: string | null;
};

export type HydratedIssue<T extends HydratableIssue> = T & IssuePeopleHydration & IssueCategoryHydration;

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

/** Statements that read the current assignees, reviewers, and ball holder for one issue. */
export function currentIssuePeopleStatements(db: D1Database, issueId: number): [D1PreparedStatement, D1PreparedStatement] {
  return [
    db.prepare('SELECT user_id, role FROM issue_assignees WHERE issue_id = ? ORDER BY rowid ASC').bind(issueId),
    db.prepare('SELECT user_id FROM issue_ball_holders WHERE issue_id = ?').bind(issueId),
  ];
}

/** Parses the results of `currentIssuePeopleStatements` for one issue. */
export function parseCurrentIssuePeople(
  issue: Pick<IssueRow, 'id' | 'assignee_id'>,
  roleRes: D1Result,
  ballRes: D1Result
): CurrentIssuePeople {
  const roleRows = roleRes.results as { user_id: number; role: IssueAssigneeRole }[];
  const rawAssignees = roleRows.filter((r) => r.role === 'assignee').map((r) => r.user_id);
  const assigneeIds =
    rawAssignees.length > 0
      ? orderWithPrimary(rawAssignees, issue.assignee_id, (id) => id)
      : issue.assignee_id !== null
        ? [issue.assignee_id]
        : [];
  const reviewerIds = roleRows.filter((r) => r.role === 'reviewer').map((r) => r.user_id);
  const ballRow = ballRes.results[0] as { user_id: number | null } | undefined;
  return { assigneeIds, reviewerIds, ballHolderId: ballRow?.user_id ?? null };
}

/** Reads the current assignees, reviewers, and ball holder for one issue in a single D1 batch. */
export async function readCurrentIssuePeople(db: D1Database, issue: Pick<IssueRow, 'id' | 'assignee_id'>): Promise<CurrentIssuePeople> {
  const [roleRes, ballRes] = await db.batch(currentIssuePeopleStatements(db, issue.id));
  return parseCurrentIssuePeople(issue, roleRes, ballRes);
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

/** Builds D1 statements that replace assignees/reviewers and upsert ball holder for an issue. */
export function buildPeopleSyncStatements(db: D1Database, issueId: number, input: ParsedPeopleInput, now: string): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  if (input.assigneeIds !== undefined) {
    stmts.push(db.prepare("DELETE FROM issue_assignees WHERE issue_id = ? AND role = 'assignee'").bind(issueId));
    for (const uid of input.assigneeIds) {
      stmts.push(
        db.prepare("INSERT INTO issue_assignees (issue_id, user_id, role, created_at) VALUES (?, ?, 'assignee', ?)").bind(issueId, uid, now)
      );
    }
  }
  if (input.reviewerIds !== undefined) {
    stmts.push(db.prepare("DELETE FROM issue_assignees WHERE issue_id = ? AND role = 'reviewer'").bind(issueId));
    for (const uid of input.reviewerIds) {
      stmts.push(
        db.prepare("INSERT INTO issue_assignees (issue_id, user_id, role, created_at) VALUES (?, ?, 'reviewer', ?)").bind(issueId, uid, now)
      );
    }
  }
  if (input.ballHolderId !== undefined) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO issue_ball_holders (issue_id, user_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(issue_id) DO UPDATE SET user_id = excluded.user_id, updated_at = excluded.updated_at`
        )
        .bind(issueId, input.ballHolderId, now)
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

/** Statements that read assignees, reviewers, ball holders, and categories for a JSON array of issue ids. */
export function peopleHydrationStatements(
  db: D1Database,
  idsJson: string
): [D1PreparedStatement, D1PreparedStatement, D1PreparedStatement] {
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
    categoryHydrationStatement(db, idsJson),
  ];
}

/** Applies the results of `peopleHydrationStatements` onto `issues`, falling back to `issue.assignee_id` when needed. */
export async function applyPeopleHydration<T extends HydratableIssue>(
  db: D1Database,
  issues: T[],
  [roleRes, ballRes, categoryRes]: [D1Result, D1Result, D1Result]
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

  return attachCategories(issues, categoryRes.results as CategoryHydrationRow[]).map((issue) => {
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
 * Hydrates assignees, reviewers, ball holder and categories onto an array of issues using batched D1 queries (no N+1).
 * Falls back cleanly to `issue.assignee_id` when a row exists in `issues` without a matching `issue_assignees` row.
 */
export async function hydrateIssuesWithPeople<T extends HydratableIssue>(db: D1Database, issues: T[]): Promise<HydratedIssue<T>[]> {
  if (issues.length === 0) return [];
  const idsJson = JSON.stringify([...new Set(issues.map((i) => i.id))]);
  const [roleRes, ballRes, categoryRes] = await db.batch(peopleHydrationStatements(db, idsJson));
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

  const now = nowSql();
  const [ballUpsertStmt] = buildPeopleSyncStatements(
    env.DB,
    issue.id,
    { assigneeIds: undefined, reviewerIds: undefined, ballHolderId: nextBallId },
    now
  );
  const [, updatedRes, cmRes] = await env.DB.batch([
    ballUpsertStmt,
    env.DB.prepare('UPDATE issues SET updated_by = ?, updated_at = ? WHERE id = ? RETURNING *').bind(user.id, now, issue.id),
    env.DB.prepare(
      'INSERT INTO issue_comments (issue_id, content, change_log_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(issue.id, '', JSON.stringify(changeLog), user.id, now, now),
  ]);
  const updated = (updatedRes.results[0] as IssueRow | undefined) ?? issue;
  const commentId = cmRes.meta.last_row_id;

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

  dispatchProjectWebhooks(env, ctx, {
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
  });

  const [hydrated] = await hydrateIssuesWithPeople(env.DB, [updated]);
  return { error: null, issue: hydrated, changeLog, commentId };
}
