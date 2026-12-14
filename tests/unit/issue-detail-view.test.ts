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
    await renderIssueDetail(main, 'TASK-1');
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

describe('the issue detail view', () => {
  it('focuses only a visible comment requested by a diagram backlink', async () => {
    const addComment = (sqlite: Sqlite) => {
      sqlite.prepare("INSERT INTO issue_comments(id,issue_id,content) SELECT 999,id,'確認' FROM issues WHERE issue_key='TASK-1'").run();
    };
    await onDetailPage(
      addComment,
      async (main) => {
        assert.equal(main.ownerDocument.activeElement?.getAttribute('data-comment-id'), '999');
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
