import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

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

async function openDashboard() {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, localStorage: { getItem: () => null, setItem() {} } });
  const waiting: (() => void)[] = [];
  globalThis.fetch = ((path: string) =>
    path === '/api/dashboard/work'
      ? Promise.resolve(Response.json({ issues: [] }))
      : new Promise((resolve) => waiting.push(() => resolve(Response.json(DATA))))) as unknown as typeof fetch;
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
  return { main, waiting, land, field, press, type, assertTypingIn };
}

afterEach(async () => {
  globalThis.fetch = realFetch;
  (await import(apiModulePath)).state.projects = [];
  for (const name of ['window', 'document', 'localStorage']) Reflect.deleteProperty(globalThis, name);
});

describe('the dashboard filters', () => {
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
