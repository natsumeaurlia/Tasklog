import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const viewModule = '../../src/views/diagrams.ts';
const stateModule = '../../src/api.ts';
const modeModule = '../../src/diagrams/view-modes.ts';
type Win = JSDOM['window'];
type Request = { path: string; method: string; body: unknown };

const issue = (id: number, anchor: string, closed: number | null, assignee: number | null) => ({
  id: 'l_' + id + anchor,
  issue_id: id,
  anchor_id: anchor,
  issue_key: 'DEMO-' + id,
  summary: '課題 ' + id,
  role: 'work',
  due_date: '2027-01-02',
  is_closed: closed,
  status_name: closed === 1 ? '配布済み' : closed === 0 ? '確認待ち' : null,
  assignee_id: assignee,
  assignee_name: assignee === null ? null : '担当者' + assignee,
});
const pause = () => new Promise((resolve) => setTimeout(resolve, 2));
async function until(ready: () => unknown) {
  for (let i = 0; i < 250; ++i) {
    if (ready()) return;
    await pause();
  }
  assert.fail('Diagram viewer did not settle: ' + ready.toString());
}

async function withViewer(
  respond: (request: Request) => unknown,
  run: (h: {
    window: Win;
    calls: Request[];
    show: (query?: string, user?: number, id?: string) => Promise<void>;
    get: (selector: string) => Win['document']['body'];
    click: (selector: string) => void;
  }) => Promise<void>,
  edit = true
) {
  const domOptions = { url: 'https://tasklog.example/diagrams/d_x', pretendToBeVisual: true };
  const { window } = new JSDOM('<main></main>', domOptions);
  const { document } = window;
  const main = document.querySelector('main')!;
  const calls: Request[] = [];
  const replacement = {
    window,
    document,
    location: window.location,
    history: window.history,
    AbortController: window.AbortController,
    CustomEvent: window.CustomEvent,
    FormData: window.FormData,
    fetch: async (path: string, options?: { method?: string; body?: string }) => {
      const request = { path, method: options?.method ?? 'GET', body: options?.body ? JSON.parse(options.body) : undefined };
      calls.push(request);
      const match = /^\/api\/diagrams\/(d_\w+)(?:\?rev=(\d+))?$/.exec(path);
      if (match) {
        const id = match[1],
          rev = Number(match[2] || 5);
        const base = '/api/diagrams/' + id + '/revisions/' + rev + '/blobs/';
        return Response.json({
          diagram: { id, head: 5, epoch: 2, kind: 'project', title: '受付フロー', format: 'scene' },
          revision: { rev, manifest_url: edit ? base + 'manifest' : undefined, source_url: edit ? base + 'original' : undefined },
          capabilities: { can_edit: edit, can_comment: true, can_manage: false, can_read_source: edit },
          pages: ['p_a', 'p_b'].map((page_id) => ({
            page_id,
            name: page_id,
            world_bounds: [-50, -20, 400, 200],
            preview_url: base + page_id,
          })),
        });
      }
      const answer = await respond(request);
      return answer instanceof Response ? answer : Response.json(answer ?? { items: [] });
    },
  };
  const descriptors = Object.keys(replacement).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const { state } = await import(stateModule);
  const previousUser = state.user;
  let dispose: (() => void) | undefined;
  try {
    for (const [key, value] of Object.entries(replacement))
      Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    const { renderDiagrams } = await import(viewModule);
    const show = async (query = '', user = 7, id = 'd_x') => {
      dispose?.();
      main.replaceChildren();
      state.user = { id: user };
      window.history.replaceState({}, '', '/diagrams/' + id + query);
      dispose = renderDiagrams(main, { id, realtime: false });
      await until(() => main.querySelector('[data-mode][aria-pressed=true]'));
    };
    function get(selector: string) {
      const element = main.querySelector(selector);
      assert.ok(element instanceof window.HTMLElement, 'Missing ' + selector + ': ' + main.textContent);
      return element;
    }
    await run({ window, calls, show, get, click: (selector) => get(selector).click() });
  } finally {
    dispose?.();
    state.user = previousUser;
    for (const [key, value] of descriptors) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
    window.close();
  }
}

describe('diagram view modes through renderDiagrams', () => {
  it('keeps diagram mode free of issue reads, isolates device choices and only honours a single valid URL mode', async () => {
    await withViewer(
      () => ({ items: [], messages: [] }),
      async ({ window, calls, show, get, click }) => {
        await show();
        assert.equal(get('[data-mode][aria-pressed=true]').textContent, '図のみ');
        assert.deepEqual(
          calls.map((r) => r.path),
          ['/api/diagrams/d_x']
        );
        click('[data-progress]');
        await until(() => window.document.querySelector('input[name=due]'));
        click('input[name=due]');
        assert.equal(window.location.search, '?mode=progress');
        await show('', 9);
        assert.ok(get('[data-inspector]').hidden);
        await show('', 7, 'd_other');
        assert.ok(get('[data-inspector]').hidden);
        await show('?mode=diagram');
        assert.ok(get('[data-inspector]').hidden);
        for (const query of ['', '?mode=invalid', '?mode=links&mode=review', '?mode=toString']) {
          await show(query);
          await until(() => window.document.querySelector('input[name=due]'));
          assert.equal(get('[data-mode][aria-pressed=true]').textContent, '進捗');
          assert.ok(!window.document.querySelector('input[name=due]:checked'));
        }
        for (const query of ['?rev=2', '?rev=5']) {
          const count = calls.length;
          await show(query);
          assert.ok(get('[data-inspector]').hidden);
          assert.equal(calls.length, count + 1);
          assert.ok(get('.diagrams-pages a').getAttribute('href')?.includes(query.slice(1)));
        }
        await show('?rev=2&mode=progress');
        await until(() => get('[data-inspector]').textContent?.includes('図は版2'));
        assert.ok(get('[data-inspector]').textContent?.includes('現在'));
        assert.ok(!get('[data-inspector]').textContent?.includes('0/0'));
        assert.ok(calls.every((r) => r.method === 'GET'));
      }
    );
  });

  it('deduplicates visible explicit issue IDs across cursors, separates unknown statuses and composes filters without refetching', async () => {
    let closed = 0;
    await withViewer(
      ({ path, body }) => {
        if (path.endsWith('/issues'))
          return { items: [issue(1, 'a_1', closed, 7), issue(1, 'a_2', closed, 7), issue(2, 'a_1', 1, 7)], next_cursor: 'l_2+' };
        if (path.endsWith('?cursor=l_2%2B'))
          return { items: [issue(1, 'a_3', closed, 7), issue(3, 'a_1', 0, 9), issue(4, 'whole', null, null)] };
        if (path.endsWith('/resolve'))
          return { items: (body as { items: unknown[] }).items.map(() => ({ state: 'ok', page_id: 'p_a', focus: [50, 20, 40, 10] })) };
      },
      async ({ window, calls, show, get, click }) => {
        await show('?mode=progress');
        await until(() => window.document.querySelectorAll('[data-pin]').length === 4);
        const summary = () => get('[data-inspector] [role=status]').textContent;
        const rows = () => get('.diagram-issue-list').textContent ?? '';
        assert.equal(summary(), '全体 4件 · 未完了2/3・状態不明 1');
        assert.equal(window.document.querySelectorAll('.diagram-issue-list li').length, 4);
        assert.equal(get('[data-pin=a_1]').textContent, '現在 · 未完了2/3');
        assert.equal(get('[data-pin=a_1]').style.left, '35%');
        const requests = calls.length;
        assert.match(rows(), /配布済み/);
        assert.match(rows(), /担当者7/);
        assert.match(rows(), /2027-01-02/);
        click('[name=assignee]');
        assert.doesNotMatch(rows(), /担当者7/);
        assert.match(rows(), /2027-01-02/);
        click('[name=status]');
        assert.doesNotMatch(rows(), /配布済み/);
        click('[name=due]');
        assert.doesNotMatch(rows(), /2027-01-02/);
        click('[name=mine]');
        assert.match(rows(), /DEMO-2/);
        assert.doesNotMatch(rows(), /DEMO-3/);
        click('[name=open]');
        assert.equal(window.document.querySelectorAll('.diagram-issue-list li').length, 1);
        assert.match(rows(), /DEMO-1/);
        click('[name=mine]');
        assert.match(rows(), /DEMO-3/);
        assert.doesNotMatch(rows(), /DEMO-4/);
        assert.equal(calls.length, requests);
        closed = 1;
        window.dispatchEvent(new window.Event('focus'));
        await until(() => summary()?.includes('未完了1/3'));
        assert.doesNotMatch(rows(), /DEMO-1/);
        assert.ok(calls.every((r) => r.method === 'GET' || r.path.endsWith('/resolve')));
        click('[data-mode=diagram]');
        const count = calls.length;
        window.dispatchEvent(new window.Event('focus'));
        await pause();
        assert.equal(calls.length, count);
        assert.ok(!window.document.querySelector('[data-pin]'));
      }
    );
  });

  it('includes secondary assignees in mine, independent of the names toggle', async () => {
    await withViewer(
      () => ({
        items: [
          {
            ...issue(1, 'whole', 0, 9),
            assignees: [
              { id: 9, name: '主担当' },
              { id: 7, name: '副担当' },
            ],
          },
          issue(2, 'whole', 0, 9),
        ],
      }),
      async ({ window, show, click, get }) => {
        await show('?mode=progress');
        await until(() => window.document.querySelector('.diagram-issue-list li'));
        assert.match(get('.diagram-issue-list').textContent ?? '', /主担当、副担当/);
        click('[name=assignee]');
        click('[name=mine]');
        assert.match(get('.diagram-issue-list').textContent ?? '', /DEMO-1/);
        assert.doesNotMatch(get('.diagram-issue-list').textContent ?? '', /DEMO-2|副担当/);
      }
    );
  });

  it('keeps backlinks independent, targets the clicked pin and restores a detached anchor at the last visible revision', async () => {
    await withViewer(
      ({ path, body }) => {
        if (path.endsWith('/issues')) return { items: [issue(1, 'a_1', 0, 7), issue(2, 'a_1', 1, 7)] };
        if (path.endsWith('/backlinks')) return { items: [{ source_id: 8, source_type: 'comment', label: 'DEMO-1' }] };
        if (path.endsWith('/resolve'))
          return {
            items: (body as { items: Array<{ anchor_id: string }> }).items.map((item) =>
              item.anchor_id === 'a_old'
                ? { state: 'detached', last_seen_rev: 3 }
                : { state: 'ok', page_id: 'p_a', focus: [50, 20, 40, 10] }
            ),
          };
        if (path === '/api/issues/DEMO-9') return { issue: { id: 9 } };
      },
      async ({ window, calls, show, get, click }) => {
        await show('?mode=links');
        await until(() => window.document.querySelector('[data-pin]'));
        assert.equal(get('[data-pin]').textContent, 'DEMO-1 ほか1件');
        assert.ok(!calls.some((r) => r.path.endsWith('/backlinks')));
        click('[data-pin]');
        assert.equal(window.document.activeElement?.tagName, 'LI');
        assert.equal(new URLSearchParams(window.location.search).get('anchor'), 'a_1');
        assert.equal(get('[data-diagram-focus]').style.left, '25%');
        const input = window.document.querySelector('input[name=key]')!;
        Object.assign(input, { value: 'DEMO-9' });
        click('[data-backlinks]');
        await until(() => get('[data-inspector]').textContent?.includes('コメント'));
        assert.equal(get('[data-inspector] section a').getAttribute('data-nav'), '/view/DEMO-1?comment=8');
        click('[data-backlinks]');
        assert.ok(!get('[data-inspector]').textContent?.includes('コメント'));
        assert.ok(input.isConnected);
        click('[data-link-form] button');
        await until(() => calls.some((r) => r.path.endsWith('/links')));
        assert.deepEqual(calls.find((r) => r.path.endsWith('/links'))?.body, { anchor_id: 'a_1', issue_id: 9, role: 'work' });
        await show('?anchor=a_old');
        const link = get('[data-detached] a').getAttribute('href')!;
        assert.match(link, /anchor=a_old/);
        assert.match(link, /rev=3/);
        assert.match(link, /mode=diagram/);
      }
    );
  });

  it('reassigns only the clicked explicit link using the selected shape, never from a pinned view', async () => {
    const rows = [issue(1, 'a_old', 0, 7), issue(2, 'a_old', 0, 7)];
    await withViewer(
      ({ path, method, body }) => {
        if (path.endsWith('/issues')) return { items: rows };
        if (path.endsWith('/resolve'))
          return {
            items: (body as { items: { anchor_id: string }[] }).items.map(({ anchor_id }) =>
              anchor_id === 'a_old' ? { state: 'detached', last_seen_rev: 3 } : { state: 'ok', page_id: 'p_a', focus: [50, 20, 40, 10] }
            ),
          };
        if (path.endsWith('/manifest')) return { pages: [{ pageId: 'p_a', elements: [{ id: 'e_new', bounds: [50, 20, 40, 10] }] }] };
        if (path.endsWith('/anchors')) return { anchor_id: 'a_new' };
        if (method === 'PATCH') rows[0].anchor_id = 'a_new';
      },
      async ({ window, calls, show, click, get }) => {
        await show('?mode=links');
        await until(() => window.document.querySelector('[data-missing]'));
        assert.equal(window.document.querySelectorAll('[data-missing]').length, 2);
        assert.ok(get('[data-missing] a').getAttribute('href')?.includes('rev=3'));
        const move = '[data-reassign=l_1a_old]';
        click(move);
        await until(() => !get(move).hasAttribute('disabled'));
        assert.ok(!calls.some((r) => r.method === 'PATCH'));
        const img = get('.diagram-preview img');
        Object.assign(img, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }) });
        img.dispatchEvent(new window.MouseEvent('click', { clientX: 110, clientY: 45 }));
        await until(() => window.document.querySelector('[data-diagram-focus]'));
        click(move);
        click(move);
        await until(() => window.document.querySelector('[data-pin=a_new]'));
        assert.deepEqual(calls.find((r) => r.path.endsWith('/anchors'))?.body, {
          rev: 5,
          target: { kind: 'element', pageId: 'p_a', elementId: 'e_new' },
        });
        assert.deepEqual(
          calls.filter((r) => r.method === 'PATCH'),
          [
            {
              method: 'PATCH',
              path: '/api/diagrams/d_x/links/l_1a_old',
              body: { from_anchor_id: 'a_old', anchor_id: 'a_new', rev: 5, epoch: 2 },
            },
          ]
        );
        assert.ok(get('[data-reassign=l_2a_old]').parentElement?.querySelector('[data-missing]'));
        await show('?mode=links&rev=5');
        await until(() => window.document.querySelector('.diagram-issue-list li'));
        assert.ok(!window.document.querySelector('[data-reassign]'));
      }
    );
  });

  it('groups review pins on their own page, preserves draft replies through filtering and never reads a commenter-only source', async () => {
    await withViewer(
      ({ path, method }) => {
        if (path.endsWith('/threads') && method === 'GET')
          return {
            items: [
              { id: 't_1', anchor_id: 'a_1', rev: 2, resolved_at: null },
              { id: 't_2', anchor_id: 'a_1', rev: 2, resolved_at: 'done' },
              { id: 't_future', anchor_id: 'whole', rev: 5, resolved_at: null },
            ],
            messages: [{ thread_id: 't_1', author: '担当', body: '<b>指摘</b>' }],
          };
        if (path.endsWith('/resolve')) return { items: [{ state: 'ok', page_id: 'p_b', focus: [-20, 10, 5, 5] }] };
        if (path.endsWith('/anchors')) return { anchor_id: 'a_region' };
      },
      async ({ window, calls, show, get, click }) => {
        await show('?mode=review&rev=2&anchor=a_1');
        await until(() => window.document.querySelector('[data-pin]'));
        assert.equal(get('[data-pin]').textContent, '指摘 2件 · 未解決 1');
        assert.equal(get('.diagrams-pages [aria-current]').textContent, 'p_b');
        assert.equal(window.document.querySelectorAll('article').length, 2);
        assert.equal(window.document.querySelector('article b'), null);
        const input = window.document.querySelector('[data-reply] input')!;
        Object.assign(input, { value: '途中' });
        click('[name=unresolved]');
        assert.equal(get('[data-pin]').textContent, '指摘 1件 · 未解決 1');
        assert.ok(input.isConnected);
        assert.equal(window.document.querySelectorAll('article:not([hidden])').length, 1);
        const img = get('.diagram-preview img');
        Object.assign(img, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }) });
        img.dispatchEvent(new window.MouseEvent('click', { clientX: 110, clientY: 90 }));
        assert.ok(!calls.some((r) => r.path.endsWith('/anchors')));
        Object.assign(get('[data-new-thread] textarea'), { value: '確認' });
        click('[data-new-thread] button');
        await until(() => calls.find((r) => r.path.endsWith('/threads') && r.method === 'POST'));
        assert.deepEqual(calls.find((r) => r.path.endsWith('/anchors'))?.body, {
          rev: 2,
          target: { kind: 'region', pageId: 'p_b', bounds: [50, 60, 20, 20] },
        });
        assert.deepEqual(calls.find((r) => r.path.endsWith('/threads') && r.method === 'POST')?.body, {
          rev: 2,
          anchor_id: 'a_region',
          body: '確認',
        });
        assert.ok(!calls.some((r) => r.path.includes('/blobs/') || r.path.endsWith('/issues')));
      },
      false
    );
  });

  it('discards responses after switching mode and does not fetch later cursors after leaving progress', async () => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise((r) => {
      resolve = r;
    });
    await withViewer(
      ({ path }) => (path.endsWith('/issues') ? pending : { items: [], messages: [] }),
      async ({ window, calls, show, get, click }) => {
        await show('?mode=progress');
        await until(() => calls.some((r) => r.path.endsWith('/issues')));
        click('[data-review]');
        resolve({ items: [issue(9, 'a_9', 1, 7)], next_cursor: 'later' });
        await until(() => window.document.querySelector('[data-new-thread]'));
        assert.doesNotMatch(get('[data-inspector]').textContent ?? '', /DEMO-9/);
        assert.ok(!calls.some((r) => r.path.includes('later') || r.path.endsWith('/resolve')));
      }
    );
  });

  it('compares scene IDs by addition, deletion, position, wording and style independently', async () => {
    const { sceneChanges } = await import(modeModule);
    const base = { id: 'e_a', kind: 'rect', box: [0, 0, 30, 30], text: '受付' };
    const scene = (...elements: unknown[]) => ({ schema: 1, pages: [{ id: 'p_a', elements }] });
    const result = sceneChanges(
      scene(base, { ...base, id: 'e_b' }),
      scene({ ...base, text: '登録', box: [40, 0, 30, 30], style: { fill: '#fff' } }, { ...base, id: 'e_c' })
    );
    assert.deepEqual(result.changes.get('e_a'), ['位置', '文言', 'スタイル']);
    assert.deepEqual(result.changes.get('e_b'), ['削除']);
    assert.deepEqual(result.changes.get('e_c'), ['追加']);
    assert.equal(result.summary, '追加 1・削除 1・位置 1・文言 1・スタイル 1');
  });
});
