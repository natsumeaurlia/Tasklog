import { expect, test } from 'bun:test';
import * as diagram from '../../routes/api/diagrams/[id]/index.ts';
import * as votes from '../../routes/api/diagrams/[id]/revisions/[rev]/votes/[anchor].ts';
import { issueApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const url = '/api/diagrams/d_one/revisions/1/votes/whole';
async function fixture(enabled = true, voting = true) {
  const { env, sqlite } = await seededEnv({ DIAGRAMS_MODE: enabled ? 'single' : 'off' });
  const owner = userIdOf(sqlite, 'sato');
  const editor = userIdOf(sqlite, 'suzuki');
  sqlite.prepare("INSERT INTO diagram_spaces(id,kind,name,owner_id) VALUES ('s_one','team','Review',?)").run(owner);
  sqlite.prepare("INSERT INTO diagram_members(space_id,user_id,role) VALUES ('s_one',?,'editor')").run(editor);
  sqlite.exec(`INSERT INTO diagrams(id,space_id,title,format,head) VALUES ('d_one','s_one','Review','scene',2);
    INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose)
    VALUES ('d_one',1,'k1','hash','source','manifest','sha','manual'),('d_one',2,'k2','hash','source','manifest','sha','manual');
    INSERT INTO diagram_anchors(diagram_id,id,target_json,created_rev)
    VALUES ('d_one','whole','{"kind":"whole"}',1),('d_one','a_page','{"kind":"page","pageId":"p_a"}',1);`);
  if (voting) sqlite.exec("UPDATE diagrams SET voting_enabled=1 WHERE id='d_one'");
  const app = createRouteApp(env, { '/api/diagrams/:id': diagram, '/api/diagrams/:id/revisions/:rev/votes/:anchor': votes });
  const actor = sessionCookieFor(sqlite, owner);
  const other = sessionCookieFor(sqlite, editor);
  const get = (cookie = actor, path = url) => app.request(path, { headers: { Cookie: cookie } });
  const put = (voted: unknown, cookie = actor, key: string = crypto.randomUUID(), path = url) =>
    app.request(path, { method: 'PUT', headers: { Cookie: cookie, 'Idempotency-Key': key }, body: { voted } });
  const toggle = (value: unknown, cookie = actor, key: string = crypto.randomUUID(), expected?: string) =>
    app.request('/api/diagrams/d_one', {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Idempotency-Key': key },
      body: { voting_enabled: value, expected_updated_at: expected },
    });
  return { app, sqlite, actor, other, owner, get, put, toggle };
}

test('a manager opts the diagram into voting, and turning it off freezes existing votes across revisions', async () => {
  const f = await fixture(true, false);
  expect((await f.get()).status).toBe(404);
  expect((await f.put(true)).status).toBe(404);
  expect((await f.toggle(true, f.other)).status).toBe(403);
  expect((await f.toggle('yes')).status).toBe(422);
  const key = crypto.randomUUID();
  const enabled = await f.toggle(true, f.actor, key);
  expect(enabled.data.diagram).toMatchObject({ voting_enabled: true, head: 2, epoch: 1 });
  expect((await f.toggle(false, f.actor, key)).status).toBe(409);
  expect((await f.put(true, f.other)).data).toEqual({ count: 1 });
  expect((await f.toggle(false)).data.diagram.voting_enabled).toBe(false);
  expect((await f.get(f.other)).status).toBe(404);
  expect((await f.put(false, f.other)).status).toBe(404);
  expect((await f.put(true, f.actor, crypto.randomUUID(), url.replace('/1/', '/2/'))).status).toBe(404);
  expect((await f.toggle(true, f.actor, key)).data.diagram.voting_enabled).toBe(false);
  expect((await f.toggle(true, f.actor, crypto.randomUUID(), enabled.data.diagram.updated_at)).status).toBe(409);
  expect((await f.toggle(true)).status).toBe(200);
  expect((await f.get()).data).toEqual({ count: 1 });
  f.sqlite.exec("UPDATE diagram_spaces SET kind='personal'");
  expect((await f.toggle(true)).status).toBe(422);
});

test('one private vote per actor, revision and anchor; retries return only the live count', async () => {
  const f = await fixture();
  const key = crypto.randomUUID();
  expect((await f.put(true, f.actor, key)).data).toEqual({ count: 1 });
  expect((await f.put(true)).data).toEqual({ count: 1 });
  expect((await f.put(true, f.other)).data).toEqual({ count: 2 });
  expect((await f.put(true, f.actor, key)).data).toEqual({ count: 2 });
  expect((await f.put(false, f.actor, key)).status).toBe(409);
  const cancel = crypto.randomUUID();
  expect((await f.put(false, f.actor, cancel)).data).toEqual({ count: 1 });
  expect((await f.put(false, f.other)).data).toEqual({ count: 0 });
  expect((await f.put(true, f.actor, key)).data).toEqual({ count: 0 });
  expect((await f.get()).data).toEqual({ count: 0 });
  expect((await f.put(true)).data).toEqual({ count: 1 });
  expect((await f.put(true, f.other)).data).toEqual({ count: 2 });
  expect((await f.put(false, f.actor, cancel)).data).toEqual({ count: 2 });
  expect((await f.put(false, f.other)).data).toEqual({ count: 1 });
  expect((await f.get(f.other, url.replace('/1/', '/2/'))).data).toEqual({ count: 0 });
  expect((await f.put(true, f.actor, crypto.randomUUID(), url.replace('whole', 'a_page'))).data).toEqual({ count: 1 });
  expect((await f.get()).data).toEqual({ count: 1 });
  expect((await f.get()).headers.get('Cache-Control')).toContain('no-store');
  expect((await f.put('true')).status).toBe(422);
  expect((await f.put(true, f.actor, '', url)).status).toBe(422);
  expect((await f.get(f.actor, url.replace('whole', 'missing'))).status).toBe(404);
  expect((await f.put(true, f.actor, crypto.randomUUID(), url.replace('/1/', '/3/'))).status).toBe(404);
  f.sqlite.exec("DELETE FROM diagrams WHERE id='d_one'");
  expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_votes').get()?.n).toBe(0);
});

test('session and current team permissions apply to reads, changes and cached requests', async () => {
  const f = await fixture();
  const k = crypto.randomUUID();
  expect((await f.app.request(url)).status).toBe(401);
  expect((await f.app.request(url, { headers: { 'X-API-Key': issueApiKey(f.sqlite, f.owner) } })).status).toBe(403);
  expect((await f.put(true, f.other, k)).status).toBe(200);
  f.sqlite.exec("UPDATE diagram_members SET role='viewer'");
  expect((await f.get(f.other)).data).toEqual({ count: 1 });
  expect((await f.put(true, f.other, k)).status).toBe(403);
  expect((await f.put(false, f.other)).status).toBe(403);
  f.sqlite.exec('DELETE FROM diagram_members');
  expect((await f.get(f.other)).status).toBe(404);
  expect((await f.put(true, f.other, k)).status).toBe(404);
  f.sqlite.exec("UPDATE diagrams SET archived_at=datetime('now')");
  expect((await f.get()).status).toBe(404);
  expect((await f.put(true)).status).toBe(404);
});

test('no personal voting or access with diagrams off; project archive makes voting read only', async () => {
  const off = await fixture(false);
  expect((await off.get()).status).toBe(404);
  const f = await fixture();
  f.sqlite.exec("UPDATE diagram_spaces SET kind='personal'");
  expect((await f.get()).status).toBe(404);
  expect((await f.put(true)).status).toBe(404);
  f.sqlite.exec("UPDATE diagram_spaces SET kind='project',owner_id=NULL,project_id=(SELECT id FROM projects WHERE project_key='TASK')");
  expect((await f.put(true)).data).toEqual({ count: 1 });
  f.sqlite.exec("UPDATE projects SET archived=1 WHERE project_key='TASK'");
  expect((await f.put(false)).status).toBe(403);
  expect((await f.get()).data).toEqual({ count: 1 });
});
