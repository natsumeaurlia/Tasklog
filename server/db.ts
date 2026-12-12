import { and, eq, exists, fillPlaceholders, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { nowSql } from './http.ts';
import { sendNotificationEmail } from './email.ts';
import type { EmailSendResult, MailChange } from './email.ts';
import { upsertSearchIndex } from './jp-search.ts';
import { filterNotifiableUsers } from './notification-prefs.ts';
import { orm, rawBatchItem } from './orm.ts';
import {
  activities,
  issueComments,
  issues,
  notifications,
  orgSettings,
  projectMembers,
  projects,
  users,
  wikiRevisions,
  wikis,
} from './schema.ts';
import type { Env, ProjectRow } from './types.ts';

export interface ActivityInput {
  projectId: number | null;
  type: number;
  issueId?: number | null;
  wikiId?: number | null;
  commentId?: number | null;
  content?: Record<string, unknown>;
  userId?: number | null;
}

export interface NotifyInput {
  userIds?: (number | null | undefined)[];
  senderId?: number | null;
  projectId?: number | null;
  issueId?: number | null;
  commentId?: number | null;
  activityId?: number | null;
  /** What happened, for everyone `reasonFor` does not name otherwise: create, update or comment. */
  reason?: string;
  reasonFor?: (userId: number) => string | undefined;
  /** Exclude space guests and project-level guests (used for internal-only notes). */
  excludeGuests?: boolean;
}

export interface NotifyAndEmailInput extends Omit<NotifyInput, 'senderId' | 'reasonFor'> {
  sender?: { id?: number | null; name?: string | null } | null;
  /** Origin of the request that triggered the notification: the links in the mail point there. */
  origin: string;
  issueKey?: string;
  summary?: string;
  description?: string;
  commentText?: string;
  changes?: MailChange[];
  /** These users are told they were mentioned, whatever `reason` says. */
  mentionedIds?: number[];
  /** The user just made assignee is told so. */
  assigneeId?: number | null;
  /** Users newly added as assignees are told so. */
  assignedIds?: number[];
  /** Users newly added as reviewers are told so. */
  reviewerIds?: number[];
  /** The user newly given the ball is told so. */
  ballHolderId?: number | null;
}

export type NotificationEmailOutcome = { userId: number } & EmailSendResult;

/** Anything that can keep background work alive past the response. */
export type BackgroundContext = Pick<ExecutionContext, 'waitUntil'> | null | undefined;

export const DEFAULT_ISSUE_TYPES = [
  { name: 'タスク', color: '#1C7ED6', display_order: 1 },
  { name: 'バグ', color: '#CE2C31', display_order: 2 },
  { name: '要望', color: '#8E4EC6', display_order: 3 },
  { name: 'その他', color: '#687076', display_order: 4 },
];

export const DEFAULT_STATUSES = [
  { name: '未対応', color: '#E5484D', display_order: 1, is_closed: 0 },
  { name: '処理中', color: '#3E63DD', display_order: 2, is_closed: 0 },
  { name: '処理済み', color: '#F5A524', display_order: 3, is_closed: 0 },
  { name: '完了', color: '#30A46C', display_order: 4, is_closed: 1 },
];

export const PRIORITIES = [
  { id: 2, name: '高' },
  { id: 3, name: '中' },
  { id: 4, name: '低' },
];

export const RESOLUTIONS = [
  { id: 0, name: '対応済み' },
  { id: 1, name: '対応しない' },
  { id: 2, name: '無効' },
  { id: 3, name: '重複' },
  { id: 4, name: '再現しない' },
];

export async function initProjectDefaults(
  db: D1Database,
  projectId: number,
  creatorId: number | null | undefined,
  projectName: string
): Promise<void> {
  const stmts: D1PreparedStatement[] = [
    ...DEFAULT_ISSUE_TYPES.map((t) =>
      db
        .prepare('INSERT INTO issue_types (project_id, name, color, display_order) VALUES (?, ?, ?, ?)')
        .bind(projectId, t.name, t.color, t.display_order)
    ),
    ...DEFAULT_STATUSES.map((s) =>
      db
        .prepare('INSERT INTO statuses (project_id, name, color, display_order, is_closed) VALUES (?, ?, ?, ?, ?)')
        .bind(projectId, s.name, s.color, s.display_order, s.is_closed)
    ),
  ];
  if (creatorId) {
    stmts.push(
      db
        .prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned) VALUES (?, ?, ?, 0)')
        .bind(projectId, creatorId, 'admin')
    );
  }
  await db.batch(stmts);
  const welcomeContent = `# ${projectName}

このプロジェクトの目的、進行ルール、よく使うリンクをまとめるトップページです。\`[[ページ名]]\` と書くと同じプロジェクト内の別ページへリンクできます。

## 目的・ゴール

取り組む内容と完了条件を記入します。

## リンク・参照先

- リポジトリや設計ドキュメント
- 定例メモ・運用手順
`;
  const wikiRes = await orm(db)
    .insert(wikis)
    .values({
      project_id: projectId,
      name: 'Home',
      content: welcomeContent,
      tags_json: '["ドキュメント"]',
      version: 1,
      created_by: creatorId || null,
      updated_by: creatorId || null,
    });

  if (wikiRes.meta.last_row_id) {
    await orm(db)
      .insert(wikiRevisions)
      .values({ wiki_id: wikiRes.meta.last_row_id, version: 1, name: 'Home', content: welcomeContent, updated_by: creatorId || null });
    await upsertSearchIndex(db, {
      entityType: 'wiki',
      entityId: wikiRes.meta.last_row_id,
      projectId,
      entityKey: 'Home',
      title: 'Home',
      body: welcomeContent,
      updatedAt: nowSql(),
    });
  }
}

export async function getProjectByKeyOrId(db: D1Database, keyOrId: string | number): Promise<ProjectRow | null> {
  const where = /^\d+$/.test(String(keyOrId)) ? eq(projects.id, Number(keyOrId)) : eq(projects.project_key, sql`UPPER(${String(keyOrId)})`);
  return (await orm(db).select().from(projects).where(where).get()) ?? null;
}

export async function recordActivity(
  db: D1Database,
  { projectId, type, issueId = null, wikiId = null, commentId = null, content = {}, userId = null }: ActivityInput
): Promise<number | null> {
  const res = await db
    .prepare(
      `INSERT INTO activities (project_id, type, issue_id, wiki_id, comment_id, content_json, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(projectId, type, issueId, wikiId, commentId, JSON.stringify(content), userId, nowSql())
    .run();
  return res.meta.last_row_id || null;
}

async function notifyUsers(
  db: D1Database,
  {
    userIds = [],
    senderId = null,
    projectId = null,
    issueId = null,
    commentId = null,
    activityId = null,
    reason = 'mention',
    reasonFor,
    excludeGuests = false,
  }: NotifyInput
): Promise<number[]> {
  const named = [...new Set(userIds.filter((id) => id && id !== senderId))] as number[];
  if (named.length === 0) return [];
  // A notification shows the issue's key and summary, so someone who cannot open the project is not told.
  // Internal notes additionally exclude guest users at both the space and project levels.
  const among = sql`${users.id} IN (SELECT value FROM json_each(${JSON.stringify(named)}))`;
  let accessible: number[];
  if (projectId === null) {
    accessible = excludeGuests
      ? (
          await orm(db)
            .select({ id: users.id })
            .from(users)
            .where(and(among, ne(users.role, 'guest')))
        ).map((row) => row.id)
      : named;
  } else {
    const member = orm(db)
      .select({ one: sql`1` })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.project_id, projectId),
          eq(projectMembers.user_id, users.id),
          excludeGuests ? ne(projectMembers.role, 'guest') : undefined
        )
      );
    accessible = (
      await orm(db)
        .select({ id: users.id })
        .from(users)
        .where(and(among, excludeGuests ? ne(users.role, 'guest') : undefined, or(eq(users.role, 'admin'), exists(member))))
    ).map((row) => row.id);
  }
  const unique = await filterNotifiableUsers(db, { userIds: accessible, issueId, reason, reasonFor });
  if (unique.length === 0) return [];
  const now = nowSql();
  const q = orm(db);
  const sender = alias(users, 's');
  const found = (id: number | null, table: typeof sender | typeof projects | typeof issues | typeof issueComments | typeof activities) => {
    const row = q
      .select({ one: sql`1` })
      .from(table)
      .where(eq(table.id, sql`${id}`));
    return sql`(${id} IS NULL OR ${exists(row)})`;
  };
  const known = [found(projectId, projects), found(issueId, issues), found(commentId, issueComments), found(activityId, activities)];
  const senderOrNull = sql`CASE WHEN ${found(senderId, sender)} THEN ${senderId} ELSE NULL END`.as('sender_id');
  const values = unique.map((uid) => ({ uid, reason: reasonFor?.(uid) ?? reason }));
  const built = q
    .insert(notifications)
    .select(
      q
        .select({
          // Drizzle's insert … select writes every column in table order; a null id is numbered as an omitted one is.
          id: sql`null`.as('id'),
          user_id: users.id,
          project_id: sql`${projectId}`.as('project_id'),
          issue_id: sql`${issueId}`.as('issue_id'),
          comment_id: sql`${commentId}`.as('comment_id'),
          activity_id: sql`${activityId}`.as('activity_id'),
          reason: sql`${sql.placeholder('reason')}`.as('reason'),
          is_read: sql`0`.as('is_read'),
          sender_id: senderOrNull,
          created_at: sql`${now}`.as('created_at'),
        })
        .from(users)
        .where(and(eq(users.id, sql.placeholder('uid')), ...known))
    )
    .returning({ user_id: notifications.user_id });
  const prepared = built.prepare();
  const query = prepared.getQuery();
  const item = rawBatchItem(db, {
    all: () => prepared.all(values[0]),
    prepare: () => ({
      getQuery: () => ({ ...query, params: fillPlaceholders(query.params, values[0]) }),
      mapAllResult: (result, isFromBatch) => prepared.mapAllResult(result, isFromBatch),
    }),
  });
  const res = await db.batch(values.map((value) => item.statement.bind(...fillPlaceholders(query.params, value))));
  return res.flatMap((r) => item.rows(r).map((row) => row.user_id));
}

/**
 * Creates in-app notifications and mails the recipients who opted into email alerts.
 * Each recipient is told why they hear about it: a mention, being made assignee, or `reason` for everyone else.
 */
export async function notifyUsersAndEmail(
  env: Env,
  ctx: BackgroundContext,
  {
    userIds = [],
    sender = null,
    origin,
    projectId = null,
    issueId = null,
    issueKey = '',
    summary = '',
    description = '',
    commentId = null,
    commentText = '',
    changes = [],
    activityId = null,
    reason = 'update',
    mentionedIds = [],
    assigneeId = null,
    excludeGuests = false,
    assignedIds = [],
    reviewerIds = [],
    ballHolderId = null,
  }: NotifyAndEmailInput
): Promise<NotificationEmailOutcome[]> {
  const reasonFor = (uid: number) =>
    mentionedIds.includes(uid)
      ? 'mention'
      : uid === ballHolderId
        ? 'ball'
        : uid === assigneeId || assignedIds.includes(uid)
          ? 'assign'
          : reviewerIds.includes(uid)
            ? 'review'
            : undefined;
  const recipients = await notifyUsers(env.DB, {
    userIds,
    senderId: sender?.id || null,
    projectId,
    issueId,
    commentId,
    activityId,
    reason,
    reasonFor,
    excludeGuests,
  });
  if (recipients.length === 0) return [];

  const sendJob = (async () => {
    const db = orm(env.DB);
    const [activeRecipients, [mailOrg = null]] = await db.batch([
      db
        .select({ id: users.id, email: users.email, email_notifications: users.email_notifications })
        .from(users)
        .where(and(sql`${users.id} IN (SELECT value FROM json_each(${JSON.stringify(recipients)}))`, eq(users.status, 'active'))),
      db.select().from(orgSettings).where(eq(orgSettings.id, 1)),
    ]);
    return Promise.all(
      activeRecipients
        .filter((u) => u.email && u.email_notifications !== 0)
        .map(async (u) => ({
          userId: u.id,
          ...(await sendNotificationEmail(
            env,
            env.DB,
            {
              toEmail: u.email,
              origin,
              issueKey,
              summary,
              description,
              commentText,
              changes,
              actorName: sender?.name || 'Tasklog',
              reason: reasonFor(u.id) ?? reason,
            },
            mailOrg
          )),
        }))
    );
  })();

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(sendJob);
  }
  return sendJob;
}

export async function trackRecent(
  db: D1Database,
  userId: number | null | undefined,
  targetType: 'issue' | 'wiki' | 'project',
  targetId: number | null | undefined
): Promise<void> {
  if (!userId || !targetId) return;
  await db
    .prepare(
      `INSERT INTO recently_viewed (user_id, target_type, target_id, viewed_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET viewed_at = excluded.viewed_at`
    )
    .bind(userId, targetType, targetId, nowSql())
    .run();
}
