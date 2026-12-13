import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// Computed path keeps the root type check out of client modules, which have their own tsconfig with DOM types.
const issueDetailModulePath = '../../src/views/issue-detail.ts';
const apiModulePath = '../../src/api.ts';
const { renderIssueDetail } = await import(issueDetailModulePath);

describe('the issue detail view', () => {
  it('shows hours stored as text as text', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    sqlite
      .prepare("UPDATE issues SET estimated_hours = ?, actual_hours = ? WHERE issue_key = 'TASK-1'")
      .run('<b class="estimated">8</b>', '<b class="actual">2</b>');
    const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
    const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });

    const { window } = new JSDOM('<main></main>');
    const fetch = globalThis.fetch;
    const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
    Object.assign(globalThis, { window, document: window.document });
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    globalThis.fetch = (async (url: string) => Response.json(url === '/api/issues/TASK-1' ? data : { share: null })) as typeof fetch;
    try {
      const main = window.document.querySelector('main')!;
      await renderIssueDetail(main, 'TASK-1');
      assert.ok(main.textContent!.includes('<b class="estimated">8</b> h'));
      assert.ok(main.textContent!.includes('<b class="actual">2</b> h'));
      assert.equal(main.querySelectorAll('b.estimated, b.actual').length, 0);
    } finally {
      globalThis.fetch = fetch;
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');
      if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
      else Reflect.deleteProperty(DOMPurify, 'sanitize');
    }
  });

  it('leaves the comment form status unset when the issue has no status', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    sqlite.prepare("UPDATE issues SET status_id = NULL WHERE issue_key = 'TASK-1'").run();
    const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
    const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });
    assert.equal(data.issue.status_id, null);

    const { window } = new JSDOM('<main></main>');
    const fetch = globalThis.fetch;
    const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
    const { state } = await import(apiModulePath);
    Object.assign(globalThis, { window, document: window.document });
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    state.projectMeta = {
      project: {},
      statuses: [
        { id: 1, name: '未対応' },
        { id: 2, name: '処理中' },
      ],
      members: [],
      milestones: [],
      customFields: [],
    };
    globalThis.fetch = (async (url: string) => Response.json(url === '/api/issues/TASK-1' ? data : { share: null })) as typeof fetch;
    try {
      const main = window.document.querySelector('main')!;
      await renderIssueDetail(main, 'TASK-1');
      const status = main.querySelector('select[name="status_id"]')!;
      assert.equal(status.value, '');
      assert.equal(status.selectedOptions[0].textContent, '未設定');
    } finally {
      globalThis.fetch = fetch;
      state.projectMeta = null;
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');
      if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
      else Reflect.deleteProperty(DOMPurify, 'sanitize');
    }
  });
});
