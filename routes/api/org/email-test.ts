import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { describeMailResult, readMailSettings, resolveMailTransport, sendMail } from '#server/email.ts';
import type { MailSkipReason } from '#server/email.ts';
import { json, error, parseBody } from '#server/http.ts';

const SKIPPED: Record<MailSkipReason, [status: number, code: string]> = {
  not_pending: [409, 'EMAIL_NOT_PENDING'],
  missing_recipient: [400, 'EMAIL_NO_RECIPIENT'],
  domain_blocked: [422, 'EMAIL_DOMAIN_BLOCKED'],
  no_provider_configured: [503, 'EMAIL_NOT_CONFIGURED'],
  no_sender_configured: [503, 'EMAIL_NOT_CONFIGURED'],
};

/** Sends a test mail through the provider the email settings name, to the address given or to the admin. */
export const POST = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const toEmail = String(body.to || user.email || '').trim();
  const transport = await resolveMailTransport(env, await readMailSettings(env.DB));
  const result = await sendMail(env, env.DB, {
    toEmail,
    subject: '[Tasklog] テストメール',
    text: [
      `${user.name} さんが Tasklog の組織設定からテストメールを送信しました。`,
      `送信経路: ${transport.ready ? transport.summary : transport.problem}`,
      `Tasklog を開く: ${url.origin}/`,
    ].join('\n\n'),
  });
  const { message } = describeMailResult(result, toEmail);
  if ('skipped' in result) return error(message, ...SKIPPED[result.reason]);
  if (!result.sent) return error(message, 502, 'EMAIL_SEND_FAILED');
  return json({ ok: true, provider: result.provider, to: toEmail, message });
});
