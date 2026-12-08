import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as categoryRoute from '../../routes/api/projects/[key]/categories/[id].ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as categoryOrderRoute from '../../routes/api/projects/[key]/categories/order.ts';
import * as issueTypesRoute from '../../routes/api/projects/[key]/issue-types/index.ts';
import * as statusRoute from '../../routes/api/projects/[key]/statuses/[id].ts';
import * as statusesRoute from '../../routes/api/projects/[key]/statuses/index.ts';
import * as statusOrderRoute from '../../routes/api/projects/[key]/statuses/order.ts';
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
      '/api/projects/:key': projectRoute,
      '/api/projects/:key/statuses': statusesRoute,
      '/api/projects/:key/statuses/order': statusOrderRoute,
      '/api/projects/:key/statuses/:id': statusRoute,
      '/api/projects/:key/categories': categoriesRoute,
      '/api/projects/:key/categories/order': categoryOrderRoute,
      '/api/projects/:key/categories/:id': categoryRoute,
      '/api/projects/:key/issue-types': issueTypesRoute,
    },
    { origin: ORIGIN }
  );
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const statusId = (project: string, name: string) =>
    (
      sqlite
        .prepare('SELECT s.id FROM statuses s JOIN projects p ON p.id = s.project_id WHERE p.project_key = ? AND s.name = ?')
        .get(project, name) as { id: number }
    ).id;
  return { sqlite, app, as, statusId };
}

describe('editing statuses and categories', () => {
  it('lets a project admin change the name, colour, completion, board visibility and order of a status', async () => {
    const { app, as, statusId } = await workspace();
    const admin = as('admin');
    const id = statusId('TASK', '処理中');

    const res = await app.request(`/api/projects/TASK/statuses/${id}`, {
      method: 'PATCH',
      headers: admin,
      body: { name: '作業中', color: '#00836B', is_closed: false, hidden_on_board: true, display_order: 9 },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const { name, color, is_closed, hidden_on_board, display_order } = res.data.status;
    assert.deepEqual(
      { name, color, is_closed, hidden_on_board, display_order },
      {
        name: '作業中',
        color: '#00836B',
        is_closed: 0,
        hidden_on_board: 1,
        display_order: 9,
      }
    );

    const meta = await app.request('/api/projects/TASK', { headers: admin });
    const statuses = meta.data.statuses as { id: number; hidden_on_board: number }[];
    assert.equal(statuses.at(-1)?.id, id);
    assert.equal(statuses.at(-1)?.hidden_on_board, 1);

    // Only the fields sent change.
    const renamed = await app.request(`/api/projects/TASK/statuses/${id}`, { method: 'PATCH', headers: admin, body: { name: '対応中' } });
    assert.equal(renamed.data.status.color, '#00836B');
    assert.equal(renamed.data.status.hidden_on_board, 1);
  });

  it('refuses bad values, other projects and members who are not project admins', async () => {
    const { app, as, statusId } = await workspace();
    const admin = as('admin');
    const id = statusId('TASK', '処理中');
    const path = `/api/projects/TASK/statuses/${id}`;

    assert.equal((await app.request(path, { method: 'PATCH', headers: admin, body: { name: ' ' } })).status, 400);
    assert.equal((await app.request(path, { method: 'PATCH', headers: admin, body: { color: 'red' } })).status, 400);
    assert.equal((await app.request(path, { method: 'PATCH', headers: admin, body: { color: '' } })).status, 400);
    assert.equal((await app.request(path, { method: 'PATCH', headers: admin, body: { display_order: -1 } })).status, 400);
    assert.equal((await app.request(path, { method: 'PATCH', headers: admin, body: {} })).status, 400);

    const otherProject = statusId('WEB', '処理中');
    const cross = await app.request(`/api/projects/TASK/statuses/${otherProject}`, {
      method: 'PATCH',
      headers: admin,
      body: { name: 'x' },
    });
    assert.equal(cross.status, 404);

    const member = await app.request(path, { method: 'PATCH', headers: as('suzuki'), body: { name: 'x' } });
    assert.ok(member.status === 403 || member.status === 404, String(member.status));
  });

  it('creates a status hidden from the board when asked', async () => {
    const { app, as } = await workspace();
    const res = await app.request('/api/projects/TASK/statuses', {
      method: 'POST',
      headers: as('admin'),
      body: { name: 'アーカイブ', color: '#9E9E9E', is_closed: true, hidden_on_board: true },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.status.hidden_on_board, 1);
  });

  it('leaves only categories without a colour: a status or type takes its default or a #RRGGBB one', async () => {
    const { app, as } = await workspace();
    const create = async (path: string, color: unknown) => {
      const body = color === undefined ? { name: `色 ${String(color)}` } : { name: `色 ${JSON.stringify(color)}`, color };
      const res = await app.request(`/api/projects/TASK/${path}`, { method: 'POST', headers: as('admin'), body });
      const item = res.data.status ?? res.data.issueType ?? res.data.category;
      return [res.status, item?.color];
    };
    for (const [path, fallback] of [
      ['statuses', '#3E63DD'],
      ['issue-types', '#1C7ED6'],
    ]) {
      assert.deepEqual(await create(path, undefined), [201, fallback], path);
      assert.deepEqual(await create(path, ''), [201, fallback], path);
      assert.deepEqual(await create(path, '#00836B'), [201, '#00836B'], path);
      assert.deepEqual(await create(path, ' '), [400, undefined], path);
      assert.deepEqual(await create(path, 'red'), [400, undefined], path);
    }
    assert.deepEqual(await create('categories', undefined), [201, '']);
    assert.deepEqual(await create('categories', ''), [201, '']);
    assert.deepEqual(await create('categories', ' '), [201, '']);
    assert.deepEqual(await create('categories', '#00836B'), [201, '#00836B']);
  });

  it('keeps listing categories by name until someone orders them by hand', async () => {
    const { app, as } = await workspace();
    const names = async () =>
      ((await app.request('/api/projects/MKT', { headers: as('admin') })).data.categories as { name: string }[]).map((c) => c.name);
    for (const name of ['ゆ', 'あ', 'さ']) {
      assert.equal(
        (await app.request('/api/projects/MKT/categories', { method: 'POST', headers: as('admin'), body: { name } })).status,
        201
      );
    }
    assert.deepEqual(await names(), ['あ', 'さ', 'ゆ']);

    const list = (await app.request('/api/projects/MKT', { headers: as('admin') })).data.categories as { id: number }[];
    // Ordered by hand: ゆ, あ, さ. A category added afterwards joins the end.
    for (const [index, id] of [list[2].id, list[0].id, list[1].id].entries()) {
      await app.request(`/api/projects/MKT/categories/${id}`, {
        method: 'PATCH',
        headers: as('admin'),
        body: { display_order: index + 1 },
      });
    }
    await app.request('/api/projects/MKT/categories', { method: 'POST', headers: as('admin'), body: { name: 'か' } });
    assert.deepEqual(await names(), ['ゆ', 'あ', 'さ', 'か']);
  });

  it('lets a project member recolour, uncolour and reorder categories', async () => {
    const { app, as } = await workspace();
    const member = as('suzuki');
    const first = await app.request('/api/projects/TASK/categories', { method: 'POST', headers: member, body: { name: '先' } });
    const second = await app.request('/api/projects/TASK/categories', {
      method: 'POST',
      headers: member,
      body: { name: '後', color: '#3E63DD' },
    });
    assert.equal(first.data.category.color, '');
    assert.equal(second.data.category.color, '#3E63DD');

    const recolour = await app.request(`/api/projects/TASK/categories/${first.data.category.id}`, {
      method: 'PATCH',
      headers: member,
      body: { color: '#E5484D', display_order: 99 },
    });
    assert.equal(recolour.status, 200, JSON.stringify(recolour.data));
    assert.equal(recolour.data.category.color, '#E5484D');
    const uncolour = await app.request(`/api/projects/TASK/categories/${second.data.category.id}`, {
      method: 'PATCH',
      headers: member,
      body: { color: '', name: '後（改）' },
    });
    assert.deepEqual([uncolour.data.category.color, uncolour.data.category.name], ['', '後（改）']);

    const meta = await app.request('/api/projects/TASK', { headers: member });
    const names = (meta.data.categories as { name: string }[]).map((c) => c.name);
    assert.equal(names.at(-1), '先');
  });
});

describe('reordering statuses and categories in one request', () => {
  it('sets the whole order at once, or changes nothing when the list is not all of the project', async () => {
    const { app, as, sqlite } = await workspace();
    const admin = as('admin');
    const order = (table: string, key = 'TASK') =>
      (
        sqlite
          .prepare(
            `SELECT x.id FROM ${table} x JOIN projects p ON p.id = x.project_id WHERE p.project_key = ? ORDER BY x.display_order, x.id`
          )
          .all(key) as { id: number }[]
      ).map((r) => r.id);
    const put = (table: string, ids: number[], headers = admin) =>
      app.request(`/api/projects/TASK/${table}/order`, { method: 'PUT', headers, body: { ids } });

    const reversed = order('statuses').reverse();
    const res = await put('statuses', reversed);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(
      res.data.statuses.map((s: { id: number }) => s.id),
      reversed
    );
    assert.deepEqual(order('statuses'), reversed);

    for (const ids of [reversed.slice(1), [...reversed.slice(1), order('statuses', 'WEB')[0]]]) {
      const refused = await put('statuses', ids);
      assert.deepEqual([refused.status, refused.data.error?.code], [409, 'CONFLICT']);
    }
    assert.deepEqual([(await put('statuses', [reversed[0], reversed[0]])).status, (await put('statuses', [])).status], [400, 400]);
    assert.deepEqual(order('statuses'), reversed);

    // Who may reorder is who may edit one: a member reorders categories, and only a project admin statuses.
    assert.equal((await put('statuses', order('statuses'), as('sato'))).status, 403);
    const categories = order('categories').reverse();
    assert.equal((await put('categories', categories, as('sato'))).status, 200);
    assert.deepEqual(order('categories'), categories);
  });
});
