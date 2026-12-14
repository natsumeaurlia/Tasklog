import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { withRuntimeEnv } from 'void/_env';
import { createEmailTestHarness } from 'void/email/testing';
import type { EmailTestHarness } from 'void/email/testing';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as emailStatusRoute from '../../routes/api/org/email-status.ts';
import * as emailTestRoute from '../../routes/api/org/email-test.ts';
import * as orgRoute from '../../routes/api/org/index.ts';
import { sendNotificationEmail } from '../../server/email.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';
const NOTIFICATION = {
  toEmail: 'sato@tasklog.example',
  origin: ORIGIN,
  issueKey: 'TASK-1',
  summary: '決済APIの障害',
  commentText: '原因は証明書の期限切れでした',
  changes: [{ field: 'status_id', label: '状態', old: '処理中', new: '処理済み' }],
  actorName: '山田 太郎',
  reason: 'comment',
};

async function setup(extraEnv: Partial<Env> = {}) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const env = { DB, ...extraEnv } as unknown as Env;
  const app = createRouteApp(
    env,
    { '/api/org': orgRoute, '/api/org/email-test': emailTestRoute, '/api/org/email-status': emailStatusRoute },
    { origin: ORIGIN }
  );
  const asAdmin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const saveSettings = (body: Record<string, unknown>) => app.request('/api/org', { method: 'PATCH', headers: asAdmin, body });
  return { env, sqlite, app, asAdmin, saveSettings };
}

let inbox: EmailTestHarness | undefined;
afterEach(() => {
  inbox?.dispose();
  inbox = undefined;
});

describe('email content settings', () => {
  it('lists the changes and the comment but leaves the issue out when only the issue is hidden', async () => {
    inbox = createEmailTestHarness();
    const { env, saveSettings } = await setup();
    await saveSettings({ email_restrict_content: false, email_hide_issue_body: true, email_hide_comment_body: false });
    await sendNotificationEmail(env, env.DB, NOTIFICATION);
    assert.equal(inbox.messages[0].subject, '[Tasklog] TASK-1 コメントを追加しました');
    assert.equal(
      inbox.messages[0].text,
      [
        '山田 太郎 さんが TASK-1 でコメントを追加しました。',
        '（メールセキュリティ設定により、課題の件名と詳細は記載していません）',
        '変更内容:\n状態: 処理中 → 処理済み',
        'コメント:\n原因は証明書の期限切れでした',
        `課題を開く: ${ORIGIN}/view/TASK-1`,
      ].join('\n\n')
    );
  });

  it('keeps the issue but leaves the comment out when only comments are hidden', async () => {
    inbox = createEmailTestHarness();
    const { env, saveSettings } = await setup();
    await saveSettings({ email_restrict_content: false, email_hide_issue_body: false, email_hide_comment_body: true });
    await sendNotificationEmail(env, env.DB, NOTIFICATION);
    assert.equal(inbox.messages[0].subject, '[Tasklog] TASK-1 決済APIの障害');
    assert.equal(
      inbox.messages[0].text,
      [
        '山田 太郎 さんが TASK-1 でコメントを追加しました。',
        '件名: 決済APIの障害',
        '変更内容:\n状態: 処理中 → 処理済み',
        '（メールセキュリティ設定により、コメントは記載していません）',
        `課題を開く: ${ORIGIN}/view/TASK-1`,
      ].join('\n\n')
    );
  });

  it('sends only the key, the action and the link while content is restricted, whatever the other two say', async () => {
    inbox = createEmailTestHarness();
    const { env, saveSettings } = await setup();
    await saveSettings({ email_restrict_content: true, email_hide_issue_body: false, email_hide_comment_body: false });
    await sendNotificationEmail(env, env.DB, NOTIFICATION);
    assert.equal(inbox.messages[0].subject, '[Tasklog] TASK-1 コメントを追加しました');
    assert.equal(
      inbox.messages[0].text,
      [
        '山田 太郎 さんが TASK-1 でコメントを追加しました。',
        '（メールセキュリティ設定により、課題の内容は記載していません）',
        `課題を開く: ${ORIGIN}/view/TASK-1`,
      ].join('\n\n')
    );
  });

  it('previews the mail the saved settings produce, and no longer stores a switch for attachment names', async () => {
    inbox = createEmailTestHarness();
    const { app, asAdmin, saveSettings } = await setup();
    const saved = await saveSettings({ email_restrict_content: false, email_hide_issue_body: false, email_hide_comment_body: true });
    assert.equal('email_hide_attachments' in saved.data.org, false);
    const status = await app.request('/api/org/email-status', { headers: asAdmin });
    assert.deepEqual(status.data.preview, {
      subject: '[Tasklog] TASK-3 ガントチャートの実装',
      text: [
        '山田 太郎 さんが TASK-3 でコメントを追加しました。',
        '件名: ガントチャートの実装',
        '変更内容:\n状態: 未対応 → 処理中',
        '（メールセキュリティ設定により、コメントは記載していません）',
        `課題を開く: ${ORIGIN}/view/TASK-3`,
      ].join('\n\n'),
    });
  });
});

describe('email providers and sending status', () => {
  it('reports the same provider in the status as the test mail uses: the local inbox when nothing names a sender', async () => {
    inbox = createEmailTestHarness();
    const { app, asAdmin } = await setup();
    const status = await app.request('/api/org/email-status', { headers: asAdmin });
    assert.equal(status.data.transport.ready, true);
    assert.equal(status.data.transport.provider, 'dev-inbox');
    const sent = await app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: {} });
    assert.equal(sent.data.provider, 'dev-inbox');
    assert.equal(inbox.messages[0].from.email, 'noreply@tasklog.localhost');
    assert.equal(inbox.messages[0].to[0].email, 'admin@tasklog.example');
  });

  it('says how to set mail up, in the status and from the test mail, when no transport exists', async () => {
    const { app, asAdmin } = await setup();
    const status = await app.request('/api/org/email-status', { headers: asAdmin });
    assert.equal(status.data.transport.ready, false);
    assert.equal(status.data.transport.reason, 'no_provider_configured');
    const sent = await app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: {} });
    assert.equal(sent.status, 503);
    assert.equal(sent.data.error.code, 'EMAIL_NOT_CONFIGURED');
    assert.equal(sent.data.error.message, status.data.transport.problem);
    assert.ok(sent.data.error.message.includes('void.config.ts に email: { from: "Tasklog <noreply@mail.example.com>" }'));
    assert.ok(!sent.data.error.message.includes('wrangler.toml'));
  });

  it('sends from email.from through the SEND_EMAIL binding, and names the missing sender when the binding has none', async () => {
    inbox = createEmailTestHarness();
    const binding = { send: async () => ({ messageId: 'unused' }) } as unknown as SendEmail;
    const { app, asAdmin } = await setup({ SEND_EMAIL: binding });

    const withoutSender = await app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: {} });
    assert.equal(withoutSender.status, 503);
    assert.ok(withoutSender.data.error.message.startsWith('SEND_EMAIL バインディングはありますが、送信元 (email.from) がありません。'));
    assert.equal(inbox.messages.length, 0);

    // What `void deploy` gives a Worker once void.config.ts sets email.from: the sender in Void's own variable.
    const deployed = { SEND_EMAIL: binding, __VOID_EMAIL_FROM: 'Tasklog <noreply@mail.example.test>' };
    const sent = await withRuntimeEnv(deployed, () => app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: {} }));
    assert.equal(sent.status, 200);
    assert.equal(sent.data.provider, 'cloudflare-email');
    assert.deepEqual(inbox.messages[0].from, { email: 'noreply@mail.example.test', name: 'Tasklog' });
  });

  it('sends through the Resend API with the key and sender the organization saved, and says which one is missing', async () => {
    const { app, asAdmin, saveSettings } = await setup();
    await saveSettings({ email_provider: 'resend' });
    const noKey = await app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: { to: 'sato@tasklog.example' } });
    assert.equal(noKey.status, 503);
    assert.equal(
      noKey.data.error.message,
      'Resend APIキーが未設定です。この画面で入力するか、bunx void secret put RESEND_API_KEY で設定してください。'
    );

    await saveSettings({ resend_api_key: 're_test_key' });
    const noSender = await app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: { to: 'sato@tasklog.example' } });
    assert.equal(noSender.status, 503);
    assert.equal(
      noSender.data.error.message,
      'Resend の送信元アドレスが未設定です。Resend で認証済みのドメインのアドレスを入力してください。'
    );

    await saveSettings({ resend_from: 'Tasklog <noreply@mail.example.test>' });
    const requests: { url: string; init: RequestInit }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return url === 'https://api.resend.com/emails' && requests.length === 1
        ? Response.json({ id: 'resend-1' })
        : Response.json({ statusCode: 403, message: 'The mail.example.test domain is not verified.' }, { status: 403 });
    }) as typeof fetch;
    try {
      const sent = await app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: { to: 'sato@tasklog.example' } });
      assert.equal(sent.status, 200);
      assert.equal(sent.data.provider, 'resend');
      assert.equal(requests[0].url, 'https://api.resend.com/emails');
      assert.equal(new Headers(requests[0].init.headers).get('Authorization'), 'Bearer re_test_key');
      const bodyText = typeof requests[0].init.body === 'string' ? requests[0].init.body : '';
      const payload = JSON.parse(bodyText);
      assert.equal(payload.from, 'Tasklog <noreply@mail.example.test>');
      assert.deepEqual(payload.to, ['sato@tasklog.example']);
      assert.equal(payload.subject, '[Tasklog] テストメール');
      assert.ok(payload.text.includes('送信経路: Resend API で Tasklog <noreply@mail.example.test> から送信します。'));

      const refused = await app.request('/api/org/email-test', { method: 'POST', headers: asAdmin, body: { to: 'sato@tasklog.example' } });
      assert.equal(refused.status, 502);
      assert.equal(refused.data.error.code, 'EMAIL_SEND_FAILED');
      assert.ok(refused.data.error.message.startsWith('Resend が送信を受け付けませんでした (HTTP 403): '));
      assert.ok(refused.data.error.message.includes('domain is not verified'));
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
