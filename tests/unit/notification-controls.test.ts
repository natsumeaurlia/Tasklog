import { afterEach, beforeEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createEmailTestHarness } from 'void/email/testing';
import type { CapturedMessage, EmailTestHarness } from 'void/email/testing';
import scheduledDeliveries, { cron } from '../../crons/mcp-events.ts';
import { EMOJI } from '../../spec/comment-reactions.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as workRoute from '../../routes/api/dashboard/work.ts';
import * as inboxRoute from '../../routes/api/notifications/inbox.ts';
import * as stateRoute from '../../routes/api/notifications/[id]/state.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as reactionRoute from '../../routes/api/issues/[key]/comments/[id]/reaction.ts';
import * as replyRoute from '../../routes/api/issues/[key]/comments/[id]/reply.ts';
import * as responsesRoute from '../../routes/api/projects/[key]/comment-reactions.ts';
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
import * as readFilteredRoute from '../../routes/api/notifications/read-filtered.ts';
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
      '/api/dashboard/work': workRoute,
      '/api/notifications/inbox': inboxRoute,
      '/api/notifications/:id/state': stateRoute,
      '/api/bootstrap': bootstrapRoute,
      '/api/projects/:key/issues': projectIssuesRoute,
      '/api/projects/:key/comment-notifications': commentNotificationsRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/comments': commentsRoute,
      '/api/issues/:key/comments/:id/reaction': reactionRoute,
      '/api/issues/:key/comments/:id/reply': replyRoute,
      '/api/projects/:key/comment-reactions': responsesRoute,
      '/api/issues/:key/watch': watchRoute,
      '/api/issues/:key/mute': muteRoute,
      '/api/notifications': notificationsRoute,
      '/api/notifications/read-all': readAllRoute,
      '/api/notifications/read-filtered': readFilteredRoute,
      '/api/notifications/preferences': notifPrefsRoute,
      '/api/notifications/:id/read': notifReadRoute,
      '/api/notifications/:id/unread': notifUnreadRoute,
      '/api/notifications/:id/snooze': notifSnoozeRoute,
    },
    { origin: ORIGIN }
  );

  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  return { DB, sqlite, app, as, idOf };
}

const mailTo = (inbox: EmailTestHarness, email: string): CapturedMessage[] => inbox.messages.filter((m) => m.to[0].email === email);

describe('smart notification controls', () => {
  let inbox: EmailTestHarness;
  beforeEach(() => {
    inbox = createEmailTestHarness();
  });
  afterEach(() => inbox.dispose());

  it('shares a filtered queue with the bell, including field changes but excluding hidden notes, snoozes and lost projects', async () => {
    const { app, sqlite, as, idOf } = await setup();
    const headers = as('sato');
    const get = (path: string) => app.request('/api/notifications' + path, { headers });
    for (const [key, body] of [
      ['TASK-1', { content: '@sato お願いします' }],
      ['WEB-1', { content: '@sato 別件' }],
      ['TASK-2', { content: '@sato 非公開', is_internal: true }],
      ['TASK-3', { content: '', due_date: '2031-03-15', notify_user_ids: [idOf('sato')] }],
    ] as const) {
      const saved = await app.request('/api/issues/' + key + '/comments', { method: 'POST', headers: as('admin'), body });
      assert.equal(saved.status, 200);
    }
    const inbox = await get('/inbox');
    assert.equal(inbox.data.unreadCount, 4);
    assert.equal(inbox.data.unreadCount, (await get('')).data.unreadCount);
    const first = await get('/inbox?limit=1');
    const card = first.data.notifications[0];
    assert.equal(card.issue_key, 'TASK-3');
    assert.equal(card.comment_id, null);
    const rest = await get('/inbox?before=' + first.data.nextBefore);
    assert.equal(rest.data.notifications.length, 3);
    assert.equal((await get('/inbox?project=WEB')).data.unreadCount, 1);
    assert.equal((await get('/inbox?project=WEB')).data.unreadNotifications, 4);
    const mark = await app.request('/api/notifications/' + card.id + '/state', {
      method: 'POST',
      headers,
      body: { is_read: true, if_read_version: 0 },
    });
    assert.equal(mark.data.read_version, 1);
    assert.equal((await get('/inbox?filter=read')).data.notifications[0].id, card.id);
    sqlite
      .prepare("UPDATE project_members SET role='guest' WHERE project_id=(SELECT id FROM projects WHERE project_key='TASK') AND user_id=?")
      .run(idOf('sato'));
    const reduced = await get('/inbox');
    assert.equal(reduced.data.unreadCount, 2);
    assert.equal((await get('')).data.unreadCount, 2);
    assert.ok(!JSON.stringify(reduced.data).includes('非公開'));
    sqlite
      .prepare("DELETE FROM project_members WHERE project_id=(SELECT id FROM projects WHERE project_key='WEB') AND user_id=?")
      .run(idOf('sato'));
    assert.equal((await get('/inbox?project=WEB')).data.notifications.length, 0);
    const task = (await get('/inbox')).data.notifications[0];
    await app.request('/api/notifications/' + task.id + '/snooze', { method: 'POST', headers, body: { preset: '1h' } });
    assert.equal((await get('/inbox')).data.unreadCount, 0);
    assert.equal((await get('/inbox?before=abc')).status, 400);
  });

  it('marks only the selected project and attention queue read', async () => {
    const { app, as } = await setup();
    const headers = as('admin');
    const get = async () => (await app.request('/api/notifications/inbox', { headers })).data;
    for (const [key, content] of [
      ['TASK-2', '@admin 確認をお願いします'],
      ['TASK-3', '報告します'],
      ['WEB-1', '@admin 別件です'],
    ]) {
      await app.request('/api/issues/' + key + '/comments', { method: 'POST', headers: as('sato'), body: { content } });
    }
    const mark = (query: string) => app.request('/api/notifications/read-filtered?' + query, { method: 'POST', headers });
    assert.equal((await app.request('/api/notifications/read-all?project=TASK', { method: 'POST', headers })).status, 400);
    for (const query of ['', 'project=', 'filter=unread', 'filter=bogus', 'project=&filter=attention']) {
      assert.equal((await mark(query)).status, 400);
    }
    assert.equal((await get()).unreadCount, 3);
    assert.equal((await mark('project=TASK&filter=attention')).status, 200);
    const current = await get();
    assert.deepEqual(
      current.notifications.map((n: { issue_key: string }) => n.issue_key),
      ['WEB-1', 'TASK-3']
    );
    assert.equal(current.unreadNotifications, 2);
    assert.equal((await mark('project=TASK')).status, 200);
    assert.equal((await get()).unreadNotifications, 1);
    assert.equal((await mark('filter=attention')).status, 200);
    assert.equal((await get()).unreadNotifications, 0);
  });

  it('shows a reviewer only their active handoffs and visible pins, once per issue', async () => {
    const { app, sqlite, as, idOf } = await setup();
    const headers = as('sato');
    const user = idOf('sato');
    const other = idOf('admin');
    const issue = Number(sqlite.prepare("SELECT id FROM issues WHERE issue_key='TASK-3'").get()?.id);
    const work = async () =>
      (await app.request('/api/dashboard/work?project=TASK', { headers })).data.issues.filter((row: { id: number }) => row.id === issue);
    const close = sqlite.prepare(
      'UPDATE issues SET status_id=(SELECT id FROM statuses WHERE project_id=issues.project_id AND is_closed=? LIMIT 1) WHERE id=?'
    );
    sqlite.prepare('UPDATE issues SET created_by=?,assignee_id=NULL WHERE id=?').run(other, issue);
    sqlite.prepare('DELETE FROM issue_assignees WHERE issue_id=?').run(issue);
    sqlite.prepare('INSERT OR REPLACE INTO issue_ball_holders(issue_id,user_id) VALUES(?,?)').run(issue, other);
    close.run(0, issue);
    assert.deepEqual(await work(), []);
    sqlite.prepare("INSERT INTO issue_assignees(issue_id,user_id,role) VALUES(?,?,'reviewer')").run(issue, user);
    assert.equal((await work())[0].has_ball, 0);
    sqlite.prepare('UPDATE issue_ball_holders SET user_id=? WHERE issue_id=?').run(user, issue);
    const mine = await work();
    assert.equal(mine.length, 1);
    assert.equal(mine[0].has_ball, 1);
    close.run(1, issue);
    assert.deepEqual(await work(), []);
    const pin = await app.request('/api/dashboard/work', {
      method: 'PATCH',
      headers,
      body: { issue_id: issue, if_work_version: mine[0].work_version, pinned: true, completed: false },
    });
    assert.equal(pin.status, 200);
    assert.equal((await work())[0].pinned, 1);
    sqlite
      .prepare('DELETE FROM project_members WHERE user_id=? AND project_id=(SELECT project_id FROM issues WHERE id=?)')
      .run(user, issue);
    assert.deepEqual(await work(), []);
  });

  it('pins and undoes atomically, keeps personal completion private and reopens a fresh turn', async () => {
    const { app, sqlite, as, idOf } = await setup();
    const headers = as('admin');
    const send = await app.request('/api/issues/TASK-3/comments', {
      method: 'POST',
      headers: as('sato'),
      body: { content: '@admin ご確認ください', ball_holder_id: idOf('admin') },
    });
    assert.equal(send.status, 200);
    const get = () => app.request('/api/notifications/inbox', { headers });
    const card = (await get()).data.notifications[0];
    const work = async (user = 'admin') =>
      (await app.request('/api/dashboard/work', { headers: as(user) })).data.issues.filter((i: { id: number }) => i.id === card.issue_id);
    const update = (body: object, user = 'admin') =>
      app.request('/api/notifications/' + card.id + '/state', { method: 'POST', headers: as(user), body });
    const pin = { if_read_version: 0, is_read: true, if_work_version: card.work_version, pinned: true, completed: false };
    const snapshot = () =>
      sqlite
        .prepare(
          'SELECT i.status_id,b.user_id,(SELECT COUNT(*) FROM notifications) AS notifications FROM issues i JOIN issue_ball_holders b ON b.issue_id=i.id WHERE i.id=?'
        )
        .get(card.issue_id);
    const shared = snapshot();
    assert.equal((await update(pin, 'sato')).status, 409);
    assert.equal((await update({ ...pin, if_read_version: 4 })).status, 409);
    assert.equal((await update({ ...pin, if_work_version: card.work_version + 1 })).status, 409);
    assert.equal((await get()).data.notifications[0].is_read, 0);
    assert.equal((await work())[0].pinned, 0);
    const saved = await update(pin);
    assert.equal(saved.status, 200);
    assert.equal(saved.data.read_version, 1);
    assert.equal((await get()).data.unreadCount, 0);
    const mine = await work();
    assert.equal(mine.length, 1);
    assert.equal(mine[0].pinned, 1);
    assert.equal(mine[0].has_ball, 1);
    assert.equal((await work('sato'))[0]?.pinned ?? 0, 0);
    const undo = { ...pin, is_read: false, pinned: false, if_read_version: 1, if_work_version: saved.data.work_version };
    const undone = await update(undo);
    assert.equal(undone.status, 200);
    assert.equal(undone.data.work_version, card.work_version + 2);
    assert.equal((await get()).data.notifications[0].work_version, undone.data.work_version);
    assert.equal((await work())[0].pinned, 0);
    const complete = await app.request('/api/dashboard/work', {
      method: 'PATCH',
      headers,
      body: { issue_id: card.issue_id, if_work_version: undone.data.work_version, pinned: false, completed: true },
    });
    assert.equal(complete.status, 200);
    assert.equal((await work())[0].completed, 1);
    assert.equal((await update({ ...pin, if_read_version: 2, if_work_version: undone.data.work_version })).status, 409);
    assert.equal((await get()).data.unreadCount, 1);
    assert.deepEqual(snapshot(), shared);
    const handoff = sqlite.prepare('UPDATE issue_ball_holders SET user_id=? WHERE issue_id=?');
    handoff.run(idOf('sato'), card.issue_id);
    handoff.run(idOf('admin'), card.issue_id);
    assert.equal((await work())[0].completed, 0);
  });

  it('invalidates stale completion and pin undo on a new turn, even with no previous work row', async () => {
    const { app, sqlite, as, idOf } = await setup();
    const headers = as('admin');
    const owner = idOf('admin');
    const sent = await app.request('/api/issues/TASK-3/comments', {
      method: 'POST',
      headers: as('sato'),
      body: { content: '@admin 確認をお願いします' },
    });
    assert.equal(sent.status, 200);
    const inbox = async (filter: string) => (await app.request('/api/notifications/inbox?filter=' + filter, { headers })).data;
    const card = (await inbox('unread')).notifications[0];
    const issue = card.issue_id;
    sqlite.prepare('DELETE FROM issue_ball_holders WHERE issue_id=?').run(issue);
    sqlite.prepare('DELETE FROM personal_work WHERE user_id=? AND issue_id=?').run(owner, issue);
    const complete = (version: number) =>
      app.request('/api/dashboard/work', {
        method: 'PATCH',
        headers,
        body: { issue_id: issue, if_work_version: version, pinned: false, completed: true },
      });
    const save = (body: object) => app.request('/api/notifications/' + card.id + '/state', { method: 'POST', headers, body });
    const handoff = sqlite.prepare('UPDATE issue_ball_holders SET user_id=? WHERE issue_id=?');
    sqlite.prepare('INSERT INTO issue_ball_holders(issue_id,user_id) VALUES(?,?)').run(issue, owner);
    assert.equal((await complete(0)).status, 409);
    const initial = (await inbox('unread')).notifications[0];
    assert.equal(initial.work_version, 1);
    handoff.run(owner, issue);
    const done = await complete(initial.work_version);
    assert.equal(done.status, 200);
    const pin = await save({
      is_read: true,
      if_read_version: card.read_version,
      pinned: true,
      completed: false,
      if_work_version: done.data.work_version,
    });
    assert.equal(pin.status, 200);
    handoff.run(null, issue);
    handoff.run(owner, issue);
    assert.equal((await complete(pin.data.work_version)).status, 409);
    const undo = await save({
      is_read: false,
      if_read_version: pin.data.read_version,
      pinned: false,
      completed: true,
      if_work_version: pin.data.work_version,
    });
    assert.equal(undo.status, 409);
    const latest = (await inbox('read')).notifications[0];
    assert.equal(latest.id, card.id);
    assert.equal(latest.pinned, 1);
    assert.equal(latest.completed, 0);
    assert.equal(latest.work_version, pin.data.work_version + 1);
  });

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

  it('keeps a review request on the assigning comment without flagging later comments', async () => {
    const { app, as, idOf } = await setup();
    const send = (body: object) => app.request('/api/issues/TASK-2/comments', { method: 'POST', headers: as('sato'), body });
    const recipient = [idOf('admin')];
    assert.equal((await send({ content: '担当と確認をお願いします', assignee_ids: recipient, reviewer_ids: recipient })).status, 200);
    assert.equal((await send({ content: '補足です' })).status, 200);
    const { data } = await app.request('/api/projects/TASK/comment-notifications?filter=attention', { headers: as('admin') });
    assert.equal(data.unreadCount, 2);
    assert.equal(data.attentionCount, 1);
    assert.equal(data.notifications.length, 1);
    assert.equal(data.notifications[0].content, '担当と確認をお願いします');
    assert.equal(data.notifications[0].reason, 'assign');
    assert.equal(data.notifications[0].review_requested, 1);
    const inbox = '/api/notifications/inbox';
    const headers = as('admin');
    const global = await app.request(inbox + '?filter=attention', { headers });
    assert.equal(global.data.attentionCount, 1);
    assert.equal(global.data.notifications[0].id, data.notifications[0].id);
    const id = data.notifications[0].id;
    const single = await app.request(`${inbox}?notification_id=${id}&filter=responses&before=0`, { headers });
    assert.equal(single.data.notifications[0].id, id);
  });

  it('reads a comment and shows the response only on the comment and in the author’s responses', async () => {
    const { app, as, sqlite } = await setup();
    const headers = as('admin');
    const author = as('sato');
    const deck = '/api/projects/TASK/comment-notifications';
    const issue = '/api/issues/TASK-1';
    await app.request(issue + '/comments', { method: 'POST', headers: author, body: { content: '@admin 確認してください' } });
    inbox.clear();
    const [card] = (await app.request(deck, { headers })).data.notifications;
    const path = `${issue}/comments/${card.comment_id}/reaction`;
    const react = (body: object) => app.request(path, { method: 'POST', headers, body });
    const responses = async () => (await app.request('/api/projects/TASK/comment-reactions', { headers: author })).data.reactions;
    const swipe = { emoji: EMOJI.checking, notification_id: card.id, is_read: true, if_emoji: 'none' };
    const undo = { emoji: 'none', notification_id: card.id, is_read: false, if_emoji: EMOJI.checking };
    const saved = await react(swipe);
    assert.equal(saved.status, 200);
    assert.equal((await react(swipe)).data.read_version, saved.data.read_version);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 0);
    assert.equal((await app.request(deck + '?filter=read', { headers })).data.notifications[0].my_reaction, EMOJI.checking);
    const received = await responses();
    assert.equal(received.length, 1);
    assert.equal(received[0].label, '確認中');
    assert.equal(received[0].comment_id, card.comment_id);
    assert.deepEqual((await app.request(deck, { headers: author })).data.notifications, []);
    const comment = (await app.request(issue, { headers: author })).data.comments.at(-1);
    assert.equal(comment.id, card.comment_id);
    assert.deepEqual(comment.reactions, [{ emoji: EMOJI.checking, label: '確認中', user_name: received[0].sender_name, mine: 0 }]);
    assert.equal((await app.request('/api/notifications', { headers: author })).data.unreadCount, 0);
    assert.equal((await app.request('/api/bootstrap', { headers: author })).data.unreadNotifications, 0);
    assert.equal(sqlite.prepare("SELECT * FROM notifications WHERE reason = 'reaction'").get(), undefined);
    assert.equal((await react({ ...undo, if_read_version: saved.data.read_version })).status, 200);
    assert.deepEqual(await responses(), []);
    await react(swipe);
    assert.equal((await react({ emoji: EMOJI.thanks })).status, 200);
    assert.equal((await react(undo)).status, 409);
    assert.equal((await react(swipe)).status, 409);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 0);
    assert.deepEqual(
      (await responses()).map((r: { label: string }) => r.label),
      ['ありがとう']
    );
    assert.equal(inbox.messages.length, 0);
  });

  async function commentCard() {
    const fixture = await setup();
    const { app, as } = fixture;
    const headers = as('admin');
    const deck = '/api/projects/TASK/comment-notifications';
    await app.request('/api/issues/TASK-1/comments', { method: 'POST', headers: as('sato'), body: { content: '@admin 確認してください' } });
    const [card] = (await app.request(deck, { headers })).data.notifications;
    const path = `/api/issues/TASK-1/comments/${card.comment_id}/reaction`;
    const post = (url: string, body = {}) => app.request(url, { method: 'POST', headers, body });
    const react = (body: object) => post(path, body);
    return { ...fixture, headers, deck, card, post, react };
  }

  it('reloads exactly one visible card after another device changed its read state', async () => {
    const { card, deck, post, app, as, headers } = await commentCard();
    await post(`/api/notifications/${card.id}/read`);
    const path = `${deck}?notification_id=${card.id}`;
    const latest = (await app.request(path, { headers })).data.notifications;
    assert.equal(latest.length, 1);
    assert.equal(latest[0].id, card.id);
    assert.equal(latest[0].is_read, 1);
    assert.ok(latest[0].read_version > card.read_version);
    assert.deepEqual((await app.request(path + '&before=0&filter=unknown', { headers })).data.notifications, latest);
    assert.deepEqual((await app.request(path, { headers: as('sato') })).data.notifications, []);
    assert.equal((await app.request(deck + '?notification_id=0', { headers })).status, 400);
  });

  it('only audits a reaction that actually changed and a reply that was newly committed', async () => {
    const { card, react, post, sqlite } = await commentCard();
    const count = (action: string) => sqlite.prepare('SELECT id FROM audit_logs WHERE action = ?').all(action).length;
    const change = 'コメントのリアクションを変更';
    const read = { notification_id: card.id, is_read: true };
    assert.equal((await react({ ...read, emoji: 'keep' })).status, 200);
    assert.equal(count(change), 0);
    for (let i = 0; i < 2; i++) assert.equal((await react({ ...read, emoji: EMOJI.done })).status, 200);
    assert.equal(count(change), 1);
    const body = { content: '返信を確認', notification_id: card.id, last_reply_id: 0, request_id: 'request-a', is_internal: false };
    const reply = () => post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, body);
    assert.equal((await reply()).status, 200);
    assert.equal((await reply()).status, 200);
    assert.equal(count('コメントに返信'), 1);
  });

  it('rolls back replies and reactions if their audit row cannot be saved', async () => {
    const { card, react, post, sqlite } = await commentCard();
    sqlite.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs WHEN NEW.category = 'issue'
      BEGIN SELECT RAISE(ABORT, 'audit interrupted'); END;`);
    const body = { content: '監査の確認', notification_id: card.id, last_reply_id: 0, request_id: 'audit-reply', is_internal: false };
    const reply = () => post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, body);
    assert.equal((await reply()).status, 500);
    assert.equal(sqlite.prepare('SELECT id FROM issue_comments WHERE content = ?').get(body.content), undefined);
    assert.equal((await react({ notification_id: card.id, is_read: true, emoji: EMOJI.done })).status, 500);
    assert.equal(sqlite.prepare('SELECT 1 FROM comment_reactions').get(), undefined);
    assert.equal(sqlite.prepare('SELECT is_read FROM notifications WHERE id = ?').get(card.id)?.is_read, 0);
    sqlite.exec('DROP TRIGGER fail_audit');
    assert.equal((await reply()).status, 200);
    assert.equal(sqlite.prepare("SELECT id FROM audit_logs WHERE action='コメントに返信'").all().length, 1);
  });

  it('does not recreate a deleted reply or treat a different operation as a retry', async () => {
    const { card, post, sqlite } = await commentCard();
    const content = '再送のテスト';
    const reply = (request_id?: string) =>
      post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        content,
        notification_id: card.id,
        last_reply_id: 0,
        request_id,
        is_internal: false,
      });
    assert.equal((await reply()).status, 400);
    assert.equal((await reply('bad!')).status, 400);
    const first = await reply('request-1');
    assert.equal(first.status, 200);
    assert.equal((await reply('request-2')).status, 409);
    sqlite.prepare('DELETE FROM issue_comments WHERE id = ?').run(first.data.commentId);
    assert.equal((await reply('request-1')).status, 409);
    assert.equal(sqlite.prepare('SELECT id FROM issue_comments WHERE content = ?').get(content), undefined);
    const next = await reply('request-2');
    assert.equal(next.status, 200);
    assert.notEqual(next.data.commentId, first.data.commentId);
    assert.equal((await reply('request-1')).status, 409);
  });

  it('rejects stale first swipes and replies and lets only the same swipe recover a lost response', async () => {
    const { card, react, post, sqlite } = await commentCard();
    const swipe = { notification_id: card.id, is_read: true, emoji: 'keep', if_read_version: card.read_version, request_id: 'swipe-01' };
    await post(`/api/notifications/${card.id}/read`);
    assert.equal((await react(swipe)).status, 409);
    const reply = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
      content: '古いカード',
      notification_id: card.id,
      last_reply_id: 0,
      request_id: 'reply-01',
      is_internal: false,
      if_read_version: card.read_version,
    });
    assert.equal(reply.status, 409);
    assert.equal(sqlite.prepare("SELECT 1 FROM issue_comments WHERE content = '古いカード'").get(), undefined);
    await post(`/api/notifications/${card.id}/unread`);
    const current = { ...swipe, emoji: EMOJI.done, if_read_version: card.read_version + 2 };
    const saved = await react(current);
    assert.equal(saved.status, 200);
    assert.deepEqual((await react(current)).data, saved.data);
    assert.equal((await react({ ...current, request_id: 'swipe-02' })).status, 409);
  });

  it('invalidates an earlier undo on replying to an already read card exactly once', async () => {
    const { card, react, post } = await commentCard();
    const read = await react({ notification_id: card.id, is_read: true, emoji: 'keep' });
    const reply = () =>
      post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        content: '返信しました',
        notification_id: card.id,
        last_reply_id: 0,
        request_id: 'reply-01',
        is_internal: false,
        if_read_version: read.data.read_version,
      });
    const first = await reply();
    assert.equal(first.status, 200);
    assert.equal(first.data.read_version, read.data.read_version + 1);
    assert.deepEqual((await reply()).data, first.data);
    assert.equal(
      (await react({ notification_id: card.id, is_read: false, emoji: 'keep', if_read_version: read.data.read_version })).status,
      409
    );
  });

  it('refuses a concurrent copy of a reply deleted between lookup and commit', async () => {
    const { card, post, sqlite, DB } = await commentCard();
    const prepare = DB.prepare.bind(DB);
    let raced = false;
    DB.prepare = (query) => {
      if (!raced && query.includes('insert into "comment_reply_requests"')) {
        raced = true;
        // After deletion only the immutable receipt and the notification's new version remain.
        sqlite
          .prepare(
            "INSERT INTO comment_reply_requests (notification_id, request_id, fingerprint, reply_id) VALUES (?, 'request-1', 'already-posted', 99999)"
          )
          .run(card.id);
        sqlite.prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run(card.id);
      }
      return prepare(query);
    };
    const res = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
      content: '削除された返信',
      notification_id: card.id,
      last_reply_id: 0,
      request_id: 'request-1',
      is_internal: false,
    });
    assert.ok(raced);
    assert.equal(res.status, 409);
    assert.equal(sqlite.prepare("SELECT 1 FROM issue_comments WHERE content = '削除された返信'").get(), undefined);
  });

  it('refuses to undo over a later unread and read-all cycle even when the read flag looks unchanged', async () => {
    const { app, headers, deck, card, post, react } = await commentCard();
    const action = { notification_id: card.id, is_read: true, emoji: EMOJI.done };
    const first = await react(action);
    assert.equal(first.status, 200);
    await post(`/api/notifications/${card.id}/unread`);
    await post('/api/notifications/read-all');
    const undo = {
      notification_id: card.id,
      is_read: false,
      emoji: 'none',
      if_emoji: EMOJI.done,
      if_read_version: first.data.read_version,
    };
    assert.equal((await react(undo)).status, 409);
    const [saved] = (await app.request(deck + '?filter=read', { headers })).data.notifications;
    assert.equal(saved.my_reaction, EMOJI.done);
    assert.equal((await react({ ...undo, emoji: 'keep', if_read_version: saved.read_version })).status, 200);
    assert.equal((await app.request(deck, { headers })).data.notifications[0].my_reaction, EMOJI.done);
  });

  it('does not change the read flag when another response wins between the lookup and the batch', async () => {
    const { app, headers, deck, card, sqlite, DB, idOf, react } = await commentCard();
    await react({ notification_id: card.id, is_read: true, emoji: EMOJI.done });
    const [read] = (await app.request(deck + '?filter=read', { headers })).data.notifications;
    const prepare = DB.prepare.bind(DB);
    let changed = false;
    DB.prepare = (query) => {
      if (!changed && query.includes('DELETE FROM comment_reactions')) {
        changed = true;
        sqlite.prepare('DELETE FROM comment_reactions WHERE comment_id = ? AND user_id = ?').run(card.comment_id, idOf('admin'));
      }
      return prepare(query);
    };
    const result = await react({
      notification_id: card.id,
      is_read: false,
      emoji: 'none',
      if_emoji: EMOJI.done,
      if_read_version: read.read_version,
    });
    assert.ok(changed);
    assert.equal(result.status, 409);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 0);
  });

  it('returns the committed version and protects a later response even when the same emoji is selected again', async () => {
    const { app, headers, deck, card, post, react } = await commentCard();
    await post(`/api/notifications/${card.id}/read`);
    await post(`/api/notifications/${card.id}/unread`);
    const saved = await react({ notification_id: card.id, is_read: true, emoji: EMOJI.done });
    const [read] = (await app.request(deck + '?filter=read', { headers })).data.notifications;
    assert.equal(saved.data.read_version, read.read_version);
    assert.ok(saved.data.read_version > card.read_version + 1);
    const undo = {
      notification_id: card.id,
      is_read: false,
      emoji: 'none',
      if_emoji: EMOJI.done,
      if_read_version: saved.data.read_version,
    };
    await react({ emoji: EMOJI.checking });
    await react({ emoji: EMOJI.done });
    assert.equal((await react(undo)).status, 409);
    const [latest] = (await app.request(deck + '?filter=read', { headers })).data.notifications;
    assert.equal(latest.my_reaction, EMOJI.done);
    const restored = await react({ ...undo, if_read_version: latest.read_version });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.read_version, (await app.request(deck, { headers })).data.notifications[0].read_version);
  });

  it('saves a reply, its activity, notifications and read state together and retries without duplicate delivery', async () => {
    const { app, headers, deck, card, sqlite, idOf } = await commentCard();
    const content = '@sato 確認しました';
    const reply = () =>
      app.request(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        method: 'POST',
        headers,
        body: { content, notification_id: card.id, last_reply_id: 0, request_id: 'request-1', is_internal: false },
      });
    const comments = () => sqlite.prepare('SELECT id FROM issue_comments WHERE content = ?').all(content);
    inbox.clear();
    for (const table of ['activities', 'notifications']) {
      sqlite.exec(`CREATE TRIGGER fail_delivery BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'interrupted'); END;`);
      assert.equal((await reply()).status, 500);
      sqlite.exec('DROP TRIGGER fail_delivery');
      assert.equal(comments().length, 0);
      assert.equal((await app.request(deck, { headers })).data.unreadCount, 1);
      assert.equal(inbox.messages.length, 0);
    }
    const first = await reply();
    assert.equal(first.status, 200);
    await app.request(`/api/notifications/${card.id}/unread`, { method: 'POST', headers });
    const retried = await reply();
    assert.equal(retried.status, 200);
    assert.equal(retried.data.commentId, first.data.commentId);
    assert.ok(retried.data.read_version > first.data.read_version);
    assert.equal(retried.data.undoable, false);
    const [unread] = (await app.request(deck, { headers })).data.notifications;
    assert.equal(unread.id, card.id);
    assert.equal(unread.read_version, first.data.read_version + 1);
    assert.equal(unread.read_version, retried.data.read_version);
    assert.equal(comments().length, 1);
    assert.equal(sqlite.prepare('SELECT id FROM activities WHERE comment_id = ?').all(first.data.commentId).length, 1);
    const sent = sqlite
      .prepare('SELECT reason FROM notifications WHERE user_id = ? AND comment_id = ?')
      .all(idOf('sato'), first.data.commentId);
    assert.deepEqual(
      sent.map((row) => row.reason),
      ['mention']
    );
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
  });

  it('acknowledges a committed reply without undo when the final read version lookup fails', async () => {
    const { card, post, sqlite, DB } = await commentCard();
    const body = { content: '確認します', notification_id: card.id, last_reply_id: 0, request_id: 'lookup-failed', is_internal: false };
    const reply = () => post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, body);
    const prepare = DB.prepare.bind(DB);
    let failures = 0;
    DB.prepare = (query) => {
      if (
        query.startsWith('select "read_version" from "notifications"') &&
        query.includes('"notifications"."user_id"') &&
        !query.includes('exists')
      ) {
        failures++;
        throw new Error('final lookup unavailable');
      }
      return prepare(query);
    };
    const first = await reply();
    assert.equal(first.status, 200);
    const receipt = sqlite.prepare('SELECT reply_id, read_version FROM comment_reply_requests WHERE notification_id = ?').get(card.id);
    assert.ok(receipt);
    assert.deepEqual(first.data, { commentId: receipt.reply_id, read_version: receipt.read_version, undoable: false });
    assert.deepEqual((await reply()).data, first.data);
    assert.equal(failures, 2);
    assert.equal(sqlite.prepare('SELECT id FROM issue_comments WHERE content = ?').all(body.content).length, 1);
  });

  it('accepts a saved reply if another tab marked the card unread between retry lookups', async () => {
    const { card, post, sqlite, DB } = await commentCard();
    const body = { content: '返信済み', notification_id: card.id, last_reply_id: 0, request_id: 'retry-race', is_internal: false };
    const reply = () => post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, body);
    const first = await reply();
    assert.equal(first.status, 200);
    const prepare = DB.prepare.bind(DB);
    DB.prepare = (query) => {
      if (query.includes('as "card"') || query.includes(') "card"')) {
        DB.prepare = prepare;
        sqlite.prepare('UPDATE notifications SET is_read = 0 WHERE id = ?').run(card.id);
      }
      return prepare(query);
    };
    const retry = await reply();
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.data, { ...first.data, read_version: first.data.read_version + 1, undoable: false });
    assert.equal(sqlite.prepare('SELECT is_read FROM notifications WHERE id = ?').get(card.id)?.is_read, 0);
    assert.equal(sqlite.prepare('SELECT id FROM issue_comments WHERE content = ?').all(body.content).length, 1);
  });

  it('acknowledges the same saved undo without replaying it over a newer edit', async () => {
    const { card, react, post } = await commentCard();
    const saved = await react({ notification_id: card.id, is_read: true, emoji: EMOJI.checking });
    const undo = {
      notification_id: card.id,
      is_read: false,
      emoji: 'none',
      if_emoji: EMOJI.checking,
      if_read_version: saved.data.read_version,
      undo_id: crypto.randomUUID(),
    };
    const first = await react(undo);
    assert.equal(first.status, 200);
    assert.deepEqual((await react(undo)).data, first.data);
    assert.equal((await react({ ...undo, undo_id: crypto.randomUUID() })).status, 409);
    assert.equal((await react({ ...undo, is_read: true })).status, 409);
    await post(`/api/notifications/${card.id}/read`);
    await post(`/api/notifications/${card.id}/unread`);
    assert.equal((await react(undo)).status, 409);
  });

  it('repairs the search index after a committed reply without repeating its notifications', async () => {
    const { app, headers, card, sqlite } = await commentCard();
    const reply = () =>
      app.request(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        method: 'POST',
        headers,
        body: {
          content: '@sato testsearchrepair',
          notification_id: card.id,
          last_reply_id: 0,
          request_id: 'request-1',
          is_internal: false,
        },
      });
    inbox.clear();
    sqlite.exec("CREATE TRIGGER fail_index BEFORE INSERT ON search_index_meta BEGIN SELECT RAISE(ABORT,'interrupted'); END;");
    assert.equal((await reply()).status, 500);
    sqlite.exec('DROP TRIGGER fail_index');
    const retry = await reply();
    assert.equal(retry.status, 200);
    const found = sqlite.prepare("SELECT rowid FROM search_index_fts WHERE search_index_fts MATCH 'testsearchrepair'").all();
    assert.equal(found.length, 1);
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
  });

  it('resumes pending mail and only unchanged webhooks for a public reply after a failed mail lookup', async () => {
    const { app, headers, card, DB, sqlite } = await commentCard();
    const addHook = sqlite.prepare(`INSERT INTO project_webhooks (project_id, name, url)
      SELECT project_id, 'test', ? FROM issues WHERE id = ?`);
    addHook.run('https://hooks.example.net/original', card.issue_id);
    sqlite.exec(`CREATE TRIGGER hold_webhooks AFTER INSERT ON pending_reply_webhooks
      WHEN (SELECT url FROM project_webhooks WHERE id=NEW.webhook_id) NOT LIKE '%/original' BEGIN
      UPDATE pending_reply_webhooks SET lease_until=${Date.now() + 60_000} WHERE webhook_id=NEW.webhook_id;
    END;`);
    addHook.run('https://hooks.example.net/disabled', card.issue_id);
    addHook.run('https://hooks.example.net/redirected', card.issue_id);
    addHook.run('https://hooks.example.net/rotated', card.issue_id);
    inbox.clear();
    const reply = () =>
      app.request(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        method: 'POST',
        headers,
        body: { content: '@sato webhook test', notification_id: card.id, last_reply_id: 0, request_id: 'request-1', is_internal: false },
      });
    const actualFetch = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (url: string) => {
      sent.push(url);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const prepare = DB.prepare.bind(DB);
    DB.prepare = (query) => {
      if (query.includes('SELECT * FROM org_settings WHERE id = 1') && sqlite.prepare('SELECT 1 FROM comment_inbox_replies').get()) {
        DB.prepare = prepare;
        throw new Error('mail lookup interrupted');
      }
      return prepare(query);
    };
    try {
      assert.equal((await reply()).status, 200);
      assert.deepEqual(sent, ['https://hooks.example.net/original']);
      assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 0);
      sqlite.exec(`UPDATE project_webhooks SET active = 0 WHERE url LIKE '%/disabled';
        UPDATE project_webhooks SET url = 'https://hooks.example.net/other' WHERE url LIKE '%/redirected';
        UPDATE project_webhooks SET secret = 'rotated' WHERE url LIKE '%/rotated';`);
      sqlite.exec('UPDATE pending_reply_webhooks SET lease_until = 0');
      addHook.run('https://hooks.example.net/late', card.issue_id);
      assert.equal((await reply()).status, 200);
      assert.equal((await reply()).status, 200);
      assert.deepEqual(sent, ['https://hooks.example.net/original']);
      assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
      assert.equal(sqlite.prepare("SELECT id FROM audit_logs WHERE action = 'コメントに返信'").all().length, 1);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  it('retains unsent mail when the worker stops after reading recipients and never resends a completed address', async () => {
    const { card, post, DB, sqlite } = await commentCard();
    const reply = () =>
      post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        content: '@sato 送信の再開',
        notification_id: card.id,
        last_reply_id: 0,
        request_id: 'reply-mail',
        is_internal: false,
      });
    const batch = DB.batch.bind(DB);
    DB.batch = async <T>(queries: D1PreparedStatement[]) => {
      const result = await batch<T>(queries);
      if (
        result.some((part) => part.results.some((row) => typeof row === 'object' && row !== null && 'email_notifications' in row)) &&
        sqlite.prepare('SELECT 1 FROM comment_inbox_replies').get()
      ) {
        DB.batch = batch;
        throw new Error('worker stopped after recipient lookup');
      }
      return result;
    };
    inbox.clear();
    assert.equal((await reply()).status, 200);
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 0);
    const retries = await Promise.all([reply(), reply()]);
    assert.ok(retries.every((r) => r.status === 200));
    assert.equal((await reply()).status, 200);
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
  });

  it('preserves a newer unread action during delivery of the initial reply', async () => {
    const { card, post, sqlite } = await commentCard();
    sqlite.exec(`CREATE TRIGGER unread_during_mail AFTER UPDATE OF reply_email_claim ON notifications
      WHEN NEW.reply_email_claim IS NOT NULL BEGIN
        UPDATE notifications SET is_read = 0 WHERE id = ${card.id};
      END;`);
    const reply = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
      content: '@sato 返信',
      notification_id: card.id,
      last_reply_id: 0,
      request_id: 'reply-race',
      is_internal: false,
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.data.undoable, false);
    assert.deepEqual(
      { ...sqlite.prepare('SELECT is_read, read_version FROM notifications WHERE id = ?').get(card.id) },
      { is_read: 0, read_version: reply.data.read_version }
    );
  });

  it('applies mutes and mentions-only preferences changed during a reply to the bell as well as mail', async () => {
    const { app, as, card, post, sqlite, idOf } = await commentCard();
    await app.request('/api/issues/TASK-1/watch', { method: 'POST', headers: as('suzuki') });
    sqlite.exec(`CREATE TRIGGER change_preferences AFTER INSERT ON issue_comments BEGIN
      INSERT INTO issue_notification_mutes(issue_id, user_id) VALUES (NEW.issue_id, ${idOf('sato')}), (NEW.issue_id, ${idOf('tanaka')});
      INSERT OR REPLACE INTO user_notification_prefs(user_id, mode) VALUES (${idOf('suzuki')}, 'mentions_only');
    END;`);
    inbox.clear();
    const reply = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
      content: '@tanaka 返信',
      notification_id: card.id,
      last_reply_id: 0,
      request_id: 'reply-prefs',
      is_internal: false,
    });
    assert.equal(reply.status, 200);
    const bell = sqlite.prepare('SELECT user_id FROM notifications WHERE comment_id = ?').all(reply.data.commentId);
    for (const name of ['sato', 'suzuki', 'tanaka']) {
      assert.equal(
        bell.some((n) => n.user_id === idOf(name)),
        name === 'tanaka',
        name
      );
      assert.equal(mailTo(inbox, name + '@tasklog.example').length, Number(name === 'tanaka'), name);
    }
  });

  const runCron = (DB: D1Database) =>
    scheduledDeliveries({ cron, scheduledTime: Date.now(), noRetry() {} }, { DB } as Env, {} as ExecutionContext);

  it('automatically retries only temporary rejections without reposting the reply', async () => {
    const { card, post, sqlite, DB } = await commentCard();
    sqlite.exec("UPDATE org_settings SET email_provider='resend', resend_api_key='test', resend_from='demo@tasklog.example'");
    const reply = () =>
      post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        content: '@sato @suzuki @tanaka 確認',
        notification_id: card.id,
        last_reply_id: 0,
        request_id: 'retry-mail',
        is_internal: false,
      });
    const actualFetch = globalThis.fetch;
    const recipients: string[] = [];
    const keys: (string | null)[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (typeof init.body !== 'string') throw new Error('expected mail');
      const to = JSON.parse(init.body).to[0];
      if (to.startsWith('sato@')) keys.push(new Headers(init.headers).get('Idempotency-Key'));
      const retried = recipients.includes(to);
      recipients.push(to);
      if (to.startsWith('sato@') && !retried) return new Response(null, { status: 429 });
      if (to.startsWith('suzuki@')) throw new Error('unknown outcome');
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    try {
      assert.equal((await reply()).status, 200);
      assert.equal((await reply()).status, 200);
      await runCron(DB);
      assert.equal(recipients.length, 3);
      sqlite.exec('UPDATE notifications SET reply_email_due = 0 WHERE reply_email_pending = 1');
      await Promise.all([runCron(DB), runCron(DB)]);
      assert.ok(keys[0]);
      assert.equal(keys[0], keys[1]);
      assert.deepEqual(recipients.sort(), [
        'sato@tasklog.example',
        'sato@tasklog.example',
        'suzuki@tasklog.example',
        'tanaka@tasklog.example',
      ]);
      assert.equal(sqlite.prepare('SELECT id FROM issue_comments WHERE content = ?').all('@sato @suzuki @tanaka 確認').length, 1);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  it('drops a rate-limited reply if regenerating the email would change its delivery key', async () => {
    const { card, post, sqlite, DB } = await commentCard();
    sqlite.exec("UPDATE org_settings SET email_provider='resend', resend_api_key='test', resend_from='demo@tasklog.example'");
    const actualFetch = globalThis.fetch;
    const keys: (string | null)[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      keys.push(new Headers(init.headers).get('Idempotency-Key'));
      return new Response(null, { status: 429 });
    }) as typeof fetch;
    try {
      const result = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        content: '@sato 確認',
        notification_id: card.id,
        last_reply_id: 0,
        request_id: 'limited-mail',
        is_internal: false,
      });
      assert.equal(result.status, 200);
      const pending = sqlite.prepare('SELECT reply_email_key FROM notifications WHERE reply_email_pending = 1');
      assert.ok(keys[0]);
      assert.equal(pending.get()?.reply_email_key, keys[0]);
      sqlite.prepare("UPDATE issues SET summary = '変更後' WHERE id = ?").run(card.issue_id);
      sqlite.exec('UPDATE notifications SET reply_email_due = 0 WHERE reply_email_pending = 1');
      await runCron(DB);
      assert.equal(keys.length, 1);
      assert.equal(pending.get(), undefined);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  for (const stage of ['before sending', 'after acceptance']) {
    it(`recovers a stopped mail worker ${stage} using the original delivery key`, async () => {
      const { card, post, sqlite, DB, idOf } = await commentCard();
      const before = stage === 'before sending';
      // FAIL preserves the claim in SQLite even though the worker did not receive its result.
      sqlite.exec(`UPDATE org_settings SET email_provider='resend', resend_api_key='test', resend_from='demo@tasklog.example';
        CREATE TRIGGER stop_mail ${before ? 'AFTER' : 'BEFORE'} UPDATE OF reply_email_claim ON notifications
        WHEN NEW.user_id = ${idOf('sato')} AND NEW.reply_email_claim IS ${before ? 'NOT' : ''} NULL
        BEGIN SELECT RAISE(FAIL, 'worker stopped'); END;`);
      const actualFetch = globalThis.fetch;
      const keys: (string | null)[] = [];
      globalThis.fetch = (async (_url: string, init: RequestInit) => {
        keys.push(new Headers(init.headers).get('Idempotency-Key'));
        return new Response(null, { status: 200 });
      }) as typeof fetch;
      try {
        const result = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
          content: '@sato 確認',
          notification_id: card.id,
          last_reply_id: 0,
          request_id: 'delivery-crash',
          is_internal: false,
        });
        assert.equal(result.status, 200);
        sqlite.exec('DROP TRIGGER stop_mail');
        const pending = sqlite.prepare('SELECT reply_email_key FROM notifications WHERE reply_email_pending = 1');
        const key = pending.get()?.reply_email_key;
        assert.ok(key);
        await runCron(DB);
        assert.equal(keys.length, before ? 0 : 1);
        sqlite.exec('UPDATE notifications SET reply_email_due = 0 WHERE reply_email_pending = 1');
        await runCron(DB);
        assert.deepEqual(keys, before ? [key] : [key, key]);
        assert.equal(pending.get(), undefined);
        assert.equal(sqlite.prepare('SELECT id FROM issue_comments WHERE content = ?').all('@sato 確認').length, 1);
      } finally {
        globalThis.fetch = actualFetch;
      }
    });
  }

  it('limits repeated rate limits to three attempts and never retries a permanent rejection', async () => {
    const { card, post, sqlite, DB } = await commentCard();
    sqlite.exec("UPDATE org_settings SET email_provider='resend', resend_api_key='test', resend_from='demo@tasklog.example'");
    const actualFetch = globalThis.fetch;
    const recipients: string[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (typeof init.body !== 'string') throw new Error('expected mail');
      const to = JSON.parse(init.body).to[0];
      recipients.push(to);
      return new Response(null, { status: to.startsWith('sato@') ? 429 : 422 });
    }) as typeof fetch;
    try {
      const result = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        content: '@sato @suzuki 確認',
        notification_id: card.id,
        last_reply_id: 0,
        request_id: 'retry-limit',
        is_internal: false,
      });
      assert.equal(result.status, 200);
      for (let i = 0; i < 3; i++) {
        sqlite.exec('UPDATE notifications SET reply_email_due = 0 WHERE reply_email_pending = 1');
        await runCron(DB);
      }
      assert.deepEqual(recipients.sort(), [
        'sato@tasklog.example',
        'sato@tasklog.example',
        'sato@tasklog.example',
        'suzuki@tasklog.example',
      ]);
      assert.equal(sqlite.prepare('SELECT id FROM notifications WHERE reply_email_pending = 1').get(), undefined);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  it('does not replay an interrupted delivery without provider deduplication', async () => {
    const { card, post, sqlite, DB } = await commentCard();
    inbox.clear();
    sqlite.exec(`CREATE TRIGGER stop_mail BEFORE UPDATE OF reply_email_claim ON notifications
      WHEN OLD.reply_email_claim IS NOT NULL AND NEW.reply_email_claim IS NULL
      BEGIN SELECT RAISE(ABORT, 'worker stopped'); END;`);
    const result = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
      content: '@sato 確認',
      notification_id: card.id,
      last_reply_id: 0,
      request_id: 'no-key-mail',
      is_internal: false,
    });
    assert.equal(result.status, 200);
    sqlite.exec('DROP TRIGGER stop_mail; UPDATE notifications SET reply_email_due = 0 WHERE reply_email_pending = 1');
    await runCron(DB);
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 1);
    assert.equal(sqlite.prepare('SELECT id FROM notifications WHERE reply_email_pending = 1').get(), undefined);
  });

  it('rechecks pending mail against current mutes and mentions-only preferences while still sending explicit mentions', async () => {
    const { card, post, app, as, sqlite, DB } = await commentCard();
    const path = `/api/issues/${card.issue_id}`;
    await app.request(path + '/watch', { method: 'POST', headers: as('suzuki') });
    const reply = () =>
      post(`${path}/comments/${card.comment_id}/reply`, {
        content: '@tanaka 送信待ち',
        notification_id: card.id,
        last_reply_id: 0,
        request_id: 'reply-mail',
        is_internal: false,
      });
    const prepare = DB.prepare.bind(DB);
    DB.prepare = (query) => {
      if (query.includes('SELECT * FROM org_settings WHERE id = 1') && sqlite.prepare('SELECT 1 FROM comment_inbox_replies').get()) {
        DB.prepare = prepare;
        throw new Error('stopped before mail');
      }
      return prepare(query);
    };
    inbox.clear();
    assert.equal((await reply()).status, 200);
    const pending = sqlite.prepare(
      `SELECT user_id FROM users WHERE id IN (SELECT user_id FROM notifications WHERE reply_email_pending = 1)`
    );
    const targets = pending.all().map((u) => u.user_id);
    for (const name of ['sato', 'suzuki', 'tanaka']) assert.ok(targets.includes(name), name);
    for (const name of ['sato', 'tanaka']) await app.request(path + '/mute', { method: 'POST', headers: as(name) });
    await app.request('/api/notifications/preferences', { method: 'PATCH', headers: as('suzuki'), body: { mode: 'mentions_only' } });
    assert.equal((await reply()).status, 200);
    assert.equal((await reply()).status, 200);
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 0);
    assert.equal(mailTo(inbox, 'suzuki@tasklog.example').length, 0);
    assert.equal(mailTo(inbox, 'tanaka@tasklog.example').length, 1);
  });

  it('recovers expired webhook leases via cron and reuses the delivery ID if the delivery record could not commit', async () => {
    const { card, post, sqlite, DB } = await commentCard();
    sqlite.exec(`INSERT INTO project_webhooks (project_id, name, url)
      SELECT project_id, 'test', 'https://hooks.example.net/leased' FROM issues WHERE id = ${card.issue_id};
      CREATE TRIGGER simulate_claim AFTER INSERT ON pending_reply_webhooks BEGIN
        UPDATE pending_reply_webhooks SET lease_until = ${Date.now() + 60_000}, attempts = 1;
      END;`);
    const retry = () => runCron(DB);
    const expire = () => sqlite.exec('UPDATE pending_reply_webhooks SET lease_until = 0');
    const sent: { id: string | null; comment: number; text: string }[] = [];
    const actualFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (typeof init.body !== 'string') throw new Error('Expected a JSON webhook body');
      const { comment_id, comment } = JSON.parse(init.body).content;
      sent.push({ id: new Headers(init.headers).get('X-Tasklog-Delivery'), comment: comment_id, text: comment });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      const reply = () =>
        post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
          content: '公開コメントの返信',
          notification_id: card.id,
          last_reply_id: 0,
          request_id: 'request-3',
          is_internal: false,
        });
      const first = await reply();
      assert.equal(first.status, 200);
      assert.equal((await reply()).status, 200);
      await retry();
      assert.equal(sent.length, 0);
      sqlite.prepare("UPDATE issue_comments SET content = '配信前に編集' WHERE id = ?").run(first.data.commentId);
      expire();
      sqlite.exec("CREATE TRIGGER interrupt_receipt BEFORE DELETE ON pending_reply_webhooks BEGIN SELECT RAISE(ABORT,'interrupted'); END;");
      await retry();
      assert.equal(sent.length, 1);
      assert.ok(sent[0].id);
      assert.equal(sent[0].comment, first.data.commentId);
      assert.equal(sent[0].text, '公開コメントの返信');
      assert.equal(sqlite.prepare('SELECT id FROM webhook_deliveries').get(), undefined);
      sqlite.exec('DROP TRIGGER interrupt_receipt');
      expire();
      await Promise.all([retry(), retry()]);
      await retry();
      assert.deepEqual(sent, [sent[0], sent[0]]);
      assert.equal(sqlite.prepare('SELECT 1 FROM pending_reply_webhooks').get(), undefined);
      assert.equal(sqlite.prepare('SELECT id FROM webhook_deliveries WHERE delivery_id = ? AND ok = 1').all(sent[0].id).length, 1);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  for (const restriction of ['domain', 'content']) {
    it(`rechecks the organization's ${restriction} restriction at the mail claim`, async () => {
      const { card, post, sqlite, DB } = await commentCard();
      const batch = DB.batch.bind(DB);
      let changed = false;
      DB.batch = async <T>(queries: D1PreparedStatement[]) => {
        const results = await batch<T>(queries);
        if (results.some((part) => part.results.some((row) => typeof row === 'object' && row !== null && 'reply_email_attempts' in row))) {
          DB.batch = batch;
          changed = true;
          sqlite.exec(
            restriction === 'domain'
              ? `UPDATE org_settings SET email_allowed_domains_json='["other.example"]'`
              : 'UPDATE org_settings SET email_hide_comment_body=1'
          );
        }
        return results;
      };
      inbox.clear();
      const result = await post(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
        content: '@sato 設定変更前の本文',
        notification_id: card.id,
        last_reply_id: 0,
        request_id: 'org-settings',
        is_internal: false,
      });
      assert.equal(result.status, 200);
      assert.ok(changed);
      const messages = mailTo(inbox, 'sato@tasklog.example');
      assert.equal(messages.length, restriction === 'domain' ? 0 : 1);
      if (messages.length) assert.doesNotMatch(messages[0].text ?? '', /設定変更前の本文/);
    });
  }

  it('checks project access for reply recipients at commit and again at mail delivery', async () => {
    const { app, headers, card, sqlite, idOf } = await commentCard();
    const project = 'SELECT project_id FROM issues WHERE id = ' + card.issue_id;
    const member = idOf('sato');
    const second = idOf('suzuki');
    const revoke = (id: number) => `DELETE FROM project_members WHERE project_id = (${project}) AND user_id = ${id};`;
    sqlite.exec(`CREATE TRIGGER remove_before_bell AFTER INSERT ON issue_comments BEGIN ${revoke(member)} END;
      CREATE TRIGGER remove_before_mail AFTER INSERT ON comment_inbox_replies BEGIN ${revoke(second)} END;`);
    inbox.clear();
    const { data, status } = await app.request(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
      method: 'POST',
      headers,
      body: { content: '@sato @suzuki 内容確認', notification_id: card.id, last_reply_id: 0, request_id: 'request-1', is_internal: false },
    });
    assert.equal(status, 200);
    const notification = sqlite.prepare('SELECT id FROM notifications WHERE user_id = ? AND comment_id = ?');
    assert.equal(notification.get(member, data.commentId), undefined);
    assert.ok(notification.get(second, data.commentId));
    for (const name of ['sato', 'suzuki']) assert.equal(mailTo(inbox, `${name}@tasklog.example`).length, 0);
  });

  it('excludes a newly demoted guest from internal reply mail and keeps the reply out of webhooks', async () => {
    const { app, as, sqlite, idOf } = await setup();
    const headers = as('admin');
    await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: as('sato'),
      body: { content: '@admin 社内メモの確認', is_internal: true },
    });
    const [card] = (await app.request('/api/projects/TASK/comment-notifications', { headers })).data.notifications;
    sqlite.exec(`INSERT INTO project_webhooks (project_id, name, url)
        SELECT project_id, 'test', 'https://hooks.example.net/internal' FROM issues WHERE id = ${card.issue_id};
      CREATE TRIGGER restrict_before_mail AFTER INSERT ON comment_inbox_replies BEGIN
        UPDATE project_members SET role = 'guest' WHERE user_id = ${idOf('sato')};
      END;`);
    inbox.clear();
    const reply = await app.request(`/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`, {
      method: 'POST',
      headers,
      body: { content: '@sato 社内メモの返信', notification_id: card.id, last_reply_id: 0, request_id: 'request-1', is_internal: true },
    });
    assert.equal(reply.status, 200);
    assert.equal(mailTo(inbox, 'sato@tasklog.example').length, 0);
    assert.equal(sqlite.prepare('SELECT 1 FROM pending_reply_webhooks').get(), undefined);
    assert.equal(sqlite.prepare('SELECT 1 FROM webhook_deliveries').get(), undefined);
  });

  it('ties each reply to its recipient, source comment, issue and visibility, including retries', async () => {
    const { app, as, sqlite } = await setup();
    const headers = as('sato');
    const deck = '/api/projects/TASK/comment-notifications';
    const content = 'ここを修正します';
    await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: as('admin'),
      body: { content: '@sato 社内メモ', is_internal: true },
    });
    const [card] = (await app.request(deck, { headers })).data.notifications;
    const path = `/api/issues/${card.issue_id}/comments/${card.comment_id}/reply`;
    const body = { content, notification_id: card.id, last_reply_id: 0, request_id: 'request-1', is_internal: true };
    const reply = (changes = {}, who = 'sato', url = path) =>
      app.request(url, { method: 'POST', headers: as(who), body: { ...body, ...changes } });
    const replies = () => sqlite.prepare('SELECT id, is_internal FROM issue_comments WHERE content = ?').all(content);
    assert.equal((await reply({}, 'admin')).status, 404);
    assert.equal((await reply({}, 'sato', `/api/issues/TASK-2/comments/${card.comment_id}/reply`)).status, 404);
    assert.equal((await reply({ is_internal: false })).status, 404);
    assert.equal((await reply({ notification_id: -1 })).status, 400);
    assert.equal((await reply({ content: '   ' })).status, 400);
    assert.equal(replies().length, 0);
    sqlite.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON comment_inbox_replies BEGIN SELECT RAISE(ABORT,'interrupted'); END;");
    assert.equal((await reply()).status, 500);
    assert.equal(replies().length, 0);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 1);
    sqlite.exec('DROP TRIGGER fail_receipt');
    const first = await reply();
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.deepEqual((await reply()).data, first.data);
    assert.equal((await reply({ content: '別の返信' })).status, 409);
    assert.equal(replies().length, 1);
    assert.equal(replies()[0].is_internal, 1);
    const read = (await app.request(deck + '?filter=read', { headers })).data;
    assert.equal(read.unreadCount, 0);
    assert.equal(read.notifications[0].reply_id, first.data.commentId);
    assert.equal((await reply({ content: '次の返信', request_id: 'request-2', last_reply_id: first.data.commentId })).status, 200);
    sqlite.prepare('DELETE FROM issue_comments WHERE id = ?').run(card.comment_id);
    assert.equal((await reply()).status, 404);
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
    const body = { emoji: EMOJI.checking, notification_id: a.id, is_read: true };
    const react = (changes = {}) => app.request(path, { method: 'POST', headers, body: { ...body, ...changes } });
    assert.equal((await react({ emoji: 'yes' })).status, 400);
    assert.equal((await react({ if_read_version: -1 })).status, 400);
    assert.equal((await react({ is_read: 'false' })).status, 400);
    assert.equal((await react({ notification_id: b.id })).status, 404);
    assert.equal((await app.request(path.replace('TASK-1', 'TASK-2'), { method: 'POST', headers, body })).status, 404);
    assert.equal((await app.request(path, { method: 'POST', headers: as('admin'), body })).status, 404);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 2);
    await app.request(`/api/notifications/${a.id}/snooze`, { method: 'POST', headers, body: { preset: '1h' } });
    assert.equal((await react()).status, 404);
    sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(idOf('sato'));
    assert.equal((await app.request(path, { method: 'POST', headers, body: { emoji: EMOJI.checking } })).status, 404);
    assert.equal(sqlite.prepare('SELECT * FROM comment_reactions').get(), undefined);
    assert.equal(sqlite.prepare("SELECT * FROM notifications WHERE reason = 'reaction'").get(), undefined);
  });

  it('rolls back the read if the reaction cannot be stored', async () => {
    const { app, as, sqlite } = await setup();
    const headers = as('admin');
    const deck = '/api/projects/TASK/comment-notifications';
    await app.request('/api/issues/TASK-1/comments', { method: 'POST', headers: as('sato'), body: { content: '@admin 確認依頼' } });
    const [card] = (await app.request(deck, { headers })).data.notifications;
    sqlite.exec("CREATE TRIGGER fail_reaction BEFORE INSERT ON comment_reactions BEGIN SELECT RAISE(ABORT,'interrupted'); END;");
    const result = await app.request(`/api/issues/TASK-1/comments/${card.comment_id}/reaction`, {
      method: 'POST',
      headers,
      body: { notification_id: card.id, is_read: true, emoji: EMOJI.checking },
    });
    assert.equal(result.status, 500);
    assert.equal((await app.request(deck, { headers })).data.unreadCount, 1);
    assert.equal((await app.request('/api/notifications', { headers: as('sato') })).data.unreadCount, 0);
    assert.equal(sqlite.prepare("SELECT * FROM notifications WHERE reason = 'reaction'").get(), undefined);
  });

  it('hides responses after the author loses access to internal notes', async () => {
    const { app, as, sqlite, idOf } = await setup();
    const headers = as('sato');
    const { data } = await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers,
      body: { content: '社内メモ', is_internal: true },
    });
    const path = `/api/issues/TASK-1/comments/${data.commentId}/reaction`;
    assert.equal((await app.request(path, { method: 'POST', headers: as('admin'), body: { emoji: EMOJI.checking } })).status, 200);
    const pathToResponses = '/api/projects/TASK/comment-reactions';
    assert.equal((await app.request(pathToResponses, { headers })).data.reactions.length, 1);
    sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(idOf('sato'));
    assert.deepEqual((await app.request(pathToResponses, { headers })).data.reactions, []);
    const list = await app.request('/api/notifications', { headers });
    assert.deepEqual(list.data.notifications, []);
    assert.equal(list.data.unreadCount, 0);
    assert.equal((await app.request('/api/bootstrap', { headers })).data.unreadNotifications, 0);
  });

  it('rechecks the author’s current space role when committing an internal reply', async () => {
    const { app, as, DB, sqlite } = await setup();
    const headers = as('sato');
    await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: as('admin'),
      body: { content: '@sato 内部確認', is_internal: true },
    });
    const [card] = (await app.request('/api/projects/TASK/comment-notifications', { headers })).data.notifications;
    const prepare = DB.prepare.bind(DB);
    let demoted = false;
    DB.prepare = (query) => {
      if (!demoted && query.includes('insert into "comment_reply_requests"')) {
        demoted = true;
        sqlite.exec("UPDATE users SET role = 'guest' WHERE user_id = 'sato'");
      }
      return prepare(query);
    };
    const reply = await app.request(`/api/issues/TASK-1/comments/${card.comment_id}/reply`, {
      method: 'POST',
      headers,
      body: { content: '社内向けの回答', notification_id: card.id, last_reply_id: 0, request_id: 'private-reply', is_internal: true },
    });
    assert.ok(demoted);
    assert.equal(reply.status, 409);
    assert.equal(sqlite.prepare("SELECT id FROM issue_comments WHERE content = '社内向けの回答'").get(), undefined);
    assert.equal(sqlite.prepare('SELECT is_read FROM notifications WHERE id = ?').get(card.id)?.is_read, 0);
  });

  it('keeps incoming responses visible independently of mutes and mention preferences and omits self responses', async () => {
    const { app, as } = await setup();
    const headers = as('sato');
    const issue = '/api/issues/TASK-1';
    const { data } = await app.request(issue + '/comments', { method: 'POST', headers, body: { content: '確認をお願いします' } });
    const path = `${issue}/comments/${data.commentId}/reaction`;
    const react = (handle: string, emoji: string) => app.request(path, { method: 'POST', headers: as(handle), body: { emoji } });
    await react('sato', EMOJI.done);
    await app.request(issue + '/mute', { method: 'POST', headers });
    await react('admin', EMOJI.revise);
    await app.request(issue + '/mute', { method: 'DELETE', headers });
    await app.request('/api/notifications/preferences', { method: 'PATCH', headers, body: { mode: 'mentions_only' } });
    await react('suzuki', EMOJI.thumbsUp);
    assert.deepEqual((await app.request('/api/notifications', { headers })).data.notifications, []);
    const received = (await app.request('/api/projects/TASK/comment-reactions', { headers })).data.reactions;
    assert.deepEqual(
      received.map((r: { emoji: string }) => r.emoji),
      [EMOJI.thumbsUp, EMOJI.revise]
    );
    await react('admin', 'none');
    const { reactions } = (await app.request(issue, { headers })).data.comments.at(-1);
    assert.equal(reactions.length, 2);
    assert.equal(reactions.find((r: { mine: number }) => r.mine).emoji, EMOJI.done);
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

  it('cannot snooze or mark a notification read after the recipient leaves the project', async () => {
    const { sqlite, app, as, idOf } = await setup();
    const userId = idOf('sato');
    const project = Number(sqlite.prepare("SELECT id FROM projects WHERE project_key='TASK'").get()?.id);
    const target = sqlite.prepare("INSERT INTO notifications(user_id,project_id,reason) VALUES(?,?,'mention')").run(userId, project);
    const path = '/api/notifications/' + target.lastInsertRowid;
    const post = (path: string, body?: unknown) => app.request(path, { method: 'POST', headers: as('sato'), body });
    assert.equal((await post(path + '/snooze', { preset: '1h' })).status, 200);
    assert.equal((await post(path + '/snooze', { preset: 'clear' })).status, 200);
    assert.equal(sqlite.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(project, userId).changes, 1);
    assert.equal((await post(path + '/snooze', { preset: '1h' })).status, 404);
    assert.equal((await post(path + '/read')).status, 404);
    assert.equal((await post('/api/notifications/read-all')).status, 200);
    assert.equal(sqlite.prepare('SELECT is_read FROM notifications WHERE id=?').get(target.lastInsertRowid)?.is_read, 0);
    assert.equal(sqlite.prepare('SELECT 1 FROM notification_snoozes WHERE notification_id=?').get(target.lastInsertRowid), undefined);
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
