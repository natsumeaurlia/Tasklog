import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import type { Env } from '../../server/types.ts';
import { EMOJI } from '../../spec/comment-reactions.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// Computed path keeps the root type check out of client modules, which have their own tsconfig with DOM types.
const issueDetailModulePath = '../../src/views/issue-detail.ts';
const issueFormModulePath = '../../src/views/issue-form.ts';
const apiModulePath = '../../src/api.ts';
const { renderIssueDetail } = await import(issueDetailModulePath);
const draftsModulePath = '../../src/drafts.ts';
const { draftStore } = await import(draftsModulePath);

type Sqlite = ReturnType<typeof createMemoryDb>['sqlite'];
type Main = JSDOM['window']['document']['body'];

/**
 * Draws TASK-1's page over a `fetch` that answers with `issue`, which a test may change before the next load.
 * What a test replaced in the draft store is put back afterwards.
 */
async function onDetailPage(
  prepare: (sqlite: Sqlite) => void,
  run: (main: Main, issue: { summary: string }) => Promise<void>,
  search = ''
) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  prepare(sqlite);
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
  const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });

  const { window } = new JSDOM('<main></main>', { url: 'https://tasklog.example/view/TASK-1' + search });
  Object.assign(window.HTMLElement.prototype, {
    scrollIntoView(this: Main, options: { block: string }) {
      this.setAttribute('data-scroll-block', options.block);
    },
  });
  const fetch = globalThis.fetch;
  const drafts = { ...draftStore };
  const formData = Object.getOwnPropertyDescriptor(globalThis, 'FormData')!;
  const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  Object.assign(globalThis, { window, document: window.document });
  // The page reads its comment form with FormData, and Bun's own does not take a jsdom form.
  Object.defineProperty(globalThis, 'FormData', { ...formData, value: window.FormData });
  Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
  globalThis.fetch = (async (url: string) =>
    Response.json(url === '/api/issues/TASK-1' ? { ...data, issue: { ...data.issue } } : { share: null })) as typeof fetch;
  try {
    const main = window.document.querySelector('main')!;
    await renderIssueDetail(main, 'TASK-1', Number(new URLSearchParams(search).get('comment')));
    await run(main, data.issue);
  } finally {
    globalThis.fetch = fetch;
    Object.assign(draftStore, drafts);
    Object.defineProperty(globalThis, 'FormData', formData);
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
    if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
    else Reflect.deleteProperty(DOMPurify, 'sanitize');
  }
}

/** Makes the next draft read wait until the returned function is called. */
function holdNextDraftRead(): () => void {
  const { load } = draftStore;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  draftStore.load = async (...args: unknown[]) => {
    draftStore.load = load;
    await held;
    return load(...args);
  };
  return release;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// The shared draft store resolves browser storage at import time, so swap in an
// in-memory one to drive save/restore round trips from a test.
async function installMemoryDraftStore() {
  const { draftStore } = await import(draftsModulePath);
  const original = {
    save: draftStore.save,
    saveSyncFallback: draftStore.saveSyncFallback,
    load: draftStore.load,
    clear: draftStore.clear,
    pruneExpired: draftStore.pruneExpired,
  };
  const drafts = new Map<string, Record<string, unknown>>();
  const save = (userId: unknown, scope: string, data: unknown, meta?: Record<string, unknown>) => {
    const record = {
      key: scope,
      userId: typeof userId === 'string' || typeof userId === 'number' ? String(userId) : 'anon',
      scope,
      data,
      savedAt: Date.now(),
      ...meta,
    };
    drafts.set(scope, record);
    return record;
  };
  draftStore.save = async (...args: Parameters<typeof save>) => save(...args);
  draftStore.saveSyncFallback = save;
  draftStore.load = async (_userId: unknown, scope: string) => drafts.get(scope) ?? null;
  draftStore.clear = async (_userId: unknown, scope: string) => {
    drafts.delete(scope);
  };
  draftStore.pruneExpired = async () => 0;
  return {
    drafts,
    restore: () => Object.assign(draftStore, original),
  };
}

// TASK-1 with the space admin (not a project member) holding the ball, plus the
// issue detail payload for it and another user to hand the ball to.
async function seedNonMemberBallHolderIssue() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const issue = sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'TASK-1'").get() as { id: number };
  const holder = sqlite.prepare("SELECT id, name FROM users WHERE user_id = 'admin'").get() as { id: number; name: string };
  const other = sqlite.prepare("SELECT id, name FROM users WHERE user_id = 'sato'").get() as { id: number; name: string };
  sqlite.prepare('INSERT OR REPLACE INTO issue_ball_holders (issue_id, user_id) VALUES (?, ?)').run(issue.id, holder.id);
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
  const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });
  return { data, holder, other };
}

// Points the globals the client views read at a jsdom window; the returned
// function puts fetch, FormData, DOMPurify and those globals back.
function installWindowGlobals(window: InstanceType<typeof JSDOM>['window'], extra: Record<string, unknown> = {}) {
  const fetch = globalThis.fetch;
  const formData = Reflect.get(globalThis, 'FormData');
  const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  Object.assign(globalThis, { window, document: window.document, FormData: window.FormData, ...extra });
  Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
  return () => {
    globalThis.fetch = fetch;
    Reflect.set(globalThis, 'FormData', formData);
    for (const key of ['window', 'document', ...Object.keys(extra)]) Reflect.deleteProperty(globalThis, key);
    if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
    else Reflect.deleteProperty(DOMPurify, 'sanitize');
  };
}

// Project meta whose only member is `other`, so the ball holder stays a non-member.
function commentProjectMeta(data: { issue: { status_id: number } }, other: { id: number; name: string }) {
  return {
    project: {},
    statuses: [{ id: data.issue.status_id, name: '未対応' }],
    members: [other],
    milestones: [],
    customFields: [],
  };
}

// Serves the issue detail and records comment submissions into `bodies`.
function stubCommentFetch(data: unknown, bodies: Record<string, unknown>[]) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      bodies.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}'));
      return Response.json({});
    }
    return Response.json(url === '/api/issues/TASK-1' ? data : { share: null });
  }) as typeof fetch;
}

// A jsdom window plus the globals, project meta, draft store and fetch stub the
// comment-form tests share; callers restore globals and drafts in a finally.
async function setupCommentView(data: { issue: { status_id: number } }, other: { id: number; name: string }) {
  const { window } = new JSDOM('<main></main>');
  const { state } = await import(apiModulePath);
  const memoryDrafts = await installMemoryDraftStore();
  const restoreGlobals = installWindowGlobals(window);
  state.projectMeta = commentProjectMeta(data, other);
  const bodies: Record<string, unknown>[] = [];
  stubCommentFetch(data, bodies);
  return { window, state, memoryDrafts, restoreGlobals, bodies };
}

// A jsdom window with the detail view's globals, project meta and fetch stub
// installed; the returned restore puts the originals back.
async function setupDetailDom(data: unknown, projectMeta: Record<string, unknown>) {
  const { window } = new JSDOM('<main></main>');
  const fetch = globalThis.fetch;
  const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  const { state } = await import(apiModulePath);
  Object.assign(globalThis, { window, document: window.document });
  Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
  state.projectMeta = projectMeta;
  globalThis.fetch = (async (url: string) => Response.json(url === '/api/issues/TASK-1' ? data : { share: null })) as typeof fetch;
  const restore = () => {
    globalThis.fetch = fetch;
    state.projectMeta = null;
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
    if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
    else Reflect.deleteProperty(DOMPurify, 'sanitize');
  };
  return { main: window.document.querySelector('main')!, restore };
}

describe('the issue detail view', () => {
  it('focuses only a visible comment requested by a diagram backlink', async () => {
    const addComment = (sqlite: Sqlite) => {
      sqlite.prepare("INSERT INTO issue_comments(id,issue_id,content) SELECT 999,id,'確認' FROM issues WHERE issue_key='TASK-1'").run();
    };
    await onDetailPage(
      addComment,
      async (main) => {
        assert.equal(main.ownerDocument.activeElement?.getAttribute('data-comment-id'), '999');
        assert.ok(main.ownerDocument.activeElement?.classList.contains('comment-highlight'));
        assert.equal(main.ownerDocument.activeElement?.getAttribute('data-scroll-block'), 'center');
      },
      '?comment=999'
    );
    await onDetailPage(
      addComment,
      async (main) => {
        assert.ok(!main.ownerDocument.activeElement?.hasAttribute('data-comment-id'));
      },
      '?comment=998'
    );
  });

  it('binds responses only to generated comment bars and keeps the in-flight choice across sorting', async () => {
    await onDetailPage(
      (sqlite) => {
        sqlite.exec(`UPDATE issues SET description = '<div class="comment-reactions">説明</div>' WHERE issue_key = 'TASK-1';
          INSERT INTO issue_comments (issue_id, content) SELECT id, '<div class="comment-reactions">本文</div>' FROM issues WHERE issue_key = 'TASK-1'`);
      },
      async (main) => {
        const bar = () => main.querySelector('.comment-item > .comment-reactions')!;
        const original = bar();
        assert.equal(main.querySelectorAll('.md-body .comment-reactions button').length, 0);
        const fetch = globalThis.fetch;
        const held = Promise.withResolvers<Response>();
        globalThis.fetch = ((url: string, init: RequestInit) => (init.method === 'POST' ? held.promise : fetch(url, init))) as typeof fetch;
        original.querySelector('button.reaction-add')!.click();
        original.querySelector('button[aria-label="ありがとう"]')!.click();
        main.querySelector('button#cm-sort-toggle')!.click();
        await settle();
        assert.notEqual(bar(), original);
        assert.ok(bar().hasAttribute('inert'));
        held.resolve(Response.json({ ok: true }));
        await settle();
        assert.equal(bar().hasAttribute('inert'), false);
        assert.equal(bar().querySelector('button[aria-pressed="true"]')?.getAttribute('data-emoji'), EMOJI.thanks);
      }
    );
  });

  it('keeps the last saved response when a later choice fails during a delayed reload', async () => {
    await onDetailPage(
      (sqlite) => {
        sqlite.exec("INSERT INTO issue_comments (issue_id, content) SELECT id, '確認中のコメント' FROM issues WHERE issue_key = 'TASK-1'");
      },
      async (main) => {
        const bar = () => main.querySelector('.comment-item > .comment-reactions')!;
        const original = bar();
        const fetch = globalThis.fetch;
        const held = Promise.withResolvers<void>();
        let writes = 0;
        globalThis.fetch = (async (url: string, init: RequestInit) => {
          if (init.method === 'POST') {
            writes++;
            return writes === 1 ? Response.json({ ok: true }) : Response.json({ error: '保存失敗' }, { status: 503 });
          }
          const response = await fetch(url, init);
          await held.promise;
          return response;
        }) as typeof fetch;
        main.querySelector('button#cm-sort-toggle')!.click();
        await settle();
        for (const emoji of [EMOJI.checking, EMOJI.thanks]) {
          bar().querySelector('button.reaction-add')!.click();
          bar().querySelector(`.reaction-option[data-emoji="${emoji}"]`)!.click();
          await settle();
        }
        held.resolve();
        await settle();
        assert.notEqual(bar(), original);
        assert.equal(writes, 2);
        assert.equal(bar().querySelector('.reaction-badge[aria-pressed="true"]')?.getAttribute('data-emoji'), EMOJI.checking);
      }
    );
  });

  it('groups reactions on their comment and can add, change or remove only the viewer’s reaction', async () => {
    await onDetailPage(
      (sqlite) => {
        sqlite.exec("INSERT INTO issue_comments (issue_id, content) SELECT id, '確認お願いします' FROM issues WHERE issue_key = 'TASK-1'");
        sqlite
          .prepare(
            "INSERT INTO comment_reactions (comment_id, user_id, emoji) SELECT last_insert_rowid(), id, ? FROM users WHERE user_id = 'sato'"
          )
          .run(EMOJI.checking);
      },
      async (main) => {
        const bar = main.querySelector('.comment-reactions')!;
        const click = async (selector: string) => {
          bar.querySelector('button' + selector)!.click();
          await settle();
        };
        const count = () => bar.querySelector('.reaction-badge span:last-child')!.textContent;
        assert.equal(count(), '1');
        await click('.reaction-badge');
        assert.equal(count(), '2');
        assert.equal(bar.querySelector('.reaction-badge')!.getAttribute('aria-pressed'), 'true');
        await click('.reaction-add');
        await click('[aria-label="ありがとう"]');
        assert.equal(bar.querySelectorAll('.reaction-badge').length, 2);
        await click('[aria-pressed="true"]');
        assert.equal(bar.querySelectorAll('.reaction-badge').length, 1);
        assert.equal(count(), '1');
        assert.equal(bar.querySelector('.reaction-badge')!.getAttribute('aria-pressed'), 'false');
      }
    );
  });

  it('shows hours stored as text as text', async () => {
    await onDetailPage(
      (sqlite) =>
        sqlite
          .prepare("UPDATE issues SET estimated_hours = ?, actual_hours = ? WHERE issue_key = 'TASK-1'")
          .run('<b class="estimated">8</b>', '<b class="actual">2</b>'),
      async (main) => {
        assert.ok(main.textContent!.includes('<b class="estimated">8</b> h'));
        assert.ok(main.textContent!.includes('<b class="actual">2</b> h'));
        assert.equal(main.querySelectorAll('b.estimated, b.actual').length, 0);
      }
    );
  });

  it('draws nothing from a load that a later one overtook while it read its drafts', async () => {
    await onDetailPage(
      () => {},
      async (main, issue) => {
        // The load that makes the next draft read is still reading when the load after it draws.
        const release = holdNextDraftRead();
        const reload = (summary: string) => {
          issue.summary = summary;
          main.querySelector('#watch-issue-btn')!.click();
          return settle();
        };
        await reload('追い越される版');
        await reload('新しい版');
        assert.ok(main.textContent!.includes('新しい版'));
        release();
        await settle();
        assert.deepEqual([main.textContent!.includes('新しい版'), main.textContent!.includes('追い越される版')], [true, false]);
      }
    );
  });

  it('keeps saving the drafts of the page on screen when the load that overtook another failed', async () => {
    await onDetailPage(
      () => {},
      async (main) => {
        const saved: string[] = [];
        draftStore.saveSyncFallback = (_userId: unknown, _scope: string, draft: { content: string }) => {
          saved.push(draft.content);
          return null;
        };
        const release = holdNextDraftRead();
        const reload = main.querySelector('#inline-edit-desc-btn')!.onclick as unknown as () => Promise<void>;
        const overtaken = reload();
        await settle();
        const answer = globalThis.fetch;
        globalThis.fetch = (async () => Response.json({ error: '読み込めません' }, { status: 503 })) as unknown as typeof fetch;
        await assert.rejects(reload(), /読み込めません/);
        globalThis.fetch = answer;
        release();
        await overtaken;

        Object.assign(main.querySelector('#comment-ta'), { value: '失敗のあとに書いた' });
        const win = main.ownerDocument.defaultView;
        win.dispatchEvent(new win.Event('beforeunload'));
        assert.deepEqual(saved, ['失敗のあとに書いた']);
      }
    );
  });

  it('leaves the comment form status unset when the issue has no status', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    sqlite.prepare("UPDATE issues SET status_id = NULL WHERE issue_key = 'TASK-1'").run();
    const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
    const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });
    assert.equal(data.issue.status_id, null);

    const { main, restore } = await setupDetailDom(data, {
      project: {},
      statuses: [
        { id: 1, name: '未対応' },
        { id: 2, name: '処理中' },
      ],
      members: [],
      milestones: [],
      customFields: [],
    });
    try {
      await renderIssueDetail(main, 'TASK-1');
      const status = main.querySelector('select[name="status_id"]')!;
      assert.equal(status.value, '');
      assert.equal(status.selectedOptions[0].textContent, '未設定');
    } finally {
      restore();
    }
  });

  it('keeps a non-member ball holder selected in the comment form', async () => {
    const { data, holder } = await seedNonMemberBallHolderIssue();
    assert.equal(data.issue.ball_holder_id, holder.id);

    // The ball holder is not a project member, so meta.members does not contain them.
    const { main, restore } = await setupDetailDom(data, {
      project: {},
      statuses: [{ id: data.issue.status_id, name: '未対応' }],
      members: [],
      milestones: [],
      customFields: [],
    });
    try {
      await renderIssueDetail(main, 'TASK-1');
      const ball = main.querySelector('select[name="ball_holder_id"]')!;
      assert.equal(ball.value, String(holder.id));
      assert.equal(ball.selectedOptions[0].textContent, holder.name);
    } finally {
      restore();
    }
  });

  it('omits an untouched ball holder from the comment payload but sends an explicit change', async () => {
    const { data, other } = await seedNonMemberBallHolderIssue();

    const { window, state, memoryDrafts, restoreGlobals, bodies } = await setupCommentView(data, other);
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
      state.projectMeta = null;
      memoryDrafts.restore();
      restoreGlobals();
    }
  });

  it('keeps an explicit ball-holder change through a comment draft restore', async () => {
    const { data, holder, other } = await seedNonMemberBallHolderIssue();

    const { window, state, memoryDrafts, restoreGlobals, bodies } = await setupCommentView(data, other);
    const tick = () => new Promise((r) => setTimeout(r, 10));
    const waitFor = async (check: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !check(); attempt++) await tick();
      assert.ok(check());
    };
    const seedDraft = (content: string, ballHolderId: string, explicit?: boolean) => {
      memoryDrafts.drafts.set('issue-comment:TASK-1', {
        key: 'issue-comment:TASK-1',
        userId: 'anon',
        scope: 'issue-comment:TASK-1',
        savedAt: Date.now(),
        data: {
          content,
          status_id: String(data.issue.status_id),
          ball_holder_id: ballHolderId,
          ...(explicit === undefined ? {} : { ball_holder_explicit: explicit }),
          resolution_id: '',
          milestone_id: '',
          due_date: '',
          actual_hours: '',
          notify_user_ids: [],
        },
      });
    };
    try {
      const main = window.document.querySelector('main')!;
      await renderIssueDetail(main, 'TASK-1');

      // Changing the holder and changing it back is a cancelled operation: it
      // must not leave a draft whose restored intent would later reassign the
      // ball back to the original holder.
      const cancelForm = main.querySelector('#detail-comment-form')!;
      const cancelBall = cancelForm.querySelector('select[name="ball_holder_id"]') as unknown as {
        value: string;
        dispatchEvent: (e: Event) => void;
      };
      cancelBall.value = String(other.id);
      cancelBall.dispatchEvent(new window.Event('change', { bubbles: true }));
      cancelBall.value = String(holder.id);
      cancelBall.dispatchEvent(new window.Event('change', { bubbles: true }));
      (main.querySelector('#toggle-meta-btn') as unknown as { click: () => void }).click();
      await tick();
      await tick();
      assert.equal((main.querySelector('select[name="ball_holder_id"]') as unknown as { value: string }).value, String(holder.id));
      const cancelled = memoryDrafts.drafts.get('issue-comment:TASK-1')?.data as Record<string, unknown> | undefined;
      assert.notEqual(cancelled?.ball_holder_explicit, true);

      // Pick another holder, then toggle the attribute display, which reloads the
      // screen through the draft. The restored value is the deliberate pick, so
      // submitting without touching the select again still sends it.
      const form = main.querySelector('#detail-comment-form')!;
      (form.querySelector('#comment-ta') as unknown as { value: string }).value = 'draft body';
      const ball = form.querySelector('select[name="ball_holder_id"]') as unknown as { value: string; dispatchEvent: (e: Event) => void };
      ball.value = String(other.id);
      ball.dispatchEvent(new window.Event('change', { bubbles: true }));
      (main.querySelector('#toggle-meta-btn') as unknown as { click: () => void }).click();
      await waitFor(() => {
        const restored = main.querySelector('select[name="ball_holder_id"]') as unknown as { value: string } | null;
        return restored?.value === String(other.id) && memoryDrafts.drafts.has('issue-comment:TASK-1');
      });
      const saved = memoryDrafts.drafts.get('issue-comment:TASK-1')!.data as Record<string, unknown>;
      assert.equal(saved.ball_holder_id, String(other.id));
      assert.equal(saved.ball_holder_explicit, true);

      main.querySelector('#detail-comment-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => bodies.length === 1 && !memoryDrafts.drafts.has('issue-comment:TASK-1'));
      await tick();
      await tick();
      assert.equal(bodies[0].content, 'draft body');
      assert.equal(bodies[0].ball_holder_id, other.id);

      // A restored draft that never touched the holder still omits it, so the
      // latest holder is kept even though the draft shows the previous one.
      seedDraft('untouched draft', String(holder.id), false);
      await renderIssueDetail(main, 'TASK-1');
      main.querySelector('#detail-comment-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => bodies.length === 2 && !memoryDrafts.drafts.has('issue-comment:TASK-1'));
      await tick();
      await tick();
      assert.equal(bodies[1].content, 'untouched draft');
      assert.ok(!('ball_holder_id' in bodies[1]));

      // A restored draft that deliberately cleared the holder sends null.
      seedDraft('cleared draft', '', true);
      await renderIssueDetail(main, 'TASK-1');
      main.querySelector('#detail-comment-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => bodies.length === 3 && !memoryDrafts.drafts.has('issue-comment:TASK-1'));
      await tick();
      await tick();
      assert.equal(bodies[2].content, 'cleared draft');
      assert.equal(bodies[2].ball_holder_id, null);

      // The server's holder moved to `other` after an untouched draft showing
      // `holder` was saved. The restored form shows the current holder, and
      // submitting omits it so `other` is kept.
      data.issue.ball_holder_id = other.id;
      data.issue.ball_holder_name = other.name;
      seedDraft('stale untouched draft', String(holder.id), false);
      await renderIssueDetail(main, 'TASK-1');
      const staleBall = main.querySelector('select[name="ball_holder_id"]') as unknown as { value: string };
      assert.equal(staleBall.value, String(other.id));
      main.querySelector('#detail-comment-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => bodies.length === 4 && !memoryDrafts.drafts.has('issue-comment:TASK-1'));
      await tick();
      await tick();
      assert.equal(bodies[3].content, 'stale untouched draft');
      assert.ok(!('ball_holder_id' in bodies[3]));

      // The same round trip on a restored deliberate pick stays explicit:
      // the pick is sent even though the select ends where it started.
      seedDraft('stale explicit draft', String(holder.id), true);
      await renderIssueDetail(main, 'TASK-1');
      const explicitBall = main.querySelector('select[name="ball_holder_id"]') as unknown as {
        value: string;
        dispatchEvent: (e: Event) => void;
      };
      explicitBall.value = String(other.id);
      explicitBall.dispatchEvent(new window.Event('change', { bubbles: true }));
      explicitBall.value = String(holder.id);
      explicitBall.dispatchEvent(new window.Event('change', { bubbles: true }));
      main.querySelector('#detail-comment-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => bodies.length === 5 && !memoryDrafts.drafts.has('issue-comment:TASK-1'));
      await tick();
      await tick();
      assert.equal(bodies[4].content, 'stale explicit draft');
      assert.equal(bodies[4].ball_holder_id, holder.id);

      // A draft saved before the explicit flag existed cannot tell a deliberate
      // pick from a stale shown value, so it displays the current holder and
      // omits it on submit: display and result agree.
      seedDraft('legacy draft', String(holder.id));
      await renderIssueDetail(main, 'TASK-1');
      assert.equal((main.querySelector('select[name="ball_holder_id"]') as unknown as { value: string }).value, String(other.id));
      main.querySelector('#detail-comment-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => bodies.length === 6 && !memoryDrafts.drafts.has('issue-comment:TASK-1'));
      await tick();
      assert.equal(bodies[5].content, 'legacy draft');
      assert.ok(!('ball_holder_id' in bodies[5]));
    } finally {
      state.projectMeta = null;
      memoryDrafts.restore();
      restoreGlobals();
    }
  });

  it('does not resend an untouched ball holder when overwriting after an edit conflict', async () => {
    const { data, holder, other } = await seedNonMemberBallHolderIssue();
    assert.equal(data.issue.ball_holder_id, holder.id);
    const { renderIssueForm } = await import(issueFormModulePath);

    // The jsdom types only declare the HTML argument, but the URL option is supported.
    const { window }: InstanceType<typeof JSDOM> = Reflect.construct(JSDOM, [
      '<main></main><div id="modal-root"></div><div id="toast-root"></div>',
      { url: 'http://localhost/projects/TASK/edit/TASK-1' },
    ]);
    const { state } = await import(apiModulePath);
    const memoryDrafts = await installMemoryDraftStore();
    const dialogProto = window.HTMLDialogElement.prototype as unknown as Record<string, unknown>;
    dialogProto.showModal = function (this: { open: boolean }) {
      this.open = true;
    };
    dialogProto.close = function (this: { open: boolean }) {
      this.open = false;
    };
    const restoreGlobals = installWindowGlobals(window, {
      location: window.location,
      history: window.history,
      HTMLDialogElement: window.HTMLDialogElement,
      CustomEvent: window.CustomEvent,
    });
    state.projectMeta = {
      project: { subtasking_enabled: false },
      templates: [],
      statuses: [{ id: data.issue.status_id, name: '未対応' }],
      issueTypes: [{ id: data.issue.issue_type_id, name: 'タスク' }],
      members: [other],
      categories: [],
      milestones: [],
      customFields: [],
    };
    const bodies: Record<string, unknown>[] = [];
    const latestUpdatedAt = '2099-01-01T00:00:00.000Z';
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        bodies.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}'));
        if (bodies.length === 1) {
          return Response.json(
            {
              error: 'conflict',
              code: 'CONFLICT',
              current: { ...data.issue, updated_at: latestUpdatedAt, updated_by_name: other.name },
            },
            { status: 409 }
          );
        }
        return Response.json({ commentId: 1 });
      }
      return Response.json(url === '/api/issues/TASK-1' ? data : {});
    }) as typeof fetch;
    const tick = () => new Promise((r) => setTimeout(r, 10));
    const waitFor = async (check: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !check(); attempt++) await tick();
      assert.ok(check());
    };
    const originalUser = state.user;
    try {
      const main = window.document.querySelector('main')!;
      const ballSelect = () => main.querySelector('#form-ball-sel') as unknown as { value: string; dispatchEvent: (e: Event) => void };
      const setBall = (value: string) => {
        const ball = ballSelect();
        ball.value = value;
        ball.dispatchEvent(new window.Event('change', { bubbles: true }));
      };
      const submitForm = async (bodyCount: number) => {
        main.querySelector('#issue-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
        await waitFor(() => bodies.length === bodyCount && !memoryDrafts.drafts.has('issue-edit:TASK-1'));
        await tick();
      };
      const seedFormDraft = (scope: string, draftData: Record<string, unknown>) => {
        memoryDrafts.drafts.set(scope, {
          key: scope,
          userId: 'anon',
          scope,
          savedAt: Date.now(),
          data: draftData,
        });
      };
      await renderIssueForm(main, data.issue.project_key, 'TASK-1');
      assert.equal(ballSelect().value, String(holder.id));

      // Save without touching the holder: someone else took the ball meanwhile,
      // so the version check conflicts. Overwriting must not send the loaded
      // holder back at the latest version.
      main.querySelector('#issue-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => window.document.querySelector('#conflict-overwrite-btn') !== null);
      assert.equal(bodies.length, 1);
      assert.ok(!('ball_holder_id' in bodies[0]));
      assert.ok(window.document.body.textContent!.includes('ボール持ち'));
      assert.ok(window.document.body.textContent!.includes('変更なし（現在の保持者を維持）'));
      (window.document.querySelector('#conflict-overwrite-btn') as unknown as { click: () => void }).click();
      await waitFor(() => bodies.length === 2 && window.location.pathname === '/view/TASK-1');
      await tick();
      assert.equal(bodies[1].expected_updated_at, latestUpdatedAt);
      assert.ok(!('ball_holder_id' in bodies[1]));

      // A deliberate change in the edit form is still sent.
      await renderIssueForm(main, data.issue.project_key, 'TASK-1');
      setBall(String(other.id));
      await submitForm(3);
      assert.equal(bodies[2].ball_holder_id, other.id);

      // Deliberately clearing it is still sent as null.
      await renderIssueForm(main, data.issue.project_key, 'TASK-1');
      setBall('');
      await submitForm(4);
      assert.equal(bodies[3].ball_holder_id, null);

      // Pressing "自分が持つ" while already holding the ball is an explicit
      // take: the id is sent even though it matches the loaded value, so a
      // conflict overwrite would apply it instead of keeping the new holder.
      state.user = { id: holder.id };
      await renderIssueForm(main, data.issue.project_key, 'TASK-1');
      assert.equal(ballSelect().value, String(holder.id));
      (main.querySelector('#ball-me-btn') as unknown as { click: () => void }).click();
      await submitForm(5);
      assert.equal(bodies[4].ball_holder_id, holder.id);

      // A non-member space admin pressing "自分が持つ" gets their own option, so
      // their id is selected and sent instead of clearing the holder.
      state.user = { id: 999, name: '管理者' };
      await renderIssueForm(main, data.issue.project_key, 'TASK-1');
      (main.querySelector('#ball-me-btn') as unknown as { click: () => void }).click();
      assert.equal(ballSelect().value, '999');
      await submitForm(6);
      assert.equal(bodies[5].ball_holder_id, 999);

      // A deliberate pick saved in an edit draft is restored and sent.
      seedFormDraft('issue-edit:TASK-1', {
        summary: 'draft summary',
        ball_holder_id: String(other.id),
        ball_holder_explicit: true,
      });
      await renderIssueForm(main, data.issue.project_key, 'TASK-1');
      assert.equal(ballSelect().value, String(other.id));
      await submitForm(7);
      assert.equal(bodies[6].ball_holder_id, other.id);

      // A deliberate clear saved in an edit draft is restored and sent as null.
      seedFormDraft('issue-edit:TASK-1', { summary: 'draft summary', ball_holder_id: '', ball_holder_explicit: true });
      await renderIssueForm(main, data.issue.project_key, 'TASK-1');
      assert.equal(ballSelect().value, '');
      await submitForm(8);
      assert.equal(bodies[7].ball_holder_id, null);

      // An untouched edit draft shows the latest holder and omits it on save.
      seedFormDraft('issue-edit:TASK-1', {
        summary: 'draft summary',
        ball_holder_id: String(other.id),
        ball_holder_explicit: false,
      });
      await renderIssueForm(main, data.issue.project_key, 'TASK-1');
      assert.equal(ballSelect().value, String(holder.id));
      await submitForm(9);
      assert.ok(!('ball_holder_id' in bodies[8]));

      // New-issue drafts restore a deliberate pick, and only that.
      seedFormDraft(`issue-new:${data.issue.project_key}`, {
        summary: 'new draft',
        ball_holder_id: String(other.id),
        ball_holder_explicit: true,
      });
      await renderIssueForm(main, data.issue.project_key, null);
      assert.equal(ballSelect().value, String(other.id));
      seedFormDraft(`issue-new:${data.issue.project_key}`, {
        summary: 'new draft',
        ball_holder_id: String(other.id),
        ball_holder_explicit: false,
      });
      await renderIssueForm(main, data.issue.project_key, null);
      assert.equal(ballSelect().value, '');
    } finally {
      state.user = originalUser;
      state.projectMeta = null;
      memoryDrafts.restore();
      restoreGlobals();
    }
  });
});
