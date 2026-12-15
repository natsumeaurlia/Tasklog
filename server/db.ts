import { and, eq, exists, sql } from 'drizzle-orm';
import { nowSql } from './http.ts';
import { sendNotificationEmail } from './email.ts';
import type { EmailSendResult, MailChange } from './email.ts';
import { upsertSearchIndex } from './jp-search.ts';
import { allowsNotification, filterNotifiableUsers } from './notification-prefs.ts';
import { insertEach, orm, rawBatchItem } from './orm.ts';
import {
  activities,
  issueComments,
  issueNotificationMutes,
  issueTypes,
  notifications,
  projects,
  userNotificationPrefs,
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
  /** A connected assistant writes as its owner. The owner can still have an in-app notification. */
  notifySenderInApp?: boolean;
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
  const insertType = insertEach(db, issueTypes);
  const stmts: D1PreparedStatement[] = [
    ...DEFAULT_ISSUE_TYPES.map(({ name, color, display_order }) => insertType({ project_id: projectId, name, color, display_order })),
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
  const res = await orm(db)
    .insert(activities)
    .values({
      project_id: projectId,
      type,
      issue_id: issueId,
      wiki_id: wikiId,
      comment_id: commentId,
      // Bound as is: content that serializes to undefined fails as before instead of storing the default '{}'.
      content_json: sql`${sql.param(JSON.stringify(content))}`,
      created_by: userId,
      created_at: nowSql(),
    });
  return res.meta.last_row_id || null;
}

// Use the live membership at each delivery boundary, including for internal notes.
export function recipientAccess(projectId: number | null = null, excludeGuests = false) {
  return and(
    excludeGuests ? sql`${users.role} != 'guest'` : undefined,
    projectId === null
      ? undefined
      : sql`(${users.role} = 'admin' OR EXISTS (
      SELECT 1 FROM project_members pm WHERE pm.project_id = ${projectId} AND pm.user_id = ${users.id}
      ${excludeGuests ? sql`AND pm.role != 'guest'` : sql``}))`
  );
}

export async function notifiableUserIds(
  db: D1Database,
  {
    userIds = [],
    senderId = null,
    notifySenderInApp = false,
    projectId = null,
    issueId = null,
    reason = 'mention',
    reasonFor,
    excludeGuests = false,
  }: NotifyInput
): Promise<number[]> {
  const named = [...new Set(userIds.filter((id) => id && (notifySenderInApp || id !== senderId)))] as number[];
  if (named.length === 0) return [];
  const access = recipientAccess(projectId, excludeGuests);
  const accessible = access
    ? (
        await orm(db)
          .select({ id: users.id })
          .from(users)
          .where(and(sql`${users.id} IN (SELECT value FROM json_each(${JSON.stringify(named)}))`, access))
      ).map((row) => row.id)
    : named;
  return filterNotifiableUsers(db, { userIds: accessible, issueId, reason, reasonFor });
}

async function notifyUsers(db: D1Database, input: NotifyInput): Promise<number[]> {
  const unique = await notifiableUserIds(db, input);
  if (unique.length === 0) return [];
  const { senderId = null, projectId = null, issueId = null, commentId = null, activityId = null, reason = 'mention', reasonFor } = input;
  const now = nowSql();
  const res = await db.batch(
    unique.map((uid) =>
      db
        .prepare(
          `INSERT INTO notifications (user_id, project_id, issue_id, comment_id, activity_id, reason, is_read, sender_id, created_at)
           SELECT u.id, ?, ?, ?, ?, ?, 0,
                  CASE WHEN ? IS NULL OR EXISTS (SELECT 1 FROM users s WHERE s.id = ?) THEN ? ELSE NULL END,
                  ?
             FROM users u
            WHERE u.id = ?
              AND (? IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id = ?))
              AND (? IS NULL OR EXISTS (SELECT 1 FROM issues i WHERE i.id = ?))
              AND (? IS NULL OR EXISTS (SELECT 1 FROM issue_comments cm WHERE cm.id = ?))
              AND (? IS NULL OR EXISTS (SELECT 1 FROM activities a WHERE a.id = ?))
           RETURNING user_id`
        )
        .bind(
          projectId,
          issueId,
          commentId,
          activityId,
          reasonFor?.(uid) ?? reason,
          senderId,
          senderId,
          senderId,
          now,
          uid,
          projectId,
          projectId,
          issueId,
          issueId,
          commentId,
          commentId,
          activityId,
          activityId
        )
    )
  );
  return res.flatMap((r) => (r.results as { user_id: number }[]).map((row) => row.user_id));
}

export function notificationTargets(input: NotifyAndEmailInput) {
  const { mentionedIds = [], ballHolderId, assigneeId, assignedIds = [], reviewerIds = [] } = input;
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
  return { ...input, senderId: input.sender?.id || null, reason: input.reason ?? 'update', reasonFor };
}

/** Creates in-app notifications and mails the recipients who opted into email alerts. */
export async function notifyUsersAndEmail(
  env: Env,
  ctx: BackgroundContext,
  input: NotifyAndEmailInput
): Promise<NotificationEmailOutcome[]> {
  const recipients = await notifyUsers(env.DB, notificationTargets(input));
  return emailNotifiedUsers(env, ctx, input, recipients);
}

// Keep the pending flag through template and transport preparation. At the provider boundary,
// only one sender can consume it, and a mute or access change also retires the pending mail.
async function claimReplyMail(d1: D1Database, input: NotifyAndEmailInput, replyId: number, userId: number, email: string, claim: string) {
  if (input.issueId == null || !input.commentText) return false;
  const db = orm(d1);
  const eligible = db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, userId),
        eq(users.email, email),
        eq(users.status, 'active'),
        eq(users.email_notifications, 1),
        recipientAccess(input.projectId, input.excludeGuests)
      )
    );
  const current = db
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.id, replyId),
        eq(issueComments.issue_id, input.issueId),
        eq(issueComments.is_internal, Number(input.excludeGuests)),
        eq(issueComments.content, input.commentText)
      )
    );
  const rows = await db
    .update(notifications)
    .set({ reply_email_pending: 0, reply_email_claim: claim })
    .where(and(eq(notifications.comment_id, replyId), eq(notifications.user_id, userId), eq(notifications.reply_email_pending, 1)))
    .returning({
      reason: notifications.reason,
      eligible: and(exists(eligible), exists(current))!,
      muted: exists(
        db
          .select()
          .from(issueNotificationMutes)
          .where(and(eq(issueNotificationMutes.user_id, userId), eq(issueNotificationMutes.issue_id, input.issueId)))
      ),
      mentionsOnly: exists(
        db
          .select()
          .from(userNotificationPrefs)
          .where(and(eq(userNotificationPrefs.user_id, userId), eq(userNotificationPrefs.mode, 'mentions_only')))
      ),
    });
  const row = rows.at(0);
  return Boolean(row?.eligible && allowsNotification(row.reason, Boolean(row.muted), Boolean(row.mentionsOnly)));
}

/** Send mail only for recipients whose in-app notifications have already committed. */
export async function emailNotifiedUsers(
  env: Env,
  ctx: BackgroundContext,
  input: NotifyAndEmailInput,
  recipients: number[] | { replyId: number }
): Promise<NotificationEmailOutcome[]> {
  const {
    sender,
    origin,
    issueKey = '',
    summary = '',
    description = '',
    commentText = '',
    changes = [],
    reason,
    reasonFor,
  } = notificationTargets(input);
  const ids = Array.isArray(recipients) ? recipients.filter((id) => id !== sender?.id) : null;
  if (ids?.length === 0) return [];

  const sendJob = (async () => {
    const pending = Array.isArray(recipients) ? null : recipients.replyId;
    const candidates =
      pending === null
        ? sql`SELECT value FROM json_each(${JSON.stringify(ids)})`
        : sql`SELECT user_id FROM notifications WHERE comment_id = ${pending} AND reply_email_pending = 1`;
    const active = rawBatchItem(
      env.DB,
      orm(env.DB)
        .select({ id: users.id, email: users.email, email_notifications: users.email_notifications })
        .from(users)
        .where(and(sql`${users.id} IN (${candidates})`, eq(users.status, 'active'), recipientAccess(input.projectId, input.excludeGuests)))
    );
    const statements = [active.statement, env.DB.prepare('SELECT * FROM org_settings WHERE id = 1')];
    if (pending !== null)
      statements.push(
        env.DB.prepare('SELECT user_id, reason FROM notifications WHERE comment_id = ? AND reply_email_pending = 1').bind(pending)
      );
    const results = await env.DB.batch(statements);
    const [activeRecipients, org] = results;
    const pendingRows = results.at(2)?.results as { user_id: number; reason: string }[] | undefined;
    const pendingReasons = new Map(pendingRows?.map((row) => [row.user_id, row.reason]));
    const mailOrg = (org.results[0] as import('./types.ts').OrgSettingsRow | undefined) ?? null;
    return Promise.all(
      active
        .rows(activeRecipients)
        .filter((u) => u.email && u.email_notifications !== 0 && u.id !== sender?.id && (pending === null || pendingReasons.has(u.id)))
        .map(async (u) => {
          const claim = pending === null ? null : crypto.randomUUID();
          const outcome = await sendNotificationEmail(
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
              reason: pendingReasons.get(u.id) ?? reasonFor(u.id) ?? reason,
            },
            mailOrg,
            pending === null || !claim ? undefined : () => claimReplyMail(env.DB, input, pending, u.id, u.email, claim)
          );
          if (claim && pending !== null) {
            // Only a definite rejection may reopen this recipient. A timeout might have delivered the mail.
            const retry = 'sent' in outcome && outcome.rejected === true;
            await orm(env.DB)
              .update(notifications)
              .set({ reply_email_pending: Number(retry), reply_email_claim: null })
              .where(
                and(eq(notifications.comment_id, pending), eq(notifications.user_id, u.id), eq(notifications.reply_email_claim, claim))
              );
          }
          return { userId: u.id, ...outcome };
        })
    );
  })();

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(sendJob);
  }
  return sendJob;
}
