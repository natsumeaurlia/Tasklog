import { eq } from 'drizzle-orm';
import { randomHex, sha256Hex, verifyPassword } from './auth.ts';
import { notifyUsersAndEmail, recordActivity } from './db.ts';
import type { BackgroundContext } from './db.ts';
import { publicCropIds } from './diagrams/public-crop.ts';
import { sanitizeDisplayName } from './email.ts';
import { error, json, nowSql } from './http.ts';
import { PRIORITY_MAP } from './issues.ts';
import { reindexIssue } from './jp-search.ts';
import { orm } from './orm.ts';
import { parseBoolFlag } from './projects.ts';
import { clientRateKey, consumeRateLimit, rateLimitError, refundRateLimits } from './rate-limit.ts';
import { constantTimeEqual } from './totp.ts';
import { issueComments, issues } from './schema.ts';
import type { Env, IssueShareLinkRow, IssueWatcherRow, RequestBody, ShareApprovalStatus } from './types.ts';

export const SHARE_COOKIE_MAX_AGE_SEC = 12 * 60 * 60;
const SHARE_TOKEN_RE = /^[a-zA-Z0-9_-]{16,128}$/;
const AUTHOR_NAME_MAX = 80;
const COMMENT_CONTENT_MAX = 10000;
const APPROVAL_NOTE_MAX = 5000;
const CLIENT_AVATAR_COLOR = '#0f766e';

export interface ShareLinkMetadata {
  id: number;
  issue_id: number;
  active: boolean;
  enabled: boolean;
  allow_comments: boolean;
  allow_approval: boolean;
  approval_status: ShareApprovalStatus;
  approved_by_name: string;
  approved_at: string | null;
  approval_note: string;
  token_masked: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

interface ActiveShareRow {
  id: number;
  token_hash: string;
  issue_id: number;
  enabled: number;
  allow_comments: number;
  allow_approval: number;
  approval_status: ShareApprovalStatus;
  approved_by_name: string;
  approved_at: string | null;
  approval_note: string;
  project_id: number;
  issue_key: string;
  summary: string;
  description: string | null;
  priority_id: number;
  start_date: string | null;
  due_date: string | null;
  start_time: string;
  due_time: string;
  assignee_id: number | null;
  created_by: number | null;
  issue_created_at: string;
  issue_updated_at: string;
  status_name: string | null;
  status_color: string | null;
  is_closed: number | null;
  issue_type_name: string | null;
  issue_type_color: string | null;
}

interface PublicCommentRow {
  id: number;
  content: string;
  guest_author_name: string;
  created_at: string;
  updated_at: string;
  user_name: string | null;
  user_color: string | null;
}

export function serializeShareMetadata(row: IssueShareLinkRow): ShareLinkMetadata {
  return {
    id: row.id,
    issue_id: row.issue_id,
    active: row.enabled === 1,
    enabled: row.enabled === 1,
    allow_comments: row.allow_comments === 1,
    allow_approval: row.allow_approval === 1,
    approval_status: row.approval_status,
    approved_by_name: row.approved_by_name,
    approved_at: row.approved_at,
    approval_note: row.approval_note,
    token_masked: '********',
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function getShareMetadata(db: D1Database, issueId: number): Promise<ShareLinkMetadata | null> {
  const row = await db.prepare('SELECT * FROM issue_share_links WHERE issue_id = ?').bind(issueId).first<IssueShareLinkRow>();
  return row ? serializeShareMetadata(row) : null;
}

export interface UpsertShareResult {
  status: 200 | 201;
  share: ShareLinkMetadata;
  token?: string;
  share_path?: string;
}

export async function upsertShareLink(db: D1Database, issueId: number, userId: number, body: RequestBody): Promise<UpsertShareResult> {
  const now = nowSql();
  const existing = await db.prepare('SELECT * FROM issue_share_links WHERE issue_id = ?').bind(issueId).first<IssueShareLinkRow>();

  if (!existing) {
    const token = randomHex(24);
    const tokenHash = await sha256Hex(token);
    const enabled = body.enabled !== undefined ? (parseBoolFlag(body.enabled) ? 1 : 0) : 1;
    const allowComments = body.allow_comments !== undefined ? (parseBoolFlag(body.allow_comments) ? 1 : 0) : 1;
    const allowApproval = body.allow_approval !== undefined ? (parseBoolFlag(body.allow_approval) ? 1 : 0) : 1;
    const created = (await db
      .prepare(
        `INSERT INTO issue_share_links (
           issue_id, token_hash, enabled, allow_comments, allow_approval,
           approval_status, approved_by_name, approved_at, approval_note,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', '', NULL, '', ?, ?, ?)
         RETURNING *`
      )
      .bind(issueId, tokenHash, enabled, allowComments, allowApproval, userId, now, now)
      .first<IssueShareLinkRow>())!;
    return {
      status: 201,
      share: serializeShareMetadata(created),
      token,
      share_path: `#/share/${token}`,
    };
  }

  const hasSettingInput =
    body.enabled !== undefined ||
    body.allow_comments !== undefined ||
    body.allow_approval !== undefined ||
    body.reset_approval !== undefined;
  const shouldRegenerate = parseBoolFlag(body.regenerate) || !hasSettingInput;
  const enabled = body.enabled !== undefined ? (parseBoolFlag(body.enabled) ? 1 : 0) : existing.enabled;
  const allowComments = body.allow_comments !== undefined ? (parseBoolFlag(body.allow_comments) ? 1 : 0) : existing.allow_comments;
  const allowApproval = body.allow_approval !== undefined ? (parseBoolFlag(body.allow_approval) ? 1 : 0) : existing.allow_approval;
  const resetApproval = parseBoolFlag(body.reset_approval);

  const approvalStatus: ShareApprovalStatus = resetApproval ? 'pending' : existing.approval_status;
  const approvedByName = resetApproval ? '' : existing.approved_by_name;
  const approvedAt = resetApproval ? null : existing.approved_at;
  const approvalNote = resetApproval ? '' : existing.approval_note;

  if (shouldRegenerate) {
    const token = randomHex(24);
    const tokenHash = await sha256Hex(token);
    const updated = (await db
      .prepare(
        `UPDATE issue_share_links
            SET token_hash = ?, enabled = ?, allow_comments = ?, allow_approval = ?,
                approval_status = ?, approved_by_name = ?, approved_at = ?, approval_note = ?,
                updated_at = ?
          WHERE issue_id = ?
          RETURNING *`
      )
      .bind(tokenHash, enabled, allowComments, allowApproval, approvalStatus, approvedByName, approvedAt, approvalNote, now, issueId)
      .first<IssueShareLinkRow>())!;
    return {
      status: 200,
      share: serializeShareMetadata(updated),
      token,
      share_path: `#/share/${token}`,
    };
  }

  const updated = (await db
    .prepare(
      `UPDATE issue_share_links
          SET enabled = ?, allow_comments = ?, allow_approval = ?,
              approval_status = ?, approved_by_name = ?, approved_at = ?, approval_note = ?,
              updated_at = ?
        WHERE issue_id = ?
        RETURNING *`
    )
    .bind(enabled, allowComments, allowApproval, approvalStatus, approvedByName, approvedAt, approvalNote, now, issueId)
    .first<IssueShareLinkRow>())!;
  return {
    status: 200,
    share: serializeShareMetadata(updated),
  };
}

export async function revokeShareLink(db: D1Database, issueId: number): Promise<void> {
  await db.prepare('DELETE FROM issue_share_links WHERE issue_id = ?').bind(issueId).run();
}

export function decodeShareToken(rawParamValue: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawParamValue).trim();
  } catch {
    return null;
  }
  return SHARE_TOKEN_RE.test(decoded) ? decoded : null;
}

async function resolveActiveShare(db: D1Database, rawParamValue: string): Promise<ActiveShareRow | null> {
  const token = decodeShareToken(rawParamValue);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  return db
    .prepare(
      `SELECT l.id, l.token_hash, l.issue_id, l.enabled, l.allow_comments, l.allow_approval,
              l.approval_status, l.approved_by_name, l.approved_at, l.approval_note,
              i.project_id, i.issue_key, i.summary, i.description, i.priority_id,
              i.start_date, i.due_date, i.start_time, i.due_time, i.assignee_id, i.created_by,
              i.created_at AS issue_created_at, i.updated_at AS issue_updated_at,
              st.name AS status_name, st.color AS status_color, st.is_closed,
              it.name AS issue_type_name, it.color AS issue_type_color
         FROM issue_share_links l
         JOIN issues i ON i.id = l.issue_id
         LEFT JOIN statuses st ON st.id = i.status_id
         LEFT JOIN issue_types it ON it.id = i.issue_type_id
        WHERE l.token_hash = ? AND l.enabled = 1`
    )
    .bind(tokenHash)
    .first<ActiveShareRow>();
}

function shareNotFound(): Response {
  return error('共有リンクが見つからないか、無効になっています', 404, 'SHARE_NOT_FOUND');
}

function validateAuthorName(raw: unknown): { value: string; problem: null } | { value: null; problem: Response } {
  const authorName = (typeof raw === 'string' ? raw : '').replace(/\p{Cc}+/gu, ' ').trim();
  if (!authorName) return { value: null, problem: error('お名前を入力してください', 400, 'INVALID_INPUT') };
  if (authorName.length > AUTHOR_NAME_MAX) {
    return { value: null, problem: error(`お名前は${AUTHOR_NAME_MAX}文字以内で入力してください`, 400, 'INVALID_INPUT') };
  }
  return { value: authorName, problem: null };
}

function formatPublicShareState(
  link: Pick<ActiveShareRow, 'allow_comments' | 'allow_approval' | 'approval_status' | 'approved_by_name' | 'approved_at' | 'approval_note'>
) {
  return {
    allow_comments: link.allow_comments === 1,
    allow_approval: link.allow_approval === 1,
    approval_status: link.approval_status,
    approved_by_name: link.approved_by_name,
    approved_at: link.approved_at,
    approval_note: link.approval_note,
  };
}

async function notifyShareStakeholders(
  env: Env,
  ctx: BackgroundContext,
  origin: string,
  link: ActiveShareRow,
  {
    commentId,
    commentText,
    authorName,
    activityContent,
  }: {
    commentId: number;
    commentText: string;
    authorName: string;
    activityContent: Record<string, unknown>;
  }
): Promise<void> {
  const activityId = await recordActivity(env.DB, {
    projectId: link.project_id,
    type: 3,
    issueId: link.issue_id,
    commentId,
    content: activityContent,
    userId: null,
  });

  const watcherRows = await env.DB.prepare('SELECT user_id FROM issue_watchers WHERE issue_id = ?')
    .bind(link.issue_id)
    .all<Pick<IssueWatcherRow, 'user_id'>>();
  const notifyIds: (number | null)[] = [link.assignee_id, link.created_by, ...watcherRows.results.map((w) => w.user_id)];

  await notifyUsersAndEmail(env, ctx, {
    userIds: notifyIds,
    // The mail cuts a name at 60 characters, so the guest's name is cut first and the mark always stays.
    sender: { id: null, name: `${sanitizeDisplayName(authorName, 53)} (外部共有)` },
    origin,
    projectId: link.project_id,
    issueId: link.issue_id,
    issueKey: link.issue_key,
    summary: link.summary,
    commentId,
    commentText,
    activityId,
    reason: 'comment',
  });
}

/** Public read view for a valid, enabled share token. Never exposes emails, internal notes, or private project data. */
export async function handlePublicShareGet(db: D1Database, rawParamValue: string, includeCrops = false): Promise<Response> {
  const link = await resolveActiveShare(db, rawParamValue);
  if (!link) return shareNotFound();

  const { results: commentRows } = await db
    .prepare(
      `SELECT cm.id, cm.content, cm.guest_author_name, cm.created_at, cm.updated_at,
              u.name AS user_name, u.avatar_color AS user_color
         FROM issue_comments cm
         LEFT JOIN users u ON u.id = cm.created_by
        WHERE cm.issue_id = ? AND cm.is_internal = 0 AND TRIM(cm.content) != ''
        ORDER BY cm.created_at ASC, cm.id ASC`
    )
    .bind(link.issue_id)
    .all<PublicCommentRow>();

  return json({
    issue: {
      issue_key: link.issue_key,
      summary: link.summary,
      description: link.description || '',
      status_name: link.status_name || '未対応',
      status_color: link.status_color || '#E5484D',
      is_closed: link.is_closed === 1,
      issue_type_name: link.issue_type_name || '',
      issue_type_color: link.issue_type_color || '#1C7ED6',
      priority_id: link.priority_id,
      priority_name: PRIORITY_MAP[link.priority_id] || '中',
      start_date: link.start_date || '',
      due_date: link.due_date || '',
      start_time: link.start_time || '',
      due_time: link.due_time || '',
      created_at: link.issue_created_at,
      updated_at: link.issue_updated_at,
    },
    share: formatPublicShareState(link),
    ...(includeCrops ? { diagram_crops: await publicCropIds(db, { kind: 'issue', tokenHash: link.token_hash }) } : {}),
    comments: commentRows.map((cm) => ({
      id: cm.id,
      author_name: cm.guest_author_name || cm.user_name || '担当者',
      author_color: cm.guest_author_name ? CLIENT_AVATAR_COLOR : cm.user_color || '#4655C4',
      is_client: Boolean(cm.guest_author_name),
      content: cm.content,
      created_at: cm.created_at,
      updated_at: cm.updated_at,
    })),
  });
}

async function addClientComment(db: D1Database, issueId: number, content: string, authorName: string, now: string): Promise<number> {
  const cmRes = await orm(db)
    .insert(issueComments)
    .values({ issue_id: issueId, content, guest_author_name: authorName, created_at: now, updated_at: now })
    .run();
  await orm(db).update(issues).set({ updated_at: now }).where(eq(issues.id, issueId)).run();
  return cmRes.meta.last_row_id;
}

/** Public client comment submission for an active share token with `allow_comments = 1`. */
export async function handlePublicShareComment(
  env: Env,
  ctx: BackgroundContext,
  origin: string,
  rawParamValue: string,
  body: RequestBody
): Promise<Response> {
  const link = await resolveActiveShare(env.DB, rawParamValue);
  if (!link) return shareNotFound();
  if (link.allow_comments !== 1) {
    return error('この共有リンクではコメント投稿が無効になっています', 403, 'COMMENTS_DISABLED');
  }

  const authorCheck = validateAuthorName(body.author_name);
  if (authorCheck.problem) return authorCheck.problem;
  const authorName = authorCheck.value;

  const content = String(body.content || '').trim();
  if (!content) return error('コメントを入力してください', 400, 'INVALID_INPUT');
  if (content.length > COMMENT_CONTENT_MAX) {
    return error(`コメントは${COMMENT_CONTENT_MAX}文字以内で入力してください`, 400, 'INVALID_INPUT');
  }

  const now = nowSql();
  const commentId = await addClientComment(env.DB, link.issue_id, content, authorName, now);
  await reindexIssue(env.DB, link.issue_id);

  await notifyShareStakeholders(env, ctx, origin, link, {
    commentId,
    commentText: content,
    authorName,
    activityContent: {
      issue_key: link.issue_key,
      summary: link.summary,
      comment: content.slice(0, 140),
      guest_author_name: authorName,
    },
  });

  return json(
    {
      comment: {
        id: commentId,
        author_name: authorName,
        author_color: CLIENT_AVATAR_COLOR,
        is_client: true,
        content,
        created_at: now,
        updated_at: now,
      },
    },
    201
  );
}

/** Public client review submission (`approved` or `changes_requested`) for an active share token with `allow_approval = 1`. */
export async function handlePublicShareApprove(
  env: Env,
  ctx: BackgroundContext,
  origin: string,
  rawParamValue: string,
  body: RequestBody
): Promise<Response> {
  const link = await resolveActiveShare(env.DB, rawParamValue);
  if (!link) return shareNotFound();
  if (link.allow_approval !== 1) {
    return error('この共有リンクでは承認操作が無効になっています', 403, 'APPROVAL_DISABLED');
  }

  const status = body.status;
  if (status !== 'approved' && status !== 'changes_requested') {
    return error('承認ステータスは approved または changes_requested を指定してください', 400, 'INVALID_INPUT');
  }

  const authorCheck = validateAuthorName(body.author_name);
  if (authorCheck.problem) return authorCheck.problem;
  const authorName = authorCheck.value;

  const note = String(body.note || '').trim();
  if (note.length > APPROVAL_NOTE_MAX) {
    return error(`レビューコメントは${APPROVAL_NOTE_MAX}文字以内で入力してください`, 400, 'INVALID_INPUT');
  }

  const now = nowSql();
  const decisionHeader = status === 'approved' ? '【クライアント承認】承認しました。' : '【修正依頼】修正を依頼しました。';
  const summaryComment = note ? `${decisionHeader}\n\n${note}` : decisionHeader;

  await env.DB.prepare(
    `UPDATE issue_share_links
        SET approval_status = ?, approved_by_name = ?, approved_at = ?, approval_note = ?, updated_at = ?
      WHERE id = ?`
  )
    .bind(status, authorName, now, note, now, link.id)
    .run();

  const commentId = await addClientComment(env.DB, link.issue_id, summaryComment, authorName, now);
  await reindexIssue(env.DB, link.issue_id);

  await notifyShareStakeholders(env, ctx, origin, link, {
    commentId,
    commentText: summaryComment,
    authorName,
    activityContent: {
      issue_key: link.issue_key,
      summary: link.summary,
      comment: summaryComment.slice(0, 140),
      guest_author_name: authorName,
      approval_status: status,
    },
  });

  return json({
    share: formatPublicShareState({
      allow_comments: link.allow_comments,
      allow_approval: link.allow_approval,
      approval_status: status,
      approved_by_name: authorName,
      approved_at: now,
      approval_note: note,
    }),
    comment: {
      id: commentId,
      author_name: authorName,
      author_color: CLIENT_AVATAR_COLOR,
      is_client: true,
      content: summaryComment,
      created_at: now,
      updated_at: now,
    },
  });
}

// Only the server knows the salted password hash, so no one else can compute the proof for a password link.
// The issue time is included so a copied cookie stops working when the browser would have dropped it.
const shareProof = (token: string, passwordHash: string | null, issuedSec: string) => sha256Hex(`${token}:${passwordHash}:${issuedSec}`);

export async function issueShareProof(token: string, passwordHash: string | null): Promise<string> {
  const issuedSec = String(Math.floor(Date.now() / 1000));
  return `${issuedSec}.${await shareProof(token, passwordHash, issuedSec)}`;
}

export async function verifyShareProof(token: string, passwordHash: string | null, issuedSec: string, hash: string): Promise<boolean> {
  const age = Date.now() / 1000 - Number(issuedSec);
  // The next request may reach a Worker whose clock runs a little behind the one that issued the cookie.
  return age > -60 && age < SHARE_COOKIE_MAX_AGE_SEC && constantTimeEqual(hash, await shareProof(token, passwordHash, issuedSec));
}

export async function sharePasswordRefusal(
  db: D1Database,
  request: Request,
  bucket: string,
  passwordHash: string,
  password: unknown
): Promise<Response | null> {
  // Counted before checking the password to block parallel bursts, and refunded on match; IP first so one address cannot drain the link budget.
  const rules = [
    { key: `${bucket}:${clientRateKey(request)}`, limit: 10, windowSec: 900 },
    { key: bucket, limit: 100, windowSec: 900 },
  ];
  const taken = [];
  for (const rule of rules) {
    const used = await consumeRateLimit(db, rule);
    taken.push({ key: rule.key, resetAt: used.resetAt });
    if (!used.allowed) {
      await refundRateLimits(db, taken);
      return rateLimitError(used.retryAfterSec, 'パスワードの試行が多すぎます。しばらく待ってから再試行してください。');
    }
  }
  if (typeof password !== 'string' || !password || password.length > 128 || !(await verifyPassword(password, passwordHash))) {
    return error('パスワードが正しくありません', 401, 'INVALID_PASSWORD');
  }
  await refundRateLimits(db, taken);
  return null;
}
