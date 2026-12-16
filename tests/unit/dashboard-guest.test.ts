import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// A computed path keeps the root type check out of the client code, which has its own tsconfig with the DOM types.
const dashboardModulePath = '../../src/views/dashboard.ts';
const apiModulePath = '../../src/api.ts';
const DATA = {
  projects: [{ project_key: 'ALPHA', name: 'ALPHA' }],
  myIssues: [{ issue_key: 'ALPHA-1', summary: 'ALPHA-1' }],
  activities: [],
};
const realFetch = globalThis.fetch;

async function openDashboard(role: string) {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, localStorage: { getItem: () => null, setItem() {} } });
  (await import(apiModulePath)).state.user = { id: 1, role };
  globalThis.fetch = (async (url: string) =>
    Response.json(url === '/api/dashboard/work' ? { issues: [] } : DATA)) as unknown as typeof fetch;
  const main = window.document.querySelector('main')!;
  await (await import(dashboardModulePath)).renderDashboard(main);
  return main;
}

afterEach(async () => {
  globalThis.fetch = realFetch;
  const { state } = await import(apiModulePath);
  state.user = null;
  state.projects = [];
  for (const name of ['window', 'document', 'localStorage']) Reflect.deleteProperty(globalThis, name);
});

describe('the dashboard', () => {
  it('renders for a guest, who gets no add-project button', async () => {
    const main = await openDashboard('guest');
    assert.equal(main.querySelector('#dash-add-proj'), null);
    assert.match(main.textContent, /ALPHA/);
    assert.match(main.textContent, /ALPHA-1/);
  });

  it('shows the add-project button to a non-guest', async () => {
    const main = await openDashboard('admin');
    assert.ok(main.querySelector('#dash-add-proj'));
  });
});
