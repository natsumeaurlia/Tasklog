import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as workRoute from '../../routes/api/dashboard/work.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// A computed path keeps the root type check out of the client code, which has its own tsconfig with the DOM types.
const dashboardModulePath = '../../src/views/dashboard.ts';
const apiModulePath = '../../src/api.ts';
const DATA = {
  projects: ['ALPHA', 'BETA'].map((key) => ({ project_key: key, name: key })),
  myIssues: ['ALPHA-1', 'BETA-1'].map((key) => ({ issue_key: key, summary: key })),
  activities: [],
};
const realFetch = globalThis.fetch;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function openDashboard(initial: typeof DATA & { myIssuesHasMore?: boolean } = DATA) {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, localStorage: { getItem: () => null, setItem() {} } });
  const waiting: (() => void)[] = [];
  globalThis.fetch = ((path: string) =>
    path === '/api/dashboard/work'
      ? Promise.resolve(Response.json({ issues: [] }))
      : new Promise((resolve) => waiting.push(() => resolve(Response.json(initial))))) as unknown as typeof fetch;
  const land = async () => (waiting.shift()!(), await tick());
  const main = window.document.querySelector('main')!;
  (await import(dashboardModulePath)).renderDashboard(main);
  await land();
  const field = (name: string) => main.querySelector(`#dash-${name}-search-in`)!;
  const press = (name: string) => main.querySelector(`#dash-${name}-search-toggle`)!.click();
  const type = (name: string) => {
    field(name).value = 'alpha';
    field(name).setSelectionRange(2, 4);
    field(name).dispatchEvent(new window.Event('input'));
  };
  const assertTypingIn = (name: string) => {
    assert.equal(window.document.activeElement, field(name));
    assert.deepEqual([field(name).value, field(name).selectionStart, field(name).selectionEnd], ['alpha', 2, 4]);
  };
  return { window, main, waiting, land, field, press, type, assertTypingIn };
}

afterEach(async () => {
  globalThis.fetch = realFetch;
  (await import(apiModulePath)).state.projects = [];
  for (const name of ['window', 'document', 'localStorage']) Reflect.deleteProperty(globalThis, name);
});

describe('the dashboard filters', () => {
  it('ignores the old more button as soon as the filter changes', async () => {
    const { main, waiting, land } = await openDashboard({ ...DATA, myIssuesHasMore: true });
    const more = main.querySelector('[data-more-issues]')!;
    main.querySelector('[data-my="created"]')!.click();
    more.click();
    assert.equal(waiting.length, 1);
    await land();
  });

  it('replaces the displayed rows with the current larger range, including a recently updated issue', async () => {
    const { main } = await openDashboard({ ...DATA, myIssuesHasMore: true });
    let request = '';
    globalThis.fetch = ((path: string) => {
      request = path;
      return Promise.resolve(Response.json({ myIssues: [{ issue_key: 'ONE-51', summary: 'moved' }, ...DATA.myIssues] }));
    }) as unknown as typeof fetch;
    main.querySelector('[data-more-issues]')!.click();
    await tick();
    const keys = [...main.querySelectorAll('#dash-myissues-body tbody tr')].map((row) => row.querySelector('a')!.textContent);
    assert.deepEqual(keys, ['ONE-51', 'ALPHA-1', 'BETA-1']);
    assert.equal(new URL(request, 'http://localhost').searchParams.get('limit'), '52');
  });

  it('searches beyond the first page in place and ignores an answer after the filter closes', async () => {
    const { main, press, field, type, assertTypingIn } = await openDashboard({ ...DATA, myIssuesHasMore: true });
    const requests: URLSearchParams[] = [];
    const pending = Promise.withResolvers<Response>();
    const sent = Promise.withResolvers<void>();
    globalThis.fetch = ((path: string) => {
      requests.push(new URL(path, 'http://localhost').searchParams);
      sent.resolve();
      return pending.promise;
    }) as unknown as typeof fetch;
    press('my');
    const input = field('my');
    type('my');
    await sent.promise;
    assert.equal(requests[0].get('q'), 'alpha');
    assert.equal(requests[0].get('tz'), String(new Date().getTimezoneOffset()));
    assert.equal(field('my'), input);
    assertTypingIn('my');
    press('my');
    pending.resolve(Response.json({ myIssues: [{ issue_key: 'ALPHA-51', summary: 'found' }] }));
    await tick();
    const body = main.querySelector('#dash-myissues-body tbody')!;
    assert.doesNotMatch(body.textContent, /ALPHA-51/);
    assert.match(body.textContent, /BETA-1/);
  });

  it('restores completed work to the todo tab without changing the shared ball holder', async () => {
    const { DB, sqlite } = createMemoryDb();
    sqlite.exec(`
      INSERT INTO users(id,user_id,email,name,password_hash,role) VALUES (1,'admin','a@example.invalid','A','h','admin');
      INSERT INTO projects(id,project_key,name) VALUES (1,'ONE','One');
      INSERT INTO statuses(id,project_id,name,is_closed) VALUES (1,1,'Closed',1);
      INSERT INTO issues(id,project_id,key_id,issue_key,summary,status_id) VALUES
        (1,1,1,'ONE-1','released',NULL), (2,1,2,'ONE-2','mine',NULL), (3,1,3,'ONE-3','closed',1), (4,1,4,'ONE-4','pinned',NULL);
      INSERT INTO issue_ball_holders(issue_id,user_id) SELECT id,1 FROM issues;
      UPDATE personal_work SET completed=1, pinned=(issue_id=4);
    `);
    const app = createRouteApp({ DB } as unknown as Env, { '/api/dashboard/work': workRoute });
    const key = issueApiKey(sqlite, 1);
    const { window, main } = await openDashboard();
    const root = main.querySelector('#personal-work')!;
    globalThis.fetch = ((path: string, init?: RequestInit) =>
      app.fetch(
        new Request('http://localhost:8787' + path, { ...init, headers: { 'X-API-Key': key, 'Content-Type': 'application/json' } })
      )) as unknown as typeof fetch;
    root.dispatchEvent(new window.CustomEvent('workchange', { detail: {} }));
    await tick();
    // Another screen clears the ball while this one is still showing the old state.
    sqlite.exec('UPDATE issue_ball_holders SET user_id=NULL WHERE issue_id=1');
    for (const id of [1, 2, 3, 4]) {
      root.querySelector('[data-tab="done"]')!.click();
      root.querySelector(`[data-work-id="${id}"] [data-complete]`)!.click();
      await tick();
      assert.equal(root.querySelector('[data-tab="todo"]')!.getAttribute('aria-pressed'), 'true');
      assert.ok(root.querySelector(`[data-work-id="${id}"]`));
    }
    assert.deepEqual(
      sqlite
        .prepare('SELECT pinned FROM personal_work WHERE completed=0 ORDER BY issue_id')
        .all()
        .map((r) => r.pinned),
      [1, 0, 1, 1]
    );
    assert.equal(sqlite.prepare('SELECT user_id FROM issue_ball_holders WHERE issue_id=1').get()?.user_id, null);
  });

  it('open with the focus and filter the list in place, without reloading the dashboard', async () => {
    const { main, waiting, field, press, type, assertTypingIn } = await openDashboard();
    for (const [name, rows] of Object.entries({ proj: '.project-list-row', my: '#dash-myissues-body tbody tr' })) {
      press(name);
      const input = field(name);
      type(name);
      assert.equal(field(name), input);
      assertTypingIn(name);
      assert.equal(waiting.length, 0);
      assert.equal(main.querySelectorAll(rows).length, 1);
      assert.match(main.querySelector(rows)!.textContent, /ALPHA/);
    }
  });

  it('keep the focus and the caret in the field when a reload lands while typing', async () => {
    const { main, land, press, type, assertTypingIn } = await openDashboard();
    press('proj');
    main.querySelector('[data-my="created"]')!.click();
    type('proj');
    await land();
    assertTypingIn('proj');
  });

  it('close hidden and out of focus, with the whole list back and nothing typed left', async () => {
    const { main, field, press, type } = await openDashboard();
    press('proj');
    type('proj');
    press('proj');
    assert.ok(field('proj').closest('[hidden]'));
    assert.notEqual(main.ownerDocument.activeElement, field('proj'));
    assert.equal(main.querySelectorAll('.project-list-row').length, 2);
    press('proj');
    assert.equal(field('proj').closest('[hidden]'), null);
    assert.equal(field('proj').value, '');
  });
});

it('keeps diagram labels as text in the activity feed without expanding their URLs or loading previews', async () => {
  const { renderActivityList } = await import(dashboardModulePath);
  const comment = '[アプリ <構成>](/diagrams/d_flow?view=embed)\n\n[資料](/documents/doc_a)';
  const html = renderActivityList([{ type: 3, created_at: '2026-03-15 12:00:00', content: { comment } }]);
  assert.match(html, /図「アプリ &lt;構成&gt;」/);
  assert.ok(html.includes('[資料](/documents/doc_a)'));
  assert.ok(!html.includes('/diagrams/d_flow'));
});
