import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as checklistItemRoute from '../../routes/api/issues/[key]/checklist-items/[id].ts';
import * as checklistItemsRoute from '../../routes/api/issues/[key]/checklists/[id]/items.ts';
import * as checklistsRoute from '../../routes/api/issues/[key]/checklists/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as searchRoute from '../../routes/api/search/issues.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: ORIGIN } as unknown as Env,
    {
      '/api/projects/:key/issues': issuesRoute,
      '/api/search/issues': searchRoute,
      '/api/issues/:key/checklists': checklistsRoute,
      '/api/issues/:key/checklists/:id/items': checklistItemsRoute,
      '/api/issues/:key/checklist-items/:id': checklistItemRoute,
    },
    { origin: ORIGIN }
  );
  const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const create = async (summary: string, body: Record<string, unknown> = {}) =>
    (await app.request('/api/projects/TASK/issues', { method: 'POST', headers: admin, body: { summary, ...body } })).data.issue
      .issue_key as string;
  /** Adds a checklist titled `title` to `key` with one item per entry: its text, and whether it is done. */
  const checklist = async (key: string, title: string, items: [string, boolean, Record<string, unknown>?][]) => {
    const list = await app.request(`/api/issues/${key}/checklists`, { method: 'POST', headers: admin, body: { title } });
    for (const [content, done, extra] of items) {
      const added = await app.request(`/api/issues/${key}/checklists/${list.data.checklist.id}/items`, {
        method: 'POST',
        headers: admin,
        body: { content, ...extra },
      });
      if (done) {
        await app.request(`/api/issues/${key}/checklist-items/${added.data.item.id}`, {
          method: 'PATCH',
          headers: admin,
          body: { checked: true },
        });
      }
    }
  };
  return { sqlite, app, admin, create, checklist };
}

describe('checklist progress in the lists', () => {
  it('counts the items of every checklist of an issue, and 0 for an issue without one', async () => {
    const { app, admin, create, checklist } = await workspace();
    const two = await create('項目の多い課題');
    await checklist(two, '準備', [
      ['資料を配る', true],
      ['会議室を取る', false],
    ]);
    await checklist(two, '片付け', [
      ['机を戻す', true],
      ['鍵を返す', true],
      ['報告する', false],
    ]);
    const none = await create('項目の無い課題');
    const counts = (issues: { issue_key: string; checklist_total: number; checklist_done: number }[]) =>
      Object.fromEntries(
        issues.filter((i) => [two, none].includes(i.issue_key)).map((i) => [i.issue_key, [i.checklist_done, i.checklist_total]])
      );

    const list = (await app.request('/api/projects/TASK/issues', { headers: admin })).data.issues;
    assert.deepEqual(counts(list), { [two]: [3, 5], [none]: [0, 0] });
    const search = (await app.request('/api/search/issues?count=100', { headers: admin })).data.issues;
    assert.deepEqual(counts(search), { [two]: [3, 5], [none]: [0, 0] });
  });

  it('leaves the counts out of both CSV exports', async () => {
    const { app, admin, create, checklist } = await workspace();
    await checklist(await create('CSVの課題'), '準備', [['資料を配る', true]]);
    for (const path of ['/api/projects/TASK/issues?format=csv', '/api/search/issues?format=csv']) {
      const header: string = (await app.request(path, { headers: admin })).data.slice(1).split('\r\n')[0];
      assert.equal(/チェックリスト|checklist/.test(header), false, header);
    }
  });
});
