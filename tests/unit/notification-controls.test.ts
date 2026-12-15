import { afterEach, beforeEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createEmailTestHarness } from 'void/email/testing';
import type { CapturedMessage, EmailTestHarness } from 'void/email/testing';
import { EMOJI } from '../../spec/comment-reactions.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as reactionRoute from '../../routes/api/issues/[key]/comments/[id]/reaction.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as muteRoute from '../../routes/api/issues/[key]/mute.ts';
import * as watchRoute from '../../routes/api/issues/[key]/watch.ts';
import * as notifReadRoute from '../../routes/api/notifications/[id]/read.ts';
import * as notifSnoozeRoute from '../../routes/api/notifications/[id]/snooze.ts';
import * as notifUnreadRoute from '../../routes/api/notifications/[id]/unread.ts';
import * as notificationsRoute from '../../routes/api/notifications/index.ts';
import * as notifPrefsRoute from '../../routes/api/notifications/preferences.ts';
import * as readAllRoute from '../../routes/api/notifications/read-all.ts';
import * as commentNotificationsRoute from '../../routes/api/projects/[key]/comment-notifications.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import { resolveSnoozeTarget } from '../../server/notification-prefs.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';

async function setup() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  sqlite.exec('UPDATE org_settings SET email_restrict_content = 0, email_hide_issue_body = 0, email_hide_comment_body = 0 WHERE id = 1');

  const env = { DB } as unknown as Env;
  const app = createRouteApp(
    env,
    {
      '/api/bootstrap': bootstrapRoute,
      '/api/projects/:key/issues': projectIssuesRoute,
      '/api/projects/:key/comment-notifications': commentNotificationsRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/comments': commentsRoute,
      '/api/issues/:key/comments/:id/reaction': reactionRoute,
      '/api/issues/:key/watch': watchRoute,
      '/api/issues/:key/mute': muteRoute,
      '/api/notifications': notificationsRoute,
      '/api/notifications/read-all': readAllRoute,
      '/api/notifications/preferences': notifPrefsRoute,
      '/api/notifications/:id/read': notifReadRoute,
      '/api/notifications/:id/unread': notifUnreadRoute,
      '/api/notifications/:id/snooze': notifSnoozeRoute,
    },
    { origin: ORIGIN }
  );

  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  return { sqlite, app, as, idOf };
}

const mailTo = (inbox: EmailTestHarness, email: string): CapturedMessage[] => inbox.messages.filter((m) => m.to[0].email === email);

describe('smart notification controls', () => {
  let inbox: EmailTestHarness;
  beforeEach(() => {
    inbox = createEmailTestHarness();
  });
  afterEach(() => inbox.dispose());

  it('pages through personal comment notifications without skipping unread cards after a swipe', async () => {
    const { app, as, idOf } = await setup();
    const headers = as('admin');
    const inboxPath = '/api/projects/TASK/comment-notifications';
    const send = (key: string, content: string, fields: object = {}) =>
      app.request(`/api/issues/${key}/comments`, { method: 'POST', headers: as('sato'), body: { content, ...fields } });
    await send('TASK-1', '最初の報告');
    await send('TASK-2', '@admin 確認をお願いします');
    await send('TASK-3', 'どちらにしますか？', { ball_holder_id: idOf('admin') });
    await send('TASK-4', 'レビューをお願いします', { reviewer_ids: [idOf('admin')] });
    assert.equal((await send('TASK-4', '', { due_date: '2030-01-23' })).status, 200);
    await send('WEB-1', '別のプロジェクト');
    const counts = await app.request(`${inboxPath}?limit=0`, { headers });
    assert.deepEqual(counts.data, { unreadCount: 4, attentionCount: 3, unreadNotifications: 6 });
    const first = await app.request(`${inboxPath}?filter=attention&limit=2`, { headers });
    const [review, ball] = first.data.notifications;
    assert.equal(review.reason, 'review');
    assert.equal(ball.has_ball, 1);
    assert.equal(ball.content, 'どちらにしますか？');
    assert.equal(first.data.nextBefore, ball.id);
    assert.equal((await app.request(inboxPath, { headers: as('sato') })).data.unreadCount, 0);
    const post = (id: number, action: string, who = 'admin', body?: object) =>
      app.request(`/api/notifications/${id}/${action}`, { method: 'POST', headers: as(who), body });
    assert.equal((await post(review.id, 'read')).status, 200);
    await send('TASK-3', '新着');
    const next = await app.request(`${inboxPath}?before=${ball.id}`, { headers });
    assert.equal(next.data.unreadNotifications, (await app.request('/api/notifications', { headers })).data.unreadCount);
    assert.deepEqual(
      next.data.notifications.map((n: { content: string }) => n.content),
      ['@admin 確認をお願いします', '最初の報告']
    );
    assert.equal(next.data.nextBefore, null);
    assert.equal((await post(review.id, 'unread', 'sato')).status, 404);
    assert.equal((await post(999999, 'unread')).status, 404);
    const read = await app.request(`${inboxPath}?filter=read`, { headers });
    assert.deepEqual(
      read.data.notifications.map((n: { id: number }) => n.id),
      [review.id]
    );
    assert.equal((await post(review.id, 'unread')).status, 200);
    assert.equal((await post(review.id, 'unread')).status, 200);
    assert.equal((await post(ball.id, 'snooze', 'admin', { preset: '1h' })).status, 200);
    const active = await app.request(inboxPath, { headers });
    assert.equal(active.data.unreadCount, 4);
    assert.equal(
      active.data.notifications.some((n: { id: number }) => n.id === ball.id),
      false
    );
    assert.equal(active.data.notifications.find((n: { id: number }) => n.id === review.id).is_read, 0);
    assert.equal((await app.request(`/api/notifications/${review.id}/unread`, { method: 'POST' })).status, 401);
    for (const query of ['filter=any', 'before=0', 'before=1.5', 'limit=21', 'limit=-1']) {
      assert.equal((await app.request(`${inboxPath}?${query}`, { headers })).status, 400);
    }
  });

  it('reacts and reads together, keeps one author alert out of the swipe deck, and undoes both', async () => {
    const { app, as } = await setup();
    const headers = as('admin');
    const author = as('sato');
    const deck = '/api/projects/TASK/comment-notifications';
    const issue = '/api/issues/TASK-1';
    await app.request(issue + '/comments', { method: 'POST', headers: author, body: { content: '@admin 確認してください' } });
    inbox.clear();
    const [card] = (await app.request(deck, { headers })).data.notifications;
    const path = `${issue}/comments/${card.comment_id}/reaction`;
    const react = (body: object) => app.request(path, { method: 'POST', headers, body });
    const bell = async () => (await app.request('/api/notifications', { headers: author })).data.notifications;
    const swipe = { emoji: EMOJI.eyes, notification_id: card.id, is_read: true };
    const undo = { emoji: 'none', notification_id: card.id, is_read: false, if_emoji: EMOJI.eyes };
    assert.deepEqual((await react(swipe)).data, { ok: true, previous: null });
    assert.equal((await react(swipe)).status, 200);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 0);
    assert.equal((await app.request(deck + '?filter=read', { headers })).data.notifications[0].my_reaction, EMOJI.eyes);
    const alerts = await bell();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].reason, 'reaction');
    assert.equal(alerts[0].reaction, EMOJI.eyes);
    assert.equal(alerts[0].comment_id, card.comment_id);
    assert.deepEqual((await app.request(deck, { headers: author })).data.notifications, []);
    const comment = (await app.request(issue, { headers: author })).data.comments.at(-1);
    assert.equal(comment.id, card.comment_id);
    assert.deepEqual(comment.reactions, [{ emoji: EMOJI.eyes, user_name: alerts[0].sender_name, mine: 0 }]);
    assert.equal((await react({ emoji: EMOJI.thanks })).status, 200);
    assert.equal((await react(undo)).status, 409);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 0);
    assert.equal((await bell()).length, 1);
    assert.equal((await bell())[0].reaction, EMOJI.thanks);
    assert.equal((await react(swipe)).data.previous, EMOJI.thanks);
    assert.equal((await react(undo)).status, 200);
    assert.deepEqual(await bell(), []);
    assert.equal((await app.request(deck, { headers })).data.notifications[0].my_reaction, null);
    assert.equal(inbox.messages.length, 0);
  });

  it('rejects invalid or mismatched swipes without changing a notification or sending an emoji', async () => {
    const { app, as, sqlite, idOf } = await setup();
    const headers = as('sato');
    const deck = '/api/projects/TASK/comment-notifications';
    const send = (content: string) =>
      app.request('/api/issues/TASK-1/comments', {
        method: 'POST',
        headers: as('admin'),
        body: { content, is_internal: true },
      });
    await send('@sato 最初のメモ');
    await send('@sato 次のメモ');
    const [a, b] = (await app.request(deck, { headers })).data.notifications;
    const path = `/api/issues/TASK-1/comments/${a.comment_id}/reaction`;
    const body = { emoji: EMOJI.eyes, notification_id: a.id, is_read: true };
    const react = (changes = {}) => app.request(path, { method: 'POST', headers, body: { ...body, ...changes } });
    assert.equal((await react({ emoji: 'yes' })).status, 400);
    assert.equal((await react({ is_read: 'false' })).status, 400);
    assert.equal((await react({ notification_id: b.id })).status, 404);
    assert.equal((await app.request(path.replace('TASK-1', 'TASK-2'), { method: 'POST', headers, body })).status, 404);
    assert.equal((await app.request(path, { method: 'POST', headers: as('admin'), body })).status, 404);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 2);
    await app.request(`/api/notifications/${a.id}/snooze`, { method: 'POST', headers, body: { preset: '1h' } });
    assert.equal((await react()).status, 404);
    sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(idOf('sato'));
    assert.equal((await app.request(path, { method: 'POST', headers, body: { emoji: EMOJI.eyes } })).status, 404);
    assert.equal(sqlite.prepare('SELECT * FROM comment_reactions').get(), undefined);
    assert.equal(sqlite.prepare("SELECT * FROM notifications WHERE reason = 'reaction'").get(), undefined);
  });

  it('rolls back the read and author alert if the reaction cannot be stored', async () => {
    const { app, as, sqlite } = await setup();
    const headers = as('admin');
    const deck = '/api/projects/TASK/comment-notifications';
    await app.request('/api/issues/TASK-1/comments', { method: 'POST', headers: as('sato'), body: { content: '@admin 確認依頼' } });
    const [card] = (await app.request(deck, { headers })).data.notifications;
    sqlite.exec("CREATE TRIGGER fail_reaction BEFORE INSERT ON comment_reactions BEGIN SELECT RAISE(ABORT,'interrupted'); END;");
    const result = await app.request(`/api/issues/TASK-1/comments/${card.comment_id}/reaction`, {
      method: 'POST',
      headers,
      body: { notification_id: card.id, is_read: true, emoji: EMOJI.eyes },
    });
    assert.equal(result.status, 500);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 1);
    assert.equal((await app.request('/api/notifications', { headers: as('sato') })).data.unreadCount, 0);
    assert.equal(sqlite.prepare("SELECT * FROM notifications WHERE reason = 'reaction'").get(), undefined);
  });

  it('hides existing reaction alerts and counts after the author loses access to internal notes', async () => {
    const { app, as, sqlite, idOf } = await setup();
    const headers = as('sato');
    const { data } = await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers,
      body: { content: '社内メモ', is_internal: true },
    });
    const path = `/api/issues/TASK-1/comments/${data.commentId}/reaction`;
    assert.equal((await app.request(path, { method: 'POST', headers: as('admin'), body: { emoji: EMOJI.eyes } })).status, 200);
    assert.equal((await app.request('/api/notifications', { headers })).data.unreadCount, 1);
    sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(idOf('sato'));
    const list = await app.request('/api/notifications', { headers });
    assert.deepEqual(list.data.notifications, []);
    assert.equal(list.data.unreadCount, 0);
    assert.equal((await app.request('/api/bootstrap', { headers })).data.unreadNotifications, 0);
  });

  it('keeps reactions per person and respects mutes, mentions-only preferences and self notifications', async () => {
    const { app, as } = await setup();
    const headers = as('sato');
    const issue = '/api/issues/TASK-1';
    const { data } = await app.request(issue + '/comments', { method: 'POST', headers, body: { content: '確認をお願いします' } });
    const path = `${issue}/comments/${data.commentId}/reaction`;
    const react = (handle: string, emoji: string) => app.request(path, { method: 'POST', headers: as(handle), body: { emoji } });
    await react('sato', EMOJI.heart);
    await app.request(issue + '/mute', { method: 'POST', headers });
    await react('admin', EMOJI.celebration);
    await app.request(issue + '/mute', { method: 'DELETE', headers });
    await app.request('/api/notifications/preferences', { method: 'PATCH', headers, body: { mode: 'mentions_only' } });
    await react('suzuki', EMOJI.thumbsUp);
    assert.deepEqual((await app.request('/api/notifications', { headers })).data.notifications, []);
    await react('admin', 'none');
    const { reactions } = (await app.request(issue, { headers })).data.comments.at(-1);
    assert.equal(reactions.length, 2);
    assert.equal(reactions.find((r: { mine: number }) => r.mine).emoji, EMOJI.heart);
    assert.equal(reactions.find((r: { mine: number }) => !r.mine).emoji, EMOJI.thumbsUp);
  });

  it('rechecks project and internal note access when reading the inbox, including the counts', async () => {
    const { app, as, sqlite, idOf } = await setup();
    const path = '/api/projects/TASK/comment-notifications';
    const headers = as('sato');
    assert.equal((await app.request(path)).status, 401);
    assert.equal((await app.request('/api/projects/WEB/comment-notifications', { headers: as('suzuki') })).status, 404);
    for (const is_internal of [false, true]) {
      await app.request('/api/issues/TASK-1/comments', {
        method: 'POST',
        headers: as('admin'),
        body: { content: is_internal ? '@sato 社内メモ' : '@sato 公開コメント', is_internal },
      });
    }
    assert.equal((await app.request(path, { headers })).data.notifications[0].is_internal, 1);
    const member = idOf('sato');
    sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(member);
    const guest = await app.request(path, { headers });
    assert.equal(guest.data.unreadCount, 1);
    assert.equal(guest.data.attentionCount, 1);
    assert.deepEqual(
      guest.data.notifications.map((n: { content: string }) => n.content),
      ['@sato 公開コメント']
    );
    sqlite.prepare('DELETE FROM project_members WHERE user_id = ?').run(member);
    assert.equal((await app.request(path, { headers })).status, 404);
  });

  it('automatically notifies creator, assignee, watchers, and prior commenters without manual notify_user_ids', async () => {
    const { app, as, idOf } = await setup();

    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: as('sato'),
      body: { summary: '自動通知テスト課題', description: '初回作成', assignee_id: idOf('suzuki') },
    });
    assert.equal(created.status, 201);
    const key = created.data.issue.issue_key as string;

    assert.equal(mailTo(inbox, 'suzuki@tasklog.example').length, 1);
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 0);

    inbox.clear();
    const firstComment = await app.request(`/api/issues/${key}/comments`, {
      method: 'POST',
      headers: as('tanaka'),
      body: { content: 'ログを確認しました' },
    });
    assert.equal(firstComment.status, 200);

    // Creator (sato) and assignee (suzuki) are both notified; sender (tanaka) is excluded.
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
    assert.equal(mailTo(inbox, 'suzuki@tasklog.example').length, 1);
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 0);
    assert.equal(mailTo(inbox, 'admin@tasklog.example').length, 0);

    inbox.clear();
    const updateByAdmin = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: as('admin'),
      body: { priority_id: 2 },
    });
    assert.equal(updateByAdmin.status, 200);

    // Creator (sato), assignee (suzuki), and prior commenter (tanaka) all receive the update.
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
    assert.equal(mailTo(inbox, 'suzuki@tasklog.example').length, 1);
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 1);
    assert.equal(mailTo(inbox, 'admin@tasklog.example').length, 0);

    const tanakaNotifs = await app.request('/api/notifications', { headers: as('tanaka') });
    assert.equal(tanakaNotifs.status, 200);
    assert.equal(tanakaNotifs.data.notifications.filter((n: { issue_key: string }) => n.issue_key === key).length, 1);
    assert.equal(tanakaNotifs.data.notifications[0].reason, 'update');
  });

  it('suppresses normal updates and emails on a muted issue while allowing direct @mentions to break through', async () => {
    const { app, as, idOf } = await setup();

    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: as('admin'),
      body: { summary: 'ミュート検証課題', assignee_id: idOf('sato') },
    });
    assert.equal(created.status, 201);
    const key = created.data.issue.issue_key as string;
    await app.request(`/api/issues/${key}/watch`, { method: 'POST', headers: as('tanaka') });

    const beforeMute = await app.request(`/api/issues/${key}/mute`, { headers: as('sato') });
    assert.equal(beforeMute.status, 200);
    assert.equal(beforeMute.data.muted, false);
    const detailBefore = await app.request(`/api/issues/${key}`, { headers: as('sato') });
    assert.equal(detailBefore.data.issue.is_muted, false);

    // Outsider cannot mute an issue in a project they cannot access.
    const outsiderMute = await app.request('/api/issues/WEB-1/mute', { method: 'POST', headers: as('suzuki') });
    assert.equal(outsiderMute.status, 404);

    const muted = await app.request(`/api/issues/${key}/mute`, { method: 'POST', headers: as('sato') });
    assert.equal(muted.status, 200);
    assert.equal(muted.data.muted, true);
    const detailAfter = await app.request(`/api/issues/${key}`, { headers: as('sato') });
    assert.equal(detailAfter.data.issue.is_muted, true);

    await app.request('/api/notifications/read-all', { method: 'POST', headers: as('sato') });
    inbox.clear();

    // Normal comment suppresses notification + email for muted sato, while unmuted tanaka still receives it.
    await app.request(`/api/issues/${key}/comments`, {
      method: 'POST',
      headers: as('admin'),
      body: { content: '通常の進捗共有です' },
    });
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 0);
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 1);
    const satoAfterNormal = await app.request('/api/notifications', { headers: as('sato') });
    assert.equal(satoAfterNormal.data.unreadCount, 0);

    // Direct @mention breaks through the issue mute (both in-app and email).
    inbox.clear();
    await app.request(`/api/issues/${key}/comments`, {
      method: 'POST',
      headers: as('admin'),
      body: { content: '@sato 至急確認してください' },
    });
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
    const satoAfterMention = await app.request('/api/notifications', { headers: as('sato') });
    assert.equal(satoAfterMention.data.unreadCount, 1);
    assert.equal(satoAfterMention.data.notifications[0].reason, 'mention');
    assert.equal(satoAfterMention.data.notifications[0].is_issue_muted, true);

    // Unmuting restores normal updates.
    const unmuted = await app.request(`/api/issues/${key}/mute`, { method: 'DELETE', headers: as('sato') });
    assert.equal(unmuted.status, 200);
    assert.equal(unmuted.data.muted, false);
    inbox.clear();
    await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: as('admin'), body: { priority_id: 4 } });
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
  });

  it('filters notifications and emails by mentions_only mode while delivering direct mentions and assignments', async () => {
    const { app, as, idOf } = await setup();

    const defaultPref = await app.request('/api/notifications/preferences', { headers: as('tanaka') });
    assert.equal(defaultPref.status, 200);
    assert.equal(defaultPref.data.mode, 'all');

    const badPref = await app.request('/api/notifications/preferences', {
      method: 'PATCH',
      headers: as('tanaka'),
      body: { mode: 'invalid_mode' },
    });
    assert.equal(badPref.status, 400);

    const updatedPref = await app.request('/api/notifications/preferences', {
      method: 'PATCH',
      headers: as('tanaka'),
      body: { mode: 'mentions_only' },
    });
    assert.equal(updatedPref.status, 200);
    assert.equal(updatedPref.data.mode, 'mentions_only');

    const notifMeta = await app.request('/api/notifications', { headers: as('tanaka') });
    assert.equal(notifMeta.data.mode, 'mentions_only');

    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: as('admin'),
      body: { summary: 'メンションのみ検証', notify_user_ids: [idOf('tanaka')] },
    });
    const key = created.data.issue.issue_key as string;
    await app.request(`/api/issues/${key}/watch`, { method: 'POST', headers: as('tanaka') });

    // Create notification (reason='create') was filtered out for tanaka in mentions_only mode.
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 0);

    // Normal comment on watched issue is also filtered out.
    await app.request(`/api/issues/${key}/comments`, {
      method: 'POST',
      headers: as('admin'),
      body: { content: '雑談コメント' },
    });
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 0);
    const listStillEmpty = await app.request('/api/notifications', { headers: as('tanaka') });
    assert.equal(listStillEmpty.data.notifications.length, 0);

    // Direct assignment (reason='assign') gets through mentions_only.
    inbox.clear();
    await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: as('admin'),
      body: { assignee_id: idOf('tanaka') },
    });
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 1);

    // Direct @mention (reason='mention') gets through mentions_only.
    inbox.clear();
    await app.request(`/api/issues/${key}/comments`, {
      method: 'POST',
      headers: as('admin'),
      body: { content: '@tanaka レビューお願いします' },
    });
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 1);

    const listMentionsOnly = await app.request('/api/notifications', { headers: as('tanaka') });
    assert.deepEqual(listMentionsOnly.data.notifications.map((n: { reason: string }) => n.reason).sort(), ['assign', 'mention']);

    // Switching back to 'all' resumes normal comment notifications.
    await app.request('/api/notifications/preferences', {
      method: 'PATCH',
      headers: as('tanaka'),
      body: { mode: 'all' },
    });
    inbox.clear();
    await app.request(`/api/issues/${key}/comments`, {
      method: 'POST',
      headers: as('admin'),
      body: { content: '通常通知再開の確認' },
    });
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 1);
  });

  it('supports snooze hide/resurface, unsnooze, tab filtering, and read-all semantics', async () => {
    const { app, as } = await setup();

    // Generate two unread notifications for sato: one mention and one normal comment.
    await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: as('admin'),
      body: { content: '@sato メンション通知' },
    });
    await app.request('/api/issues/TASK-2/comments', {
      method: 'POST',
      headers: as('admin'),
      body: { content: '通常のコメント通知' },
    });

    const initial = await app.request('/api/notifications', { headers: as('sato') });
    assert.equal(initial.status, 200);
    assert.equal(initial.data.unreadCount, 2);
    assert.equal(initial.data.snoozedCount, 0);
    assert.equal(initial.data.notifications.length, 2);

    const mentionNotif = initial.data.notifications.find((n: { reason: string }) => n.reason === 'mention');
    const commentNotif = initial.data.notifications.find((n: { reason: string }) => n.reason === 'comment');
    assert.ok(mentionNotif);
    assert.ok(commentNotif);

    // Mentions tab returns only mentions.
    const mentionsTab = await app.request('/api/notifications?tab=mentions', { headers: as('sato') });
    assert.equal(mentionsTab.status, 200);
    assert.deepEqual(
      mentionsTab.data.notifications.map((n: { id: number }) => n.id),
      [mentionNotif.id]
    );

    // Invalid tab and invalid snooze payloads return 400; snoozing someone else's notification returns 404.
    assert.equal((await app.request('/api/notifications?tab=bogus', { headers: as('sato') })).status, 400);
    assert.equal(
      (await app.request(`/api/notifications/${mentionNotif.id}/snooze`, { method: 'POST', headers: as('sato'), body: {} })).status,
      400
    );
    assert.equal(
      (
        await app.request(`/api/notifications/${mentionNotif.id}/snooze`, {
          method: 'POST',
          headers: as('sato'),
          body: { snoozed_until: '2026-02-30 09:00:00' },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await app.request(`/api/notifications/${mentionNotif.id}/snooze`, {
          method: 'POST',
          headers: as('tanaka'),
          body: { preset: '1h' },
        })
      ).status,
      404
    );

    // Snooze mentionNotif for 1h: disappears from active/mentions and unreadCount, appears in snoozed tab.
    const snoozed = await app.request(`/api/notifications/${mentionNotif.id}/snooze`, {
      method: 'POST',
      headers: as('sato'),
      body: { preset: '1h' },
    });
    assert.equal(snoozed.status, 200);
    assert.equal(snoozed.data.is_snoozed, true);
    assert.match(snoozed.data.snoozed_until, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    const activeAfterSnooze = await app.request('/api/notifications?tab=active', { headers: as('sato') });
    assert.equal(activeAfterSnooze.data.unreadCount, 1);
    assert.equal(activeAfterSnooze.data.snoozedCount, 1);
    assert.deepEqual(
      activeAfterSnooze.data.notifications.map((n: { id: number }) => n.id),
      [commentNotif.id]
    );

    const bootstrapAfterSnooze = await app.request('/api/bootstrap', { headers: as('sato') });
    assert.equal(bootstrapAfterSnooze.data.unreadNotifications, 1);

    const snoozedTab = await app.request('/api/notifications?tab=snoozed', { headers: as('sato') });
    assert.equal(snoozedTab.data.notifications.length, 1);
    assert.equal(snoozedTab.data.notifications[0].id, mentionNotif.id);
    assert.equal(snoozedTab.data.notifications[0].is_snoozed, true);

    // read-all marks active notifications read while keeping the actively snoozed one unread for when it wakes up.
    const readAll = await app.request('/api/notifications/read-all', { method: 'POST', headers: as('sato') });
    assert.equal(readAll.status, 200);
    const activeAfterReadAll = await app.request('/api/notifications', { headers: as('sato') });
    assert.equal(activeAfterReadAll.data.unreadCount, 0);
    assert.equal(activeAfterReadAll.data.notifications[0].is_read, 1);

    // Once snoozed_until <= datetime('now'), the snoozed notification automatically resurfaces in active and unreadCount.
    const expired = await app.request(`/api/notifications/${mentionNotif.id}/snooze`, {
      method: 'POST',
      headers: as('sato'),
      body: { snoozed_until: '2020-01-01T00:00:00Z' },
    });
    assert.equal(expired.status, 200);
    assert.equal(expired.data.is_snoozed, false);

    const resurfaced = await app.request('/api/notifications?tab=active', { headers: as('sato') });
    assert.equal(resurfaced.data.snoozedCount, 0);
    assert.equal(resurfaced.data.unreadCount, 1);
    const woke = resurfaced.data.notifications.find((n: { id: number }) => n.id === mentionNotif.id);
    assert.ok(woke);
    assert.equal(woke.is_snoozed, false);
    assert.equal(woke.is_read, 0);

    // Snooze again with tomorrow preset, then clear explicitly.
    const tomorrowSnooze = await app.request(`/api/notifications/${mentionNotif.id}/snooze`, {
      method: 'POST',
      headers: as('sato'),
      body: { preset: 'tomorrow', tz: -540 },
    });
    assert.equal(tomorrowSnooze.status, 200);
    assert.equal(tomorrowSnooze.data.is_snoozed, true);

    const cleared = await app.request(`/api/notifications/${mentionNotif.id}/snooze`, {
      method: 'POST',
      headers: as('sato'),
      body: { preset: 'clear' },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.is_snoozed, false);
    assert.equal(cleared.data.snoozed_until, null);

    const afterClear = await app.request('/api/notifications', { headers: as('sato') });
    assert.equal(afterClear.data.snoozedCount, 0);
    assert.equal(afterClear.data.unreadCount, 1);
    assert.equal(afterClear.data.notifications.find((n: { id: number }) => n.id === mentionNotif.id).snoozed_until, null);
  });

  it('computes deterministic snooze preset timestamps for 1h, 3h, and tomorrow 09:00 local time', () => {
    const fixed = new Date('2026-12-08T05:30:00Z'); // 2026-12-08 14:30 JST
    assert.deepEqual(resolveSnoozeTarget({ preset: '1h' }, fixed), { ok: true, snoozedUntil: '2026-12-08 06:30:00' });
    assert.deepEqual(resolveSnoozeTarget({ preset: '3h' }, fixed), { ok: true, snoozedUntil: '2026-12-08 08:30:00' });
    // Tomorrow 09:00 JST (UTC+9, tz=-540) is 2026-12-09 00:00:00 UTC.
    assert.deepEqual(resolveSnoozeTarget({ preset: 'tomorrow', tz: -540 }, fixed), { ok: true, snoozedUntil: '2026-12-09 00:00:00' });
    assert.deepEqual(resolveSnoozeTarget({ preset: 'clear' }, fixed), { ok: true, snoozedUntil: null });
    assert.deepEqual(resolveSnoozeTarget({ snoozed_until: null }, fixed), { ok: true, snoozedUntil: null });
  });
});
