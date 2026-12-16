import { eq } from 'drizzle-orm';
import { sendEmail } from 'void/email';
import type { SendEmailError, SendEmailErrorCode, SendEmailResult } from 'void/email';
import { asText, safeJsonParse } from './http.ts';
import { orm } from './orm.ts';
import { orgSettings } from './schema.ts';
import type { Env, OrgSettingsRow } from './types.ts';

/**
 * Where a mail went. `sendEmail` from `void/email` picks the first three by itself: the local inbox of a dev server,
 * the Worker's `SEND_EMAIL` binding on the deployer's own Cloudflare account, or the Void platform's mail proxy.
 * `resend` is the HTTP API an organization can choose instead in its email settings.
 */
export type MailProvider = 'dev-inbox' | 'cloudflare-email' | 'void-platform' | 'resend';

export type MailSkipReason = 'not_pending' | 'missing_recipient' | 'domain_blocked' | 'no_provider_configured' | 'no_sender_configured';

/** A skipped mail was never handed to a provider; `detail` says why, in words an admin can act on. */
export type EmailSendResult =
  { skipped: true; reason: MailSkipReason; detail: string } | { sent: boolean; provider: MailProvider; error?: string; rejected?: boolean };

type MailEnv = Pick<Env, 'RESEND_API_KEY' | 'SEND_EMAIL'>;
type MailOrgSettings = Pick<OrgSettingsRow, 'email_provider' | 'resend_api_key' | 'resend_from'>;

/**
 * The sender when nothing configures one. Only a dev server's inbox or a test harness takes such mail, and both
 * store it without delivering, so the domain does not have to exist.
 */
const LOCAL_SENDER = 'Tasklog <noreply@tasklog.localhost>';

const VOID_EMAIL_SETUP_STEPS =
  'void.config.ts に email: { from: "Tasklog <noreply@mail.example.com>" } のように自分の Cloudflare ゾーンの送信元を設定し、bun run deploy で表示されるメール設定を承認してください。任意の宛先に送るには Workers Paid と Email Sending の有効化が必要です（void email setup --platform cloudflare）。';

const PROVIDER_SUMMARIES: Record<MailProvider, string> = {
  'dev-inbox': '開発サーバーのローカル受信箱に保存します（実際には配信しません）。受信箱の URL は開発サーバーの起動ログに表示されます。',
  'cloudflare-email': 'Cloudflare Email Service（Worker の SEND_EMAIL バインディング）で、void.config.ts の email.from から送信します。',
  'void-platform': 'Void プラットフォームのメール送信で、プロジェクトの送信元アドレスから送信します。',
  resend: 'Resend API で送信します。',
};

export type MailTransport =
  | { ready: true; provider: MailProvider; from: string | undefined; summary: string }
  | { ready: false; provider: MailProvider | null; reason: 'no_provider_configured' | 'no_sender_configured'; problem: string };

/**
 * Which provider the next mail would go through, and from which sender, or why none would take it.
 * `sendMail` follows exactly this answer, so the status the email settings show is the one sending uses.
 */
export async function resolveMailTransport(env: MailEnv, org: MailOrgSettings | null): Promise<MailTransport> {
  if (org?.email_provider === 'resend') {
    if (!(org.resend_api_key || env.RESEND_API_KEY)) {
      return {
        ready: false,
        provider: 'resend',
        reason: 'no_provider_configured',
        problem: 'Resend APIキーが未設定です。この画面で入力するか、bunx void secret put RESEND_API_KEY で設定してください。',
      };
    }
    if (!org.resend_from.includes('@')) {
      return {
        ready: false,
        provider: 'resend',
        reason: 'no_sender_configured',
        problem: 'Resend の送信元アドレスが未設定です。Resend で認証済みのドメインのアドレスを入力してください。',
      };
    }
    return { ready: true, provider: 'resend', from: org.resend_from, summary: `Resend API で ${org.resend_from} から送信します。` };
  }

  // Void keeps its own bindings and variables out of app code, so ask `sendEmail` itself. A message without recipients
  // fails validation before any transport is used, which makes this a probe that sends nothing. Its error tells
  // whether a transport is missing (BINDING_MISSING) or a transport has no default sender (INVALID_FROM).
  const probe = await sendEmail({ to: [], subject: 'probe', text: 'probe' });
  const missing = probe.ok ? null : firstFailure(probe).code;
  if (missing === 'BINDING_MISSING') {
    return {
      ready: false,
      provider: null,
      reason: 'no_provider_configured',
      problem: `メール送信が設定されていません。${VOID_EMAIL_SETUP_STEPS} Cloudflare を使わない場合は、送信プロバイダーで Resend を選んでください。`,
    };
  }
  if (env.SEND_EMAIL) {
    return missing === 'INVALID_FROM'
      ? {
          ready: false,
          provider: 'cloudflare-email',
          reason: 'no_sender_configured',
          problem: `SEND_EMAIL バインディングはありますが、送信元 (email.from) がありません。${VOID_EMAIL_SETUP_STEPS}`,
        }
      : { ready: true, provider: 'cloudflare-email', from: undefined, summary: PROVIDER_SUMMARIES['cloudflare-email'] };
  }
  if (missing === 'INVALID_FROM') {
    // Only a dev server's inbox or a test harness takes mail without a sender. A built Worker sends for real.
    if (import.meta.env.PROD) {
      return {
        ready: false,
        provider: 'void-platform',
        reason: 'no_sender_configured',
        problem: `メールの送信手段はありますが、送信元アドレスが決まりません。${VOID_EMAIL_SETUP_STEPS}`,
      };
    }
    return {
      ready: true,
      provider: 'dev-inbox',
      from: LOCAL_SENDER,
      summary: `${PROVIDER_SUMMARIES['dev-inbox']} 送信元: ${LOCAL_SENDER}`,
    };
  }
  const provider = import.meta.env.DEV ? 'dev-inbox' : 'void-platform';
  return { ready: true, provider, from: undefined, summary: PROVIDER_SUMMARIES[provider] };
}

export async function readMailSettings(db: D1Database): Promise<OrgSettingsRow | null> {
  return (await orm(db).select().from(orgSettings).where(eq(orgSettings.id, 1)).get()) ?? null;
}

export interface MailInput {
  toEmail: string | null | undefined;
  subject: string;
  text: string;
}

type MailClaim = (provider: MailProvider, message: string) => Promise<false | { idempotencyKey?: string }>;

const sanitizeHeader = (value: string): string => value.replace(/[\r\n\0]+/g, ' ').trim();

/**
 * Sends one plain-text mail through the provider `resolveMailTransport` names. Every outgoing mail goes through here,
 * so the organization's allowed-recipient-domain list applies to all of them. Never throws: the result says what happened.
 */
export async function sendMail(
  env: MailEnv,
  db: D1Database,
  { toEmail, subject, text }: MailInput,
  preloadedOrg?: OrgSettingsRow | null,
  claim?: MailClaim
): Promise<EmailSendResult> {
  if (!toEmail) return { skipped: true, reason: 'missing_recipient', detail: '送信先のメールアドレスがありません。' };
  const safeSubject = sanitizeHeader(subject);

  const org = preloadedOrg === undefined ? await readMailSettings(db) : preloadedOrg;
  const allowedDomains: string[] = safeJsonParse(org?.email_allowed_domains_json, []);
  const domain = toEmail.split('@')[1]?.toLowerCase() || '';
  if (allowedDomains.length > 0 && !allowedDomains.some((d) => d.toLowerCase() === domain)) {
    return {
      skipped: true,
      reason: 'domain_blocked',
      detail: `宛先ドメイン ${domain || '(なし)'} は組織設定の「メールを送信してよい宛先ドメイン」にないため送信しませんでした。`,
    };
  }

  const transport = await resolveMailTransport(env, org);
  if (!transport.ready) return { skipped: true, reason: transport.reason, detail: transport.problem };
  const delivery = claim ? await claim(transport.provider, JSON.stringify([transport.from, toEmail, safeSubject, text])) : {};
  if (!delivery) return { skipped: true, reason: 'not_pending', detail: '送信対象の通知がありません。' };
  if (transport.provider === 'resend') {
    return sendViaResend(
      org?.resend_api_key || env.RESEND_API_KEY || '',
      transport.from!,
      { toEmail, subject: safeSubject, text },
      delivery.idempotencyKey
    );
  }

  const result = await sendEmail({ from: transport.from, to: toEmail, subject: safeSubject, text, ...delivery });
  if (result.ok) return { sent: true, provider: transport.provider };
  const failure = firstFailure(result);
  if (failure.code === 'BINDING_MISSING') {
    return { skipped: true, reason: 'no_provider_configured', detail: `メール送信が設定されていません。${VOID_EMAIL_SETUP_STEPS}` };
  }
  console.error(`sendEmail failed for ${toEmail}: ${failure.code} ${failure.message}`);
  return {
    sent: false,
    provider: transport.provider,
    rejected: failure.code === 'QUOTA_EXCEEDED',
    error: `${VOID_ERROR_HINTS[failure.code]} (${failure.code}: ${failure.message})`,
  };
}

function firstFailure(result: Exclude<SendEmailResult, { ok: true }>): SendEmailError {
  if ('error' in result) return result.error;
  for (const delivery of result.deliveries) if (!delivery.ok) return delivery.error;
  return { code: 'UPSTREAM_ERROR', message: 'email: the send failed without naming a recipient' };
}

const VOID_ERROR_HINTS: Record<SendEmailErrorCode, string> = {
  BINDING_MISSING: 'メール送信が設定されていません。',
  INVALID_FROM: '送信元アドレスがこのアカウントでは使えません。void.config.ts の email.from を確認してください。',
  INVALID_TO: '宛先のメールアドレスが正しくありません。',
  UNVERIFIED_DESTINATION:
    '宛先が認証済みの送信先ではありません。Cloudflare の Email Routing で宛先アドレスを認証するか、Workers Paid で Email Sending を有効にしてください。',
  MIME_ERROR: 'メールの内容を組み立てられませんでした。',
  QUOTA_EXCEEDED: 'メール送信の上限に達しました。',
  IDEMPOTENCY_CONFLICT: '同じ送信キーで別の内容が送信済みです。',
  OUTCOME_UNKNOWN: '送信できたか確認できませんでした。重複を避けるため、再送の前に送信ログを確認してください。',
  UPSTREAM_ERROR: 'メール送信サービスが送信を受け付けませんでした。',
};

async function sendViaResend(
  apiKey: string,
  from: string,
  { toEmail, subject, text }: MailInput & { toEmail: string },
  idempotencyKey?: string
): Promise<EmailSendResult> {
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify({ from, to: [toEmail], subject, text }),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return { sent: true, provider: 'resend' };
    const detail = await res.text().catch(() => '');
    return {
      sent: false,
      provider: 'resend',
      rejected: res.status === 429,
      error: `Resend が送信を受け付けませんでした (HTTP ${res.status}): ${detail.slice(0, 180)}`,
    };
  } catch (err) {
    return { sent: false, provider: 'resend', error: `Resend に接続できませんでした: ${(err as Error).message}` };
  }
}

/** One line for an API response or a toast: whether the mail went out, and if not, why. */
export function describeMailResult(result: EmailSendResult, toEmail: string): { sent: boolean; message: string } {
  if ('skipped' in result) return { sent: false, message: result.detail };
  if (!result.sent) return { sent: false, message: result.error || 'メールを送信できませんでした。' };
  return {
    sent: true,
    message:
      result.provider === 'dev-inbox'
        ? `${toEmail} 宛てのメールを開発サーバーのローカル受信箱に保存しました。`
        : `${toEmail} にメールを送信しました。`,
  };
}

type EmailContentSettings = Pick<OrgSettingsRow, 'email_restrict_content' | 'email_hide_issue_body' | 'email_hide_comment_body'>;

export interface MailChange {
  field?: string;
  label: string;
  old: unknown;
  new: unknown;
}

export interface NotificationEmailInput {
  toEmail: string | null | undefined;
  /** Origin of the request that triggered the mail, so links open the host the users work on. */
  origin: string;
  issueKey: string;
  summary?: string;
  description?: string;
  commentText?: string;
  changes?: MailChange[];
  actorName?: string;
  reason?: string;
}

const ACTION_LABELS: Record<string, string> = {
  mention: 'あなたにメンションしました',
  assign: 'あなたを担当者に設定しました',
  review: 'あなたを確認者に設定しました',
  ball: 'あなたにボールを渡しました',
  create: '課題を追加しました',
  comment: 'コメントを追加しました',
  test: 'テストメールを送信しました',
};

/** A name someone chose, for the body of a mail: one line, no link a mail client would make clickable, `max` characters at most. */
export function sanitizeDisplayName(value: string, max = 60): string {
  return (
    value
      .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
      .trim()
      .replace(/(?:https?:)?\/\/\S+|\bwww\.\S+/gi, '[url]')
      .slice(0, max)
      // The cut can fall inside an emoji, which leaves half of it.
      .replace(/[\uD800-\uDBFF]$/, '')
  );
}

/** Long text fields appear in the change list as changed, not with their old and new text. */
const TEXT_FIELDS = new Set(['summary', 'description']);

/** Markdown links to attachments are relative; a mail client needs the host in front. */
const absoluteLinks = (text: string, origin: string) => text.replace(/\]\(\/(?!\/)/g, `](${origin}/`);

/** The subject and body of an issue notification, with the organization's email security settings applied. */
export function buildNotificationEmail(
  settings: EmailContentSettings | null,
  {
    origin,
    issueKey,
    summary = '',
    description = '',
    commentText = '',
    changes = [],
    actorName = 'Tasklog',
    reason = 'update',
  }: Omit<NotificationEmailInput, 'toEmail'>
): { subject: string; text: string } {
  const restrict = settings ? !!settings.email_restrict_content : true;
  const hideIssue = restrict || (settings ? !!settings.email_hide_issue_body : true);
  const hideComment = restrict || (settings ? !!settings.email_hide_comment_body : true);
  const action = ACTION_LABELS[reason] ?? '課題を更新しました';

  const sections: string[] = [`${sanitizeDisplayName(actorName) || 'Tasklog'} さんが ${issueKey} で${action}。`];
  if (restrict) {
    sections.push('（メールセキュリティ設定により、課題の内容は記載していません）');
  } else {
    sections.push(hideIssue ? '（メールセキュリティ設定により、課題の件名と詳細は記載していません）' : `件名: ${summary}`);
    const changeLines = changes.map((c) =>
      c.field && (TEXT_FIELDS.has(c.field) || (hideIssue && c.field === 'custom_fields_json'))
        ? `${c.label}: 変更されました`
        : `${c.label}: ${asText(c.old)} → ${asText(c.new)}`
    );
    if (changeLines.length > 0) sections.push(`変更内容:\n${changeLines.join('\n')}`);
    if (description && !hideIssue) sections.push(`詳細:\n${absoluteLinks(description.slice(0, 2000), origin)}`);
    if (commentText) {
      sections.push(
        hideComment
          ? '（メールセキュリティ設定により、コメントは記載していません）'
          : `コメント:\n${absoluteLinks(commentText.slice(0, 2000), origin)}`
      );
    }
  }
  sections.push(`課題を開く: ${origin}/view/${issueKey}`);

  return { subject: `[Tasklog] ${issueKey} ${hideIssue ? action : sanitizeHeader(summary)}`, text: sections.join('\n\n') };
}

export async function sendNotificationEmail(
  env: MailEnv,
  db: D1Database,
  input: NotificationEmailInput,
  preloadedOrg?: OrgSettingsRow | null,
  claim?: MailClaim
): Promise<EmailSendResult> {
  if (!input.toEmail) return { skipped: true, reason: 'missing_recipient', detail: '送信先のメールアドレスがありません。' };
  const org = preloadedOrg === undefined ? await readMailSettings(db) : preloadedOrg;
  const { subject, text } = buildNotificationEmail(org, input);
  return sendMail(env, db, { toEmail: input.toEmail, subject, text }, org, claim);
}
