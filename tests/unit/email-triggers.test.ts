import { afterEach, beforeEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createEmailTestHarness } from 'void/email/testing';
import type { CapturedMessage, EmailTestHarness } from 'void/email/testing';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as userRoute from '../../routes/api/org/users/[id].ts';
import * as inviteRoute from '../../routes/api/org/users/[id]/invite.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as usersRoute from '../../routes/api/users/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';

async function setup() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const env = { DB } as unknown as Env;
  const app = createRouteApp(
    env,
    {
      '/api/auth/register': registerRoute,
      '/api/users': usersRoute,
      '/api/org/users/:id': userRoute,
      '/api/org/users/:id/invite': inviteRoute,
      '/api/projects/:key/issues': projectIssuesRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/comments': commentsRoute,
    },
    { origin: ORIGIN }
  );
  const userId = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  return { env, sqlite, app, userId, asAdmin: { 'X-API-Key': seededApiKey(sqlite, 'admin') } };
}

function addUser(sqlite: DatabaseSync, handle: string, email: string, name: string, status: 'invited' | 'pending'): number {
  return Number(
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES (?, ?, ?, '', 'member', ?, '#3E63DD')"
      )
      .run(handle, email, name, status).lastInsertRowid
  );
}

const mailTo = (inbox: EmailTestHarness, email: string): CapturedMessage[] => inbox.messages.filter((m) => m.to[0].email === email);

describe('account emails', () => {
  let inbox: EmailTestHarness;
  beforeEach(() => {
    inbox = createEmailTestHarness();
  });
  afterEach(() => inbox.dispose());

  it('mails an invite link to the invitee and still returns the token for the copy-link button', async () => {
    const { sqlite, app, asAdmin } = await setup();
    const id = addUser(sqlite, 'yamamoto', 'yamamoto@partner.example', '山本 一郎', 'invited');

    const res = await app.request(`/api/org/users/${id}/invite`, { method: 'POST', headers: asAdmin });
    assert.equal(res.status, 200);
    assert.match(res.data.token, /^[0-9a-f]{64}$/);
    assert.deepEqual(res.data.mail, {
      sent: true,
      message: 'yamamoto@partner.example 宛てのメールを開発サーバーのローカル受信箱に保存しました。',
    });

    const [mail] = mailTo(inbox, 'yamamoto@partner.example');
    assert.equal(mail.subject, '[Tasklog] Tasklog Demo Space への招待');
    assert.equal(
      mail.text,
      [
        '山本 一郎 さん',
        '山田 太郎 さんが Tasklog「Tasklog Demo Space」にあなたを招待しました。',
        `次のリンクを開いてパスワードを決めると、yamamoto@partner.example でログインできるようになります。\n${ORIGIN}/invite?token=${res.data.token}`,
        'このリンクの有効期限は7日間です。リンクが再発行されると、このリンクは使えなくなります。',
      ].join('\n\n')
    );
  });

  it('issues the invite link without mail when the organization does not allow the invitee domain', async () => {
    const { sqlite, app, asAdmin } = await setup();
    const id = addUser(sqlite, 'yamamoto', 'yamamoto@partner.example', '山本 一郎', 'invited');
    sqlite.exec('UPDATE org_settings SET email_allowed_domains_json = \'["tasklog.example"]\' WHERE id = 1');

    const res = await app.request(`/api/org/users/${id}/invite`, { method: 'POST', headers: asAdmin });
    assert.equal(res.status, 200);
    assert.match(res.data.token, /^[0-9a-f]{64}$/);
    assert.deepEqual(res.data.mail, {
      sent: false,
      message: '宛先ドメイン partner.example は組織設定の「メールを送信してよい宛先ドメイン」にないため送信しませんでした。',
    });
    assert.equal(inbox.messages.length, 0);
  });

  it('tells a user an admin added where to sign in, without the password', async () => {
    const { app, asAdmin } = await setup();
    const res = await app.request('/api/users', {
      method: 'POST',
      headers: asAdmin,
      body: { email: 'kobayashi@tasklog.example', name: '小林 直樹', password: 'Initial-Pass-2026', role: 'member' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.mail.sent, true);

    const [mail] = mailTo(inbox, 'kobayashi@tasklog.example');
    assert.equal(mail.subject, '[Tasklog] Tasklog Demo Space のアカウントが作成されました');
    assert.equal(
      mail.text,
      [
        '小林 直樹 さん',
        '山田 太郎 さんが Tasklog「Tasklog Demo Space」にあなたのアカウントを作成しました。',
        `ログインページ: ${ORIGIN}/\nメールアドレス: kobayashi@tasklog.example`,
        '初期パスワードはこのメールには記載していません。アカウントを作成した管理者から受け取ってください。',
      ].join('\n\n')
    );
    assert.ok(!mail.text.includes('Initial-Pass-2026'));
  });

  it('mails a self-registered user once when an admin approves the signup, and not for a role change', async () => {
    const { sqlite, app, asAdmin } = await setup();
    const id = addUser(sqlite, 'ito', 'ito@tasklog.example', '伊藤 誠', 'pending');

    const approved = await app.request(`/api/org/users/${id}`, { method: 'PATCH', headers: asAdmin, body: { status: 'active' } });
    assert.equal(approved.status, 200);
    assert.equal(approved.data.mail.sent, true);
    const [mail] = mailTo(inbox, 'ito@tasklog.example');
    assert.equal(mail.subject, '[Tasklog] Tasklog Demo Space への登録が承認されました');
    assert.equal(
      mail.text,
      [
        '伊藤 誠 さん',
        'Tasklog「Tasklog Demo Space」への登録が承認されました。登録したメールアドレスとパスワードでログインできます。',
        `ログインページ: ${ORIGIN}/`,
      ].join('\n\n')
    );

    const again = await app.request(`/api/org/users/${id}`, { method: 'PATCH', headers: asAdmin, body: { status: 'active' } });
    assert.equal(again.data.mail, undefined);
    const roleChange = await app.request(`/api/org/users/${id}`, { method: 'PATCH', headers: asAdmin, body: { role: 'guest' } });
    assert.equal(roleChange.data.user.role, 'guest');
    assert.equal(mailTo(inbox, 'ito@tasklog.example').length, 1);
  });

  it('tells the admins who take email notifications that a signup waits for approval', async () => {
    const { app, sqlite } = await setup();
    sqlite.exec("UPDATE users SET role = 'admin' WHERE user_id IN ('sato', 'suzuki')");
    sqlite.exec("UPDATE users SET email_notifications = 0 WHERE user_id = 'suzuki'");

    const signup = await app.request('/api/auth/register', {
      method: 'POST',
      body: { name: '伊藤 誠', email: 'ito@tasklog.example', user_id: 'ito', password: 'signup-waits-1' },
    });
    assert.equal(signup.status, 202);
    assert.deepEqual(
      inbox.messages.map((m) => m.to[0].email),
      ['admin@tasklog.example', 'sato@tasklog.example']
    );
    assert.equal(inbox.messages[0].subject, '[Tasklog] Tasklog Demo Space への登録承認待ちがあります');
    assert.equal(
      inbox.messages[0].text,
      [
        '伊藤 誠 さん (@ito, ito@tasklog.example) が Tasklog「Tasklog Demo Space」に新規登録しました。',
        '承認するまで、このユーザーはログインできません。',
        `承認または拒否: ${ORIGIN}/org?section=users`,
      ].join('\n\n')
    );
  });
});

describe('issue notification recipients', () => {
  let inbox: EmailTestHarness;
  beforeEach(() => {
    inbox = createEmailTestHarness();
  });
  afterEach(() => inbox.dispose());

  it('tells the new assignee, a mentioned user and a watcher why each of them hears about an update', async () => {
    const { sqlite, app, asAdmin, userId } = await setup();
    sqlite.exec('UPDATE org_settings SET email_restrict_content = 0, email_hide_issue_body = 0, email_hide_comment_body = 0 WHERE id = 1');
    sqlite.exec(
      `INSERT INTO issue_watchers (issue_id, user_id) VALUES ((SELECT id FROM issues WHERE issue_key = 'TASK-1'), ${userId('tanaka')})`
    );
    const inProgress = sqlite
      .prepare("SELECT id FROM statuses WHERE name = '処理中' AND project_id = (SELECT id FROM projects WHERE project_key = 'TASK')")
      .get() as {
      id: number;
    };

    const res = await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: asAdmin,
      body: { content: '@suzuki 確認をお願いします', status_id: inProgress.id, assignee_id: userId('sato') },
    });
    assert.equal(res.status, 200);

    const body = (action: string) =>
      [
        `山田 太郎 さんが TASK-1 で${action}。`,
        '件名: Cloudflare D1スキーマ設計とマイグレーション整備',
        '変更内容:\n状態: 完了 → 処理中\n担当者: 山田 太郎 → 佐藤 美咲',
        'コメント:\n@suzuki 確認をお願いします',
        `課題を開く: ${ORIGIN}/view/TASK-1`,
      ].join('\n\n');
    assert.equal(mailTo(inbox, 'sato@tasklog.example')[0].text, body('あなたを担当者に設定しました'));
    assert.equal(mailTo(inbox, 'suzuki@tasklog.example')[0].text, body('あなたにメンションしました'));
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example')[0].text, body('コメントを追加しました'));
    assert.equal(mailTo(inbox, 'admin@tasklog.example').length, 0);

    const reasons = sqlite
      .prepare('SELECT u.user_id, n.reason FROM notifications n JOIN users u ON u.id = n.user_id ORDER BY u.user_id')
      .all();
    assert.deepEqual(
      reasons.map((r) => ({ ...r })),
      [
        { user_id: 'sato', reason: 'assign' },
        { user_id: 'suzuki', reason: 'mention' },
        { user_id: 'tanaka', reason: 'comment' },
      ]
    );

    inbox.clear();
    await app.request('/api/issues/TASK-1', { method: 'PATCH', headers: asAdmin, body: { priority_id: 4 } });
    const statusOnly = [
      '山田 太郎 さんが TASK-1 で課題を更新しました。',
      '件名: Cloudflare D1スキーマ設計とマイグレーション整備',
      '変更内容:\n優先度: 高 → 低',
      `課題を開く: ${ORIGIN}/view/TASK-1`,
    ].join('\n\n');
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example')[0].text, statusOnly);
    assert.equal(mailTo(inbox, 'sato@tasklog.example')[0].text, statusOnly);
    assert.equal(mailTo(inbox, 'suzuki@tasklog.example').length, 0);
  });

  it('mails the assignee, the users to notify and mentioned users when an issue is added, keeping a hidden description out', async () => {
    const { sqlite, app, asAdmin, userId } = await setup();
    sqlite.exec('UPDATE org_settings SET email_restrict_content = 0, email_hide_issue_body = 1, email_hide_comment_body = 0 WHERE id = 1');

    const res = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: asAdmin,
      body: {
        summary: '社外秘の障害報告',
        description: '顧客名を含む詳細 @suzuki',
        assignee_id: userId('sato'),
        notify_user_ids: [userId('tanaka')],
      },
    });
    assert.equal(res.status, 201);
    const key = res.data.issue.issue_key;

    const expected = (action: string) =>
      [
        `山田 太郎 さんが ${key} で${action}。`,
        '（メールセキュリティ設定により、課題の件名と詳細は記載していません）',
        `課題を開く: ${ORIGIN}/view/${key}`,
      ].join('\n\n');
    assert.equal(mailTo(inbox, 'sato@tasklog.example')[0].text, expected('あなたを担当者に設定しました'));
    assert.equal(mailTo(inbox, 'suzuki@tasklog.example')[0].text, expected('あなたにメンションしました'));
    const notified = mailTo(inbox, 'tanaka@tasklog.example')[0];
    assert.equal(notified.subject, `[Tasklog] ${key} 課題を追加しました`);
    assert.equal(notified.text, expected('課題を追加しました'));
    for (const mail of inbox.messages) assert.ok(!`${mail.subject}${mail.text}`.includes('顧客名') && !mail.subject.includes('社外秘'));

    inbox.clear();
    sqlite.exec('UPDATE org_settings SET email_hide_issue_body = 0 WHERE id = 1');
    await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: asAdmin,
      body: {
        summary: '画像つきの報告',
        description: '再現手順\n![screen.png](/api/attachments/7/download)',
        notify_user_ids: [userId('tanaka')],
      },
    });
    assert.ok(
      mailTo(inbox, 'tanaka@tasklog.example')[0].text!.includes(`詳細:\n再現手順\n![screen.png](${ORIGIN}/api/attachments/7/download)`)
    );
  });
});
