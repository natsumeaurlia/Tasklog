import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as wikiRoute from '../../routes/api/projects/[key]/wikis/[...wiki].ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function wikiSpace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/projects/:key/wikis': wikisRoute,
    '/api/projects/:key/wikis/:wiki{.+}': wikiRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'tanaka'").run();
  const create = (handle: string, body: Record<string, unknown>) =>
    app.request('/api/projects/TASK/wikis', { method: 'POST', headers: as(handle), body });
  return { app, as, create };
}

describe('wiki page names', () => {
  it('refuses "." and "..", and digits-only names from a guest', async () => {
    const w = await wikiSpace();
    assert.equal((await w.create('sato', { name: '..' })).status, 400);
    assert.equal((await w.create('sato', { name: '.' })).status, 400);
    assert.equal((await w.create('tanaka', { name: '42' })).status, 400);
    const year = await w.create('sato', { name: '2026' });
    assert.equal(year.status, 201);
    const mine = await w.create('tanaka', { name: 'ゲストのページ' });
    assert.equal(mine.status, 201);
    const patch = (id: number, body: Record<string, unknown>) =>
      w.app.request(`/api/projects/TASK/wikis/${id}`, { method: 'PATCH', headers: w.as('tanaka'), body });
    assert.equal((await patch(mine.data.wiki.id, { name: '7' })).status, 400);
    assert.equal((await patch(year.data.wiki.id, { name: '2026', content: 'ゲストの追記' })).status, 200);
  });
});
