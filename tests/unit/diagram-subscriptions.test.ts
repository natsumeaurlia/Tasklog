import { expect, test } from 'bun:test';
import * as subscription from '../../routes/api/diagrams/[id]/subscription.ts';
import * as updates from '../../routes/api/diagrams/updates.ts';
import { issueApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const feed = '/api/diagrams/updates';
const watch = '/api/diagrams/d_notes/subscription';

async function fixture(enabled = true) {
  const { env, sqlite } = await seededEnv({ DIAGRAMS_MODE: enabled ? 'single' : 'off' });
  const owner = userIdOf(sqlite, 'sato');
  const viewer = userIdOf(sqlite, 'suzuki');
  sqlite.prepare("INSERT INTO diagram_spaces(id,kind,name,owner_id) VALUES('s_notes','team','Review',?)").run(owner);
  sqlite.prepare("INSERT INTO diagram_members(space_id,user_id,role) VALUES('s_notes',?,'viewer')").run(viewer);
  sqlite
    .prepare("INSERT INTO diagrams(id,space_id,title,format,created_by) VALUES('d_notes','s_notes','Private shared note','scene',?)")
    .run(owner);
  const save = (revision: number, by: number, diagram = 'd_notes', publish = true) => {
    sqlite
      .prepare(
        `INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose,created_by)
         VALUES(?,?,?,'hash','source','manifest','sha','manual',?)`
      )
      .run(diagram, revision, diagram + 'r' + revision, by);
    if (publish) sqlite.prepare('UPDATE diagrams SET head=? WHERE id=?').run(revision, diagram);
  };
  save(1, owner);
  const app = createRouteApp(env, { [feed]: updates, '/api/diagrams/:id/subscription': subscription });
  const cookie = sessionCookieFor(sqlite, viewer);
  const ownerCookie = sessionCookieFor(sqlite, owner);
  const get = (actor = cookie) => app.request(feed, { headers: { Cookie: actor } });
  const set = (subscribed: unknown, actor = cookie, key: string = crypto.randomUUID()) =>
    app.request(watch, { method: 'PUT', headers: { Cookie: actor, 'Idempotency-Key': key }, body: { subscribed } });
  const mark = (through_rev: number, actor = cookie) =>
    app.request(watch, { method: 'PATCH', headers: { Cookie: actor, 'Idempotency-Key': crypto.randomUUID() }, body: { through_rev } });
  return { env, sqlite, owner, viewer, app, get, set, mark, save, cookie, ownerCookie };
}

test('subscriptions only show other authors’ committed revisions and coalesce by diagram', async () => {
  const f = await fixture();
  expect((await f.get()).data).toEqual({ items: [] });
  expect((await f.set(true)).data).toEqual({ seen_rev: 1 });
  f.save(2, f.owner);
  f.save(3, f.owner);
  f.save(4, f.viewer);
  const result = await f.get();
  expect(result.headers.get('Cache-Control')).toContain('no-store');
  expect(result.data.items).toHaveLength(1);
  expect(result.data.items[0]).toMatchObject({ id: 'd_notes', rev: 3, unread: 2 });
  f.save(5, f.owner, 'd_notes', false);
  expect((await f.get()).data.items).toMatchObject([{ id: 'd_notes', rev: 3, unread: 2 }]);
  expect((await f.get(f.ownerCookie)).data).toEqual({ items: [] });
  expect((await f.set(true)).data).toEqual({ seen_rev: 1 });
  expect((await f.mark(2)).data).toEqual({ seen_rev: 2 });
  expect((await f.get()).data.items[0]).toMatchObject({ rev: 3, unread: 1 });
  expect((await f.mark(5)).status).toBe(422);
  expect((await f.mark(3)).data).toEqual({ seen_rev: 3 });
  expect((await f.mark(2)).data).toEqual({ seen_rev: 3 });
  expect((await f.get()).data).toEqual({ items: [] });
});

test('coalesces unread revisions independently for each watched diagram', async () => {
  const f = await fixture();
  expect((await f.set(true)).status).toBe(200);
  f.sqlite.prepare("INSERT INTO diagrams(id,space_id,title,format,created_by) VALUES('d_two','s_notes','Another','scene',?)").run(f.owner);
  f.save(1, f.owner, 'd_two');
  f.sqlite.prepare("INSERT INTO diagram_watchers(diagram_id,user_id,seen_rev) VALUES('d_two',?,1)").run(f.viewer);
  f.save(2, f.owner);
  f.save(2, f.owner, 'd_two');
  f.save(3, f.owner, 'd_two');
  const items = (await f.get()).data.items;
  expect(items).toHaveLength(2);
  expect(items).toContainEqual(expect.objectContaining({ id: 'd_notes', rev: 2, unread: 1 }));
  expect(items).toContainEqual(expect.objectContaining({ id: 'd_two', rev: 3, unread: 2 }));
});

test('removal, archive and role revocation hide notifications and prevent mutation even on replay', async () => {
  const f = await fixture();
  const key = crypto.randomUUID();
  expect((await f.set(true, f.cookie, key)).status).toBe(200);
  f.save(2, f.owner);
  expect((await f.set(false)).data).toEqual({ seen_rev: null });
  expect((await f.set(true, f.cookie, key)).data).toEqual({ seen_rev: null });
  expect((await f.set(false, f.cookie, key)).status).toBe(409);
  expect((await f.mark(2)).status).toBe(404);
  expect((await f.set(true)).data).toEqual({ seen_rev: 2 });
  f.save(3, f.owner);
  const watcher = () =>
    f.sqlite.prepare("SELECT seen_rev FROM diagram_watchers WHERE diagram_id='d_notes' AND user_id=?").get(f.viewer)?.seen_rev;
  expect(watcher()).toBe(2);
  f.sqlite.exec("UPDATE diagrams SET archived_at=datetime('now')");
  expect((await f.get()).data).toEqual({ items: [] });
  expect((await f.set(false)).status).toBe(404);
  expect(watcher()).toBe(2);
  f.sqlite.exec("UPDATE diagrams SET archived_at=NULL; DELETE FROM diagram_members WHERE space_id='s_notes'");
  expect((await f.get()).data).toEqual({ items: [] });
  expect((await f.set(true, f.cookie, key)).status).toBe(404);
  expect(watcher()).toBe(2);
  expect((await f.mark(3)).status).toBe(404);
  expect(watcher()).toBe(2);
  f.sqlite.exec("DELETE FROM diagrams WHERE id='d_notes'");
  expect(f.sqlite.prepare('SELECT COUNT(*) n FROM diagram_watchers').get()?.n).toBe(0);
});

test('watching is a private session action; disabled diagrams and API keys reveal nothing', async () => {
  const f = await fixture();
  expect((await f.app.request(feed)).status).toBe(401);
  const headers = { 'X-API-Key': issueApiKey(f.sqlite, f.viewer), 'Idempotency-Key': crypto.randomUUID() };
  expect((await f.app.request(feed, { headers })).status).toBe(403);
  expect((await f.app.request(watch, { method: 'PUT', headers, body: { subscribed: true } })).status).toBe(403);
  expect((await f.set('true')).status).toBe(422);
  const off = await fixture(false);
  expect((await off.get()).status).toBe(404);
  expect((await off.set(true)).status).toBe(404);
});
