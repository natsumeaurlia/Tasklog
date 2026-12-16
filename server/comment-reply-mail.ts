import { and, eq, exists, notExists, sql } from 'drizzle-orm';
import { sha256Hex } from './auth.ts';
import { recipientAccess } from './db.ts';
import { waitForDeliveries } from './deliveries.ts';
import { readMailSettings, sendNotificationEmail } from './email.ts';
import { wantsReplyNotification } from './notification-prefs.ts';
import { orm } from './orm.ts';
import { notifications, orgSettings, users } from './schema.ts';
import type { Env, OrgSettingsRow } from './types.ts';

export const REPLY_MAIL_DELAY_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;

type ReplyMail = {
  id: number;
  user_id: number;
  reason: string;
  reply_email_origin: string | null;
  reply_email_claim: string | null;
  reply_email_due: number | null;
  reply_email_attempts: number;
  reply_email_key: string | null;
  recent: number;
  email: string;
  email_notifications: number;
  actor_name: string | null;
  content: string;
  is_internal: number;
  issue_id: number;
  project_id: number;
  issue_key: string;
  summary: string;
};

const mailPolicy = [
  'email_allowed_domains_json',
  'email_restrict_content',
  'email_hide_issue_body',
  'email_hide_comment_body',
  'email_provider',
  'resend_from',
  'resend_api_key',
] as const;

async function deliver(env: Env, row: ReplyMail, origin: string, org: OrgSettingsRow | null, mayReload = true): Promise<void> {
  const db = orm(env.DB);
  const claim: { id: string; key: string | null } = { id: crypto.randomUUID(), key: null };
  // A concurrent HTTP retry or scheduled run can only take the exact state it read.
  const pending = and(
    eq(notifications.id, row.id),
    eq(notifications.reply_email_pending, 1),
    eq(notifications.reply_email_attempts, row.reply_email_attempts),
    sql`${notifications.reply_email_due} IS ${row.reply_email_due}`,
    sql`${notifications.reply_email_claim} IS ${row.reply_email_claim}`
  );
  const settings = db.select({ id: orgSettings.id }).from(orgSettings);
  const samePolicy = org
    ? exists(settings.where(and(eq(orgSettings.id, 1), ...mailPolicy.map((key) => sql`${orgSettings[key]} IS ${org[key]}`))))
    : notExists(settings.where(eq(orgSettings.id, 1)));
  let owner = and(pending, samePolicy);
  let retry = false;
  if (row.email_notifications && row.reply_email_attempts < MAX_ATTEMPTS && row.recent) {
    const outcome = await sendNotificationEmail(
      env,
      env.DB,
      {
        toEmail: row.email,
        origin,
        issueKey: row.issue_key,
        summary: row.summary,
        commentText: row.content,
        actorName: row.actor_name || 'Tasklog',
        reason: row.reason,
      },
      org,
      async (provider, message) => {
        const key =
          provider === 'resend' || provider === 'void-platform' ? await sha256Hex(JSON.stringify([provider, row.id, message])) : null;
        // Both interrupted and rate-limited deliveries must reuse the first attempt's key.
        if (row.reply_email_attempts > 0 && (!key || key !== row.reply_email_key)) return false;
        const eligible = db
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.id, row.user_id),
              eq(users.email, row.email),
              eq(users.status, 'active'),
              eq(users.email_notifications, 1),
              recipientAccess(row.project_id, Boolean(row.is_internal)),
              wantsReplyNotification(row.issue_id, sql`${row.reason}`)
            )
          );
        const taken = await db
          .update(notifications)
          .set({
            reply_email_claim: claim.id,
            reply_email_attempts: row.reply_email_attempts + 1,
            reply_email_due: Date.now() + REPLY_MAIL_DELAY_MS,
            reply_email_origin: origin,
            reply_email_key: key,
          })
          .where(and(owner, exists(eligible)))
          .returning({ id: notifications.id });
        if (!taken.length) return false;
        claim.key = key;
        owner = and(eq(notifications.id, row.id), eq(notifications.reply_email_claim, claim.id));
        return key ? { idempotencyKey: key } : {};
      }
    );
    if ('skipped' in outcome && outcome.reason === 'not_pending' && mayReload) {
      const latest = await readMailSettings(env.DB);
      if (mailPolicy.some((key) => latest?.[key] !== org?.[key])) {
        // Regenerate the body and delivery key from the new policy. Never reuse the older rendering.
        return deliver(env, row, origin, latest, false);
      }
    }
    retry = claim.key !== null && 'sent' in outcome && outcome.rejected === true && row.reply_email_attempts + 1 < MAX_ATTEMPTS;
  }

  await db
    .update(notifications)
    .set({
      reply_email_pending: Number(retry),
      reply_email_due: retry ? Date.now() + REPLY_MAIL_DELAY_MS : null,
      reply_email_origin: retry ? origin : null,
      reply_email_claim: null,
      reply_email_key: retry ? claim.key : null,
    })
    .where(owner);
}

/** The reply route handles the first attempt. A scheduled run recovers due recipients without replaying the comment. */
export async function dispatchReplyEmails(env: Env, reply?: { replyId: number; origin: string }) {
  const [pending, settings] = await env.DB.batch([
    env.DB.prepare(
      `SELECT n.id, n.user_id, n.reason, n.reply_email_origin, n.reply_email_claim, n.reply_email_due,
        n.reply_email_attempts, n.reply_email_key, n.created_at > datetime('now', '-23 hours') AS recent,
        u.email, u.email_notifications, sender.name AS actor_name, c.content, c.is_internal,
        i.id AS issue_id, i.project_id, i.issue_key, i.summary
      FROM notifications n JOIN users u ON u.id = n.user_id
      JOIN issue_comments c ON c.id = n.comment_id AND c.issue_id = n.issue_id
      JOIN issues i ON i.id = c.issue_id AND i.project_id = n.project_id
      LEFT JOIN users sender ON sender.id = n.sender_id
      WHERE n.reply_email_pending = 1 AND ${
        reply
          ? 'n.comment_id = ? AND (n.reply_email_attempts = 0 OR n.reply_email_due <= ?)'
          : 'n.reply_email_due <= ? ORDER BY n.reply_email_due, n.id LIMIT 10'
      }`
    ).bind(...(reply ? [reply.replyId] : []), Date.now()),
    env.DB.prepare('SELECT * FROM org_settings WHERE id = 1'),
  ]);
  const org = (settings.results[0] as OrgSettingsRow | undefined) ?? null;
  await waitForDeliveries(
    (pending.results as ReplyMail[]).map((row) => deliver(env, row, row.reply_email_origin ?? reply?.origin ?? env.APP_URL ?? '', org))
  );
}
