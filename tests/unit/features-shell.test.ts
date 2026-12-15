import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as chatRoute from '../../routes/api/ai/chat.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as notificationReadRoute from '../../routes/api/notifications/[id]/read.ts';
import * as notificationsRoute from '../../routes/api/notifications/index.ts';
import * as readAllRoute from '../../routes/api/notifications/read-all.ts';
import * as starsRoute from '../../routes/api/stars.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/dashboard': dashboardRoute,
    '/api/issues/:key': issueRoute,
    '/api/issues/:key/comments': commentsRoute,
    '/api/notifications': notificationsRoute,
    '/api/notifications/read-all': readAllRoute,
    '/api/notifications/:id/read': notificationReadRoute,
    '/api/stars': starsRoute,
  });
  const as = (handle: string) => {
    return { 'X-API-Key': seededApiKey(sqlite, handle) };
  };
  return { app, sqlite, as };
}

describe('notifications', () => {
  it('report the unread count and mark one notification read', async () => {
    const { app, as } = await workspace();
    await app.request('/api/notifications/read-all', { method: 'POST', headers: as('sato') });
    await app.request('/api/issues/TASK-1/comments', { method: 'POST', headers: as('admin'), body: { content: '@sato 一件目' } });
    await app.request('/api/issues/TASK-2/comments', { method: 'POST', headers: as('admin'), body: { content: '@sato 二件目' } });

    const list = await app.request('/api/notifications', { headers: as('sato') });
    assert.equal(list.data.unreadCount, 2);
    const first = list.data.notifications[0];

    const read = (user: string, id: number) => app.request(`/api/notifications/${id}/read`, { method: 'POST', headers: as(user) });
    const other = await read('admin', first.id);
    const missing = await read('sato', 999999);
    assert.deepEqual([other.status, missing.status], [404, 404]);
    assert.equal(other.data.error.code, 'NOT_FOUND');
    assert.deepEqual(other.data, missing.data);
    assert.equal((await app.request('/api/notifications', { headers: as('sato') })).data.unreadCount, 2);
    assert.equal((await read('sato', first.id)).status, 200);
    assert.equal((await read('sato', first.id)).status, 200);
    const after = await app.request('/api/notifications', { headers: as('sato') });
    assert.equal(after.data.unreadCount, 1);
    assert.equal(after.data.notifications.find((n: { id: number }) => n.id === first.id).is_read, 1);
  });
});

describe('dashboard activity filter', () => {
  it('lists an update that carries a comment under comments, and an update without one only under issues', async () => {
    const { app, sqlite, as } = await workspace();
    const statuses = sqlite
      .prepare("SELECT id FROM statuses WHERE project_id = (SELECT id FROM projects WHERE project_key = 'TASK') ORDER BY display_order")
      .all() as { id: number }[];
    await app.request('/api/issues/TASK-2', {
      method: 'PATCH',
      headers: as('sato'),
      body: { status_id: statuses[1].id, comment: '着手します' },
    });
    await app.request('/api/issues/TASK-3', { method: 'PATCH', headers: as('sato'), body: { status_id: statuses[2].id } });

    const feed = async (filter: string) => {
      const res = await app.request(`/api/dashboard?activityFilter=${filter}`, { headers: as('sato') });
      return res.data.activities.map((a: { content: { comment?: string; issue_key?: string } }) => a.content.issue_key);
    };
    const comments = await feed('comment');
    assert.ok(comments.includes('TASK-2'));
    assert.ok(!comments.includes('TASK-3'));
    assert.ok((await feed('issue')).includes('TASK-3'));
  });
});

describe('AI assistant chat', () => {
  it('answers from the issues, the wiki, the date and the earlier turns, and says how much it read', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const prompts: { role: string; content: string }[][] = [];
    const AI = {
      async run(_model: string, input: { messages: { role: string; content: string }[] }) {
        prompts.push(input.messages);
        return { response: '回答です' };
      },
    };
    const app = createRouteApp({ DB, AI } as unknown as Env, { '/api/ai/chat': chatRoute });
    const key = seededApiKey(sqlite, 'sato');
    const wiki = sqlite.prepare("SELECT name FROM wikis WHERE project_id = (SELECT id FROM projects WHERE project_key = 'TASK')").get() as {
      name: string;
    };

    const res = await app.request('/api/ai/chat', {
      method: 'POST',
      headers: { 'X-API-Key': key },
      body: {
        message: 'それはいつまで？',
        projectKey: 'TASK',
        history: [
          { role: 'user', content: '一番遅れている課題は？' },
          { role: 'assistant', content: 'TASK-3 です' },
        ],
      },
    });
    assert.equal(res.status, 200);
    assert.ok(res.data.context.issues > 0);
    assert.ok(res.data.context.wikis > 0);
    const userPrompt = prompts[0][1].content;
    assert.ok(userPrompt.includes(`今日の日付: ${new Date().toISOString().slice(0, 10)}`));
    assert.ok(userPrompt.includes(wiki.name));
    assert.ok(userPrompt.includes('AI: TASK-3 です'));
    assert.ok(userPrompt.includes('TASK-'));
    assert.ok(!userPrompt.includes('WEB-'));
  });
});

describe('stars', () => {
  it('go only on what the user can see', async () => {
    const { app, sqlite, as } = await workspace();
    const webIssue = sqlite.prepare("SELECT id FROM issues WHERE issue_key LIKE 'WEB-%'").get() as { id: number };
    const packIssue = sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'TASK-1'").get() as { id: number };
    const hidden = await app.request('/api/stars', {
      method: 'POST',
      headers: as('suzuki'),
      body: { target_type: 'issue', target_id: webIssue.id },
    });
    assert.equal(hidden.status, 404);
    const missing = await app.request('/api/stars', {
      method: 'POST',
      headers: as('suzuki'),
      body: { target_type: 'wiki', target_id: 999999 },
    });
    assert.equal(missing.status, 404);
    const seen = await app.request('/api/stars', {
      method: 'POST',
      headers: as('suzuki'),
      body: { target_type: 'issue', target_id: packIssue.id },
    });
    assert.equal(seen.status, 201);
    assert.ok(seen.data.count >= 1);
  });
});
