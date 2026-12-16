import { it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const viewPath = '../../src/views/connector.ts';
const { renderConnector } = await import(viewPath);

it('keeps the consent query on the grants endpoint and leaves duplicate keys for server validation', async () => {
  const { window } = new JSDOM('<main></main>');
  const calls: string[] = [];
  const redirected = Promise.withResolvers<string>();
  const browser = {
    location: { search: '?state=a/b%2Bc%26d&scope=tasks:read', replace: redirected.resolve },
    FormData: window.FormData,
    fetch: async (path: string, init: RequestInit) => {
      calls.push(`${init.method} ${path}`);
      if (init.method === 'POST') return Response.json({ redirect: '/done' });
      if (path.includes('&state=')) return Response.json({ error: 'Invalid request' }, { status: 400 });
      return Response.json({ client: 'Example', account: 'Demo', scope: [], projects: [] });
    },
  };
  const saved = Object.fromEntries(Object.keys(browser).map((key) => [key, Reflect.get(globalThis, key)]));
  Object.assign(globalThis, browser);
  try {
    const root = window.document.querySelector('main')!;
    await renderConnector(root, () => true);
    browser.location.search += '&state=second';
    root.querySelector('button#deny')!.click();
    assert.equal(await redirected.promise, '/done');

    await renderConnector(root, () => true);
    assert.equal(root.querySelector('form'), null);
    const path = '/api/connector/grants?state=a%2Fb%2Bc%26d&scope=tasks%3Aread';
    assert.deepEqual(calls, [`GET ${path}`, `POST ${path}`, `GET ${path}&state=second`]);
  } finally {
    Object.assign(globalThis, saved);
    window.close();
  }
});
