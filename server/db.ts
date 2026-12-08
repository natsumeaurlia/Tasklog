import { nowSql } from './http.ts';
import { sendNotificationEmail } from './email.ts';
import type { EmailSendResult, MailChange } from './email.ts';
import { upsertSearchIndex } from './jp-search.ts';
import { filterNotifiableUsers } from './notification-prefs.ts';
import type { Env, ProjectRow, UserRow } from './types.ts';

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

/** A SQL condition and its bound values, which the statements of one write all carry so they apply together or not at all. */
export interface WriteGuard {
  sql: string;
  binds: (string | number)[];
}

export const UNGUARDED: WriteGuard = { sql: '1', binds: [] };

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
  const welcomeContent = `# ${projectName} のWikiへようこそ！

Wikiを利用することで複数のユーザーでドキュメントを編集し、記録を残していくことができます。
プロジェクトの概要や必要な情報をWikiの最初のページにまとめておけば、新しいメンバーがスムーズにプロジェクトに参加できるようになるでしょう。

## このプロジェクトの概要

プロジェクトの簡単な説明を記載します。

## 期間

おおまかなスケジュールや重要なイベント、最終的な期限を記載します。

## 事前準備

このプロジェクトに参加する方は、以下の事前準備を行ってください。

- GitHubリポジトリのアクセス権確認
- 開発環境のセットアップ
- 関連する課題の確認
`;
  const wikiRes = await db
    .prepare('INSERT INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?)')
    .bind(projectId, 'Home', welcomeContent, '["ドキュメント"]', creatorId || null, creatorId || null)
    .run();

  if (wikiRes.meta.last_row_id) {
    await db
      .prepare('INSERT INTO wiki_revisions (wiki_id, version, name, content, updated_by) VALUES (?, 1, ?, ?, ?)')
      .bind(wikiRes.meta.last_row_id, 'Home', welcomeContent, creatorId || null)
      .run();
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
  if (/^\d+$/.test(String(keyOrId))) {
    return db.prepare('SELECT * FROM projects WHERE id = ?').bind(Number(keyOrId)).first<ProjectRow>();
  }
  return db.prepare('SELECT * FROM projects WHERE project_key = UPPER(?)').bind(String(keyOrId)).first<ProjectRow>();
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
  let accessible: number[];
  if (projectId === null) {
    accessible = excludeGuests
      ? (
          await db
            .prepare("SELECT u.id FROM users u WHERE u.id IN (SELECT value FROM json_each(?)) AND u.role != 'guest'")
            .bind(JSON.stringify(named))
            .all<{ id: number }>()
        ).results.map((row) => row.id)
      : named;
  } else {
    const guestClause = excludeGuests ? "AND u.role != 'guest'" : '';
    const memberGuestClause = excludeGuests ? "AND pm.role != 'guest'" : '';
    accessible = (
      await db
        .prepare(
          `SELECT u.id FROM users u WHERE u.id IN (SELECT value FROM json_each(?)) ${guestClause} AND (u.role = 'admin'
             OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ? AND pm.user_id = u.id ${memberGuestClause}))`
        )
        .bind(JSON.stringify(named), projectId)
        .all<{ id: number }>()
    ).results.map((row) => row.id);
  }
  const unique = await filterNotifiableUsers(db, { userIds: accessible, issueId, reason, reasonFor });
  if (unique.length > 0) {
    const now = nowSql();
    await db.batch(
      unique.map((uid) =>
        db
          .prepare(
            `INSERT INTO notifications (user_id, project_id, issue_id, comment_id, activity_id, reason, is_read, sender_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .bind(uid, projectId, issueId, commentId, activityId, reasonFor?.(uid) ?? reason, senderId, now)
      )
    );
  }
  return unique;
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
    const [{ results: activeRecipients }, org] = await env.DB.batch([
      env.DB.prepare(
        `SELECT id, email, email_notifications FROM users
         WHERE id IN (SELECT value FROM json_each(?)) AND status = 'active'`
      ).bind(JSON.stringify(recipients)),
      env.DB.prepare('SELECT * FROM org_settings WHERE id = 1'),
    ]);
    const mailOrg = (org.results[0] as import('./types.ts').OrgSettingsRow | undefined) ?? null;
    return Promise.all(
      (activeRecipients as Pick<UserRow, 'id' | 'email' | 'email_notifications'>[])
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
