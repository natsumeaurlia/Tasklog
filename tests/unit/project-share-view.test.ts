import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import * as logoutRoute from '../../routes/api/auth/logout.ts';
import * as shareLinkRoute from '../../routes/api/auth/share-link.ts';
import * as sharesRoute from '../../routes/api/projects/[key]/shares/index.ts';
import { parseTopLevelBlocks } from '../helpers/css-rules.ts';
import { createMemoryBucket, seededApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp, loadApiRoutes } from '../helpers/route-app.ts';

// Computed path keeps the root type check out of client modules, which have their own tsconfig with DOM types.
const entryModulePath = '../../src/views/public-project-share.ts';
const apiModulePath = '../../src/api.ts';
const appModulePath = '../../src/app.ts';
const viewsPath = '../../src/views';
const ORIGIN = 'http://localhost:8787';

// Every control that calls a route a link may not call, or opens a page a link may not open.
const HIDDEN = [
  '#watch-issue-btn',
  '[data-cl-add]',
  '[data-cl-item-form]',
  '[data-cl-rename]',
  '[data-cl-del]',
  '[data-cl-item-edit]',
  '[data-cl-item-del]',
  '#mute-issue-btn',
  '#share-issue-btn',
  '#save-filter-btn',
  '#files-uploader-me',
  '#f-assignee-me',
  '#b-assignee-me',
  '#g-assignee-me',
  '.ball-pass-btn',
  '.star-btn',
  "[data-issues-action='toggle-bulk']",
  "[data-issues-action='batch-create']",
  "[data-issues-action='more']",
  '#ai-summarize-issue-btn',
  "a[href*='/settings?tab=']",
  "a.btn-pill[href*='/edit/']",
  "a[href*='/add?parentId=']",
  '#sticky-comment-dock',
  '#inline-edit-desc-btn',
  '#quote-desc-btn',
  '#issue-more-btn',
  '#slide-comment-form',
  '#wiki-edit-btn',
  '#wiki-more-btn',
  '#wiki-new-btn',
  '#doc-edit-btn',
  '#doc-add-sub-btn',
  '#doc-del-btn',
  '#doc-empty-create',
  '#doc-new-root',
  '#file-new-folder',
  '#file-upload-input',
  '[data-cm-quote]',
  '[data-cm-internal]',
  '[data-cm-del]',
  '[data-del-rel]',
  '#detail-upload-input',
  '[data-del-att]',
  "a.btn-circle[href*='/edit/']",
  '[data-quick-add-st]',
  "a[href$='/add']",
  '#wiki-attach-input',
  '.file-act-rename',
  '.file-act-delete',
  '.doc-tree-add-btn',
];
// Calls that write, per view a link opens. A change here means a control to check for `data-needs`.
// The two of the file share links in `files` are drawn for members only (`canShare`).
const WRITES = { issues: 6, 'issue-detail': 16, board: 2, gantt: 1, wiki: 4, files: 6, documents: 3, 'project-home': 0 };

describe('the project share entry', () => {
  it('tells a signed-in visitor outside the project why it cannot open, and opens the link after signing them out', async () => {
    const { env, sqlite } = await seededEnv({ APP_URL: ORIGIN });
    const app = createRouteApp(env, {
      '/api/auth/logout': logoutRoute,
      '/api/auth/share-link': shareLinkRoute,
      '/api/projects/:key/shares': sharesRoute,
    });
    const made = await app.request('/api/projects/TASK/shares', {
      method: 'POST',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') },
      body: {},
    });
    sqlite.prepare('DELETE FROM project_members WHERE user_id = ?').run(userIdOf(sqlite, 'suzuki'));
    // The browser's cookie jar, holding only the session cookie the logout answer clears.
    let cookie = sessionCookieFor(sqlite, userIdOf(sqlite, 'suzuki'));
    const calls: string[] = [];
    const { window } = new JSDOM('<main></main>');
    const fetch = globalThis.fetch;
    Object.assign(globalThis, { window, document: window.document });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      const res = await app.request(url, { method: init.method, headers: { Cookie: cookie, Origin: ORIGIN }, body });
      if (res.headers.getSetCookie().some((c) => c.startsWith('tasklog_session=;'))) cookie = '';
      return Response.json(res.data, { status: res.status });
    }) as typeof fetch;
    try {
      const { renderProjectShareEntry } = await import(entryModulePath);
      const main = window.document.querySelector('main')!;
      const { promise: opened, resolve } = Promise.withResolvers<string>();
      await renderProjectShareEntry(main, made.data.token, async (key: string) => resolve(key));
      assert.match(main.textContent, /ログイン中のアカウントはこのプロジェクトに参加していません/);
      main.querySelector('button')!.click();
      assert.equal(await opened, 'TASK');
      assert.deepEqual(calls, ['POST /api/auth/share-link', 'POST /api/auth/logout', 'POST /api/auth/share-link']);
    } finally {
      globalThis.fetch = fetch;
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');
    }
  });

  it('hides every write control from a link, and shows it the status inert', async () => {
    const { env, sqlite } = await seededEnv({ STORAGE: createMemoryBucket(), APP_URL: ORIGIN });
    const app = createRouteApp(env, await loadApiRoutes());
    const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
    const call = (method: string, url: string, body?: unknown) => app.request(url, { method, headers: admin, body });
    const issueId = (await call('GET', '/api/issues/TASK-1')).data.issue.id;
    const list = (await call('POST', '/api/issues/TASK-1/checklists', { title: 'Tasks' })).data.checklist;
    await call('POST', `/api/issues/TASK-1/checklists/${list.id}/items`, { content: 'Task' });
    await call('POST', '/api/issues/TASK-1/comments', { content: 'a comment' });
    await call('POST', '/api/issues/TASK-1/relations', { related_issue_key: 'TASK-2' });
    await call('POST', '/api/projects/TASK/files/upload', { filename: 'a.txt', content_base64: 'eA==', issue_id: issueId });
    await call('POST', '/api/projects/TASK/wikis', { name: 'Home', content: 'home' });
    const doc = (await call('POST', '/api/projects/TASK/documents', { title: 'a page' })).data.document.id;

    const { window } = new JSDOM('<div id="subheader-left"></div><div id="subheader-right"></div><main></main>', { url: ORIGIN });
    const globals = {
      window,
      document: window.document,
      location: window.location,
      history: window.history,
      localStorage: window.localStorage,
    };
    const shims = { MutationObserver: window.MutationObserver, CSS: { escape: (v: string) => v }, fetch: globalThis.fetch };
    const saved = Object.keys({ ...globals, ...shims }).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
    Object.assign(globalThis, globals, shims);
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const res = await call(init.method ?? 'GET', url, typeof init.body === 'string' ? JSON.parse(init.body) : init.body);
      return Response.json(res.data, { status: res.status });
    }) as typeof fetch;
    const { state, api } = await import(apiModulePath);
    const savedState = { ...state };
    try {
      state.user = (await api('/api/bootstrap')).user;
      const main = window.document.querySelector('main')!;
      const seen = new Set<string>();
      const wrong: string[] = [];
      const check = (view: string) => {
        for (const selector of HIDDEN) {
          for (const el of window.document.querySelectorAll(selector)) {
            seen.add(selector);
            if (!el.closest("[data-needs='member']")) wrong.push(`${view} ${selector}`);
          }
        }
      };
      const render = async (view: string, fn: string, key: string, url: string) => {
        window.history.replaceState(null, '', url);
        state.projectMeta = await api(`/api/projects/${key.split('-')[0]}`);
        await (await import(`${viewsPath}/${view}.ts`))[fn](main, key);
        check(view);
      };
      await render('issue-detail', 'renderIssueDetail', 'TASK-1', '/view/TASK-1');
      assert.equal(main.querySelector('#inline-status-btn')!.hasAttribute('disabled'), false);
      Object.defineProperty(window, 'scrollY', { value: 200, configurable: true });
      window.dispatchEvent(new window.Event('scroll'));
      check('issue-detail scrolled');
      await render('issues', 'renderIssuesList', 'TASK', '/projects/TASK/issues');
      main.querySelector('tr[data-row-key]')!.click();
      for (let i = 0; i < 100 && !main.querySelector('#slide-status-sel'); i++) await Bun.sleep(5);
      check('issues slide');
      await render('board', 'renderBoard', 'TASK', '/projects/TASK/board');
      await render('gantt', 'renderGantt', 'TASK', '/projects/TASK/gantt');
      await render('wiki', 'renderWiki', 'TASK', '/projects/TASK/wiki?page=Home');
      await render('files', 'renderFiles', 'TASK', '/projects/TASK/files');
      await render('documents', 'renderDocuments', 'TASK', `/projects/TASK/docs?doc=${doc}`);
      await render('documents', 'renderDocuments', 'WEB', '/projects/WEB/docs');
      await render('project-home', 'renderProjectHome', 'TASK', '/projects/TASK');
      assert.deepEqual(wrong, []);
      assert.deepEqual(
        HIDDEN.filter((selector) => !seen.has(selector)),
        [],
        'every listed control was drawn'
      );

      state.user = { ...state.user, link: { id: 1, project_id: 1, project_key: 'TASK' } };
      await render('board', 'renderBoard', 'TASK', '/projects/TASK/board');
      assert.deepEqual(
        [...new Set([...main.querySelectorAll('.board-card[data-issue-key]')].map((c) => c.getAttribute('draggable')))],
        ['false']
      );
      await render('issue-detail', 'renderIssueDetail', 'TASK-1', '/view/TASK-1');
      assert.equal(main.querySelector('[data-cm-internal]'), null);
      assert.equal(main.querySelector('[data-cl-check]')!.hasAttribute('disabled'), true);
      const status = main.querySelector('#inline-status-btn')!;
      assert.deepEqual([status.hasAttribute('disabled'), status.hasAttribute('title')], [true, false]);
      assert.match(String(status.getAttribute('style')), /cursor:default;/);
      await render('issues', 'renderIssuesList', 'TASK', '/projects/TASK/issues');
      main.querySelector('tr[data-row-key]')!.click();
      for (let i = 0; i < 100 && !main.querySelector('#slide-status-sel'); i++) await Bun.sleep(5);
      assert.equal(main.querySelector('#slide-status-sel')!.hasAttribute('disabled'), true);
      await render('wiki', 'renderWiki', 'TASK', '/projects/TASK/wiki?page=Nowhere');
      assert.deepEqual([!!main.querySelector('#wiki-edit-form'), !!main.querySelector('#wiki-edit-btn')], [false, true]);
    } finally {
      Object.assign(state, savedState);
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
      else Reflect.deleteProperty(DOMPurify, 'sanitize');
    }

    const rules = parseTopLevelBlocks(readFileSync(`${import.meta.dirname}/../../src/css/tasklog.css`, 'utf8'));
    const hidden = rules.find((r) => r.body.includes('display: none !important') && r.header.includes('[data-needs='))!;
    assert.ok(
      hidden.header
        .split(',')
        .map((s) => s.trim())
        .includes("body[data-share-link] [data-needs='member']")
    );
    for (const [view, count] of Object.entries(WRITES)) {
      const source = readFileSync(`${import.meta.dirname}/../../src/views/${view}.ts`, 'utf8');
      assert.equal(
        source.match(/method: '(POST|PATCH|PUT|DELETE)'/g)?.length ?? 0,
        count,
        `${view}: mark any new write control with data-needs`
      );
    }
  });

  it('searches from the shared project header and palette with the same read-only scope as the issue list', async () => {
    const { env, sqlite } = await seededEnv({ APP_URL: ORIGIN });
    const app = createRouteApp(env, await loadApiRoutes());
    const made = await app.request('/api/projects/TASK/shares', {
      method: 'POST',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') },
      body: {},
    });
    const opened = await app.request('/api/auth/share-link', {
      method: 'POST',
      headers: { Origin: ORIGIN },
      body: { token: made.data.token },
    });
    const headers = { Cookie: String(opened.headers.get('Set-Cookie')).split(';')[0], Origin: ORIGIN };
    const { window } = new JSDOM('<div id="app"></div><div id="toast-root"></div>', { url: ORIGIN + '/projects/TASK/issues' });
    const { document, history, location, HTMLDialogElement, CustomEvent, CSS } = window;
    const globals = { window, document, history, location, HTMLDialogElement, CustomEvent, CSS, fetch: globalThis.fetch };
    const saved = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    Object.assign(globalThis, globals);
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new window.Event('close'));
    };
    window.HTMLElement.prototype.scrollIntoView = () => {};
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      const res = await app.request(url, { method: 'GET', headers });
      return Response.json(res.data, { status: res.status });
    }) as typeof fetch;
    const { state } = await import(apiModulePath);
    const savedState = { ...state };
    const waitFor = async (selector: string) => {
      for (let i = 0; i < 200 && !document.querySelector(selector); i++) await Bun.sleep(5);
      const el = document.querySelector(selector);
      assert.ok(el, selector);
      return el;
    };
    const key = (key: string, ctrlKey = false) =>
      document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key, ctrlKey, bubbles: true }));
    try {
      await import(`${appModulePath}?shared-search`);
      await waitFor('#f-assignee + .ss');
      assert.deepEqual(state.projectMeta.members, []);
      assert.ok(document.querySelector(`#f-assignee option[value="${userIdOf(sqlite, 'sato')}"]`));
      key('/');
      assert.equal(document.activeElement!.id, 'global-search-input');
      key('k', true);
      const input = await waitFor('#cmd-palette-input');
      assert.doesNotMatch(document.querySelector('dialog')!.textContent, /課題を追加|プロジェクト横断/);
      input.value = 'TASK-1';
      input.dispatchEvent(new window.Event('input'));
      assert.equal((await waitFor('.cmd-palette-key')).textContent, 'TASK-1');
      input.value = '検索 & +';
      input.dispatchEvent(new window.Event('input'));
      key('Enter');
      assert.equal(location.pathname, '/projects/TASK/issues');
      assert.equal(new URLSearchParams(location.search).get('keyword'), '検索 & +');
      assert.equal(new URLSearchParams(location.search).get('statusId'), '');
      await waitFor('.data-table .empty-state');
      assert.ok(!calls.some((path) => path.startsWith('/api/search')));
    } finally {
      Object.assign(state, savedState);
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      window.close();
    }
  });

  it('marks the page for a link reader only, each time the app starts', async () => {
    const { window } = new JSDOM('<div id="app"></div>', { url: ORIGIN });
    const globals = { window, document: window.document, location: window.location, history: window.history, fetch: globalThis.fetch };
    const saved = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    Object.assign(globalThis, globals);
    const { state } = await import(apiModulePath);
    const savedState = { ...state };
    const marked: boolean[] = [];
    try {
      const link = { id: 1, project_id: 1, project_key: 'TASK' };
      // A link first, so that a mark left on the page, or one put on every guest, shows on those who sign in after it.
      for (const user of [
        { id: 0, role: 'guest', link },
        { id: 3, role: 'guest' },
        { id: 2, role: 'member' },
      ]) {
        // A link starts as it does for real, on its project. For the others the forced two-step screen is the shortest
        // start, and it ends once enrolment answers 404.
        globalThis.fetch = (async (url: string) =>
          url === '/api/bootstrap'
            ? Response.json({ user, mfaSetupRequired: !user.link })
            : new Response(null, { status: 404 })) as typeof fetch;
        window.document.getElementById('app')!.replaceChildren();
        window.history.replaceState(null, '', '/');
        // A query makes each import a new instance of the entry module, so each one starts the app again.
        await import(`${appModulePath}?${user.id}`);
        const started = () =>
          user.link
            ? window.location.pathname === '/projects/TASK'
            : window.document.querySelector('#forced-mfa-enrolment')?.childElementCount;
        for (let i = 0; i < 200 && !started(); i++) await Bun.sleep(5);
        assert.ok(started(), 'the app started');
        marked.push(window.document.body.hasAttribute('data-share-link'));
      }
    } finally {
      Object.assign(state, savedState);
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
    assert.deepEqual(marked, [true, false, false]);
  });

  it('tells the person when deleting a link or reloading the list fails, and shows no new URL after a sign-out', async () => {
    const { env, sqlite } = await seededEnv({ APP_URL: ORIGIN });
    const app = createRouteApp(env, await loadApiRoutes());
    const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
    for (let i = 0; i < 2; i++) await app.request('/api/projects/TASK/shares', { method: 'POST', headers: admin, body: {} });
    const { window } = new JSDOM('<main></main><div id="toast-root"></div>', { url: ORIGIN });
    const failing = new Set<string>();
    let held = Promise.resolve();
    const globals = { window, document: window.document, location: window.location, confirm: () => true, fetch: globalThis.fetch };
    const saved = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    Object.assign(globalThis, globals);
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      if (failing.has(method)) return Response.json({ error: { message: `${method} failed` } }, { status: 500 });
      if (method === 'POST') await held;
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      const res = await app.request(url, { method, headers: admin, body });
      return Response.json(res.data, { status: res.status });
    }) as typeof fetch;
    const { state } = await import(apiModulePath);
    const savedState = { ...state };
    try {
      const { renderProjectSettings } = await import(`${viewsPath}/settings.ts`);
      const main = window.document.querySelector('main')!;
      await renderProjectSettings(main, 'TASK', 1, null, 'share');
      const toasts = () => [...window.document.querySelectorAll('#toast-root .error')].map((t) => t.textContent);
      for (const method of ['DELETE', 'GET']) {
        failing.clear();
        failing.add(method);
        main.querySelector('[data-unshare]')!.click();
        const deadline = Date.now() + 1000;
        while (!toasts().includes(`${method} failed`) && Date.now() < deadline) await Bun.sleep(5);
      }
      assert.deepEqual(toasts(), ['DELETE failed', 'GET failed']);

      failing.clear();
      await renderProjectSettings(main, 'TASK', 1, null, 'share');
      const listed = main.querySelectorAll('[data-unshare]').length;
      window.HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
      };
      const answer = Promise.withResolvers<void>();
      held = answer.promise;
      state.user = { id: 1 };
      main.querySelector('#add-share-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
      state.user = null;
      answer.resolve();
      const links = () => sqlite.prepare('SELECT COUNT(*) AS n FROM project_share_links').get()!.n;
      for (let i = 0; i < 100 && links() === listed; i++) await Bun.sleep(5);
      await Bun.sleep(20);
      assert.deepEqual(
        [links(), window.document.querySelector('#pshare-result-dialog'), main.querySelectorAll('[data-unshare]').length],
        [listed + 1, null, listed]
      );
    } finally {
      Object.assign(state, savedState);
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
});
