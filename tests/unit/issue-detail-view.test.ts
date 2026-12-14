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

  it('keeps a non-member ball holder selected in the comment form', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const issue = sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'TASK-1'").get() as { id: number };
    const holder = sqlite.prepare("SELECT id, name FROM users WHERE user_id = 'admin'").get() as { id: number; name: string };
    sqlite.prepare('INSERT OR REPLACE INTO issue_ball_holders (issue_id, user_id) VALUES (?, ?)').run(issue.id, holder.id);
    const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
    const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });
    assert.equal(data.issue.ball_holder_id, holder.id);

    const { window } = new JSDOM('<main></main>');
    const fetch = globalThis.fetch;
    const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
    const { state } = await import(apiModulePath);
    Object.assign(globalThis, { window, document: window.document });
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    // The ball holder is not a project member, so meta.members does not contain them.
    state.projectMeta = { project: {}, statuses: [{ id: data.issue.status_id, name: '未対応' }], members: [], milestones: [], customFields: [] };
    globalThis.fetch = (async (url: string) => Response.json(url === '/api/issues/TASK-1' ? data : { share: null })) as typeof fetch;
    try {
      const main = window.document.querySelector('main')!;
      await renderIssueDetail(main, 'TASK-1');
      const ball = main.querySelector('select[name="ball_holder_id"]')!;
      assert.equal(ball.value, String(holder.id));
      assert.equal(ball.selectedOptions[0].textContent, holder.name);
    } finally {
      globalThis.fetch = fetch;
      state.projectMeta = null;
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');
      if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
      else Reflect.deleteProperty(DOMPurify, 'sanitize');
    }
  });

  it('omits an untouched ball holder from the comment payload but sends an explicit change', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const issue = sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'TASK-1'").get() as { id: number };
    const holder = sqlite.prepare("SELECT id, name FROM users WHERE user_id = 'admin'").get() as { id: number; name: string };
    const other = sqlite.prepare("SELECT id, name FROM users WHERE user_id = 'sato'").get() as { id: number; name: string };
    sqlite.prepare('INSERT OR REPLACE INTO issue_ball_holders (issue_id, user_id) VALUES (?, ?)').run(issue.id, holder.id);
    const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
    const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });

    const { window } = new JSDOM('<main></main>');
    const fetch = globalThis.fetch;
    const formData = Reflect.get(globalThis, 'FormData');
    const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
    const { state } = await import(apiModulePath);
    Object.assign(globalThis, { window, document: window.document, FormData: window.FormData });
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    state.projectMeta = {
      project: {},
      statuses: [{ id: data.issue.status_id, name: '未対応' }],
      members: [other],
      milestones: [],
      customFields: [],
    };
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json({});
      }
      return Response.json(url === '/api/issues/TASK-1' ? data : { share: null });
    }) as typeof fetch;
    const tick = () => new Promise((r) => setTimeout(r, 10));
    const waitForBodies = async (count: number) => {
      for (let attempt = 0; attempt < 100 && bodies.length < count; attempt++) await tick();
      assert.equal(bodies.length, count);
      await tick();
      await tick();
    };
    try {
      const main = window.document.querySelector('main')!;
      await renderIssueDetail(main, 'TASK-1');
      const submit = (ballHolderId?: string) => {
        const form = main.querySelector('#detail-comment-form')!;
        (form.querySelector('#comment-ta') as unknown as { value: string }).value = 'hello';
        if (ballHolderId !== undefined)
          (form.querySelector('select[name="ball_holder_id"]') as unknown as { value: string }).value = ballHolderId;
        form.dispatchEvent(new window.Event('submit', { cancelable: true }));
      };

      // Body-only post: the displayed holder is sent nowhere, so a handoff made
      // after this screen loaded is not undone by the stale value.
      submit();
      await waitForBodies(1);
      assert.equal(bodies[0].content, 'hello');
      assert.ok(!('ball_holder_id' in bodies[0]));

      // Explicitly picking another holder is still sent as a reassignment.
      submit(String(other.id));
      await waitForBodies(2);
      assert.equal(bodies[1].ball_holder_id, other.id);

      // Explicitly clearing the holder is still sent as null.
      submit('');
      await waitForBodies(3);
      assert.equal(bodies[2].ball_holder_id, null);
    } finally {
      globalThis.fetch = fetch;
      Reflect.set(globalThis, 'FormData', formData);
      state.projectMeta = null;
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');
      if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
      else Reflect.deleteProperty(DOMPurify, 'sanitize');
    }
  });
});
