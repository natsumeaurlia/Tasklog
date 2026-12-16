import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const viewModule = '../../src/views/diagrams.ts';
const stateModule = '../../src/api.ts';
const modeModule = '../../src/diagrams/view-modes.ts';
type Win = JSDOM['window'];
type Request = { path: string; method: string; body: unknown; key?: string };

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
  edit = true,
  kind: 'personal' | 'team' | 'project' = 'project',
  manage = false,
  voting = false
) {
  const domOptions = { url: 'https://tasklog.example/diagrams/d_x', pretendToBeVisual: true };
  const { window } = new JSDOM('<main></main><div id="modal-root"></div>', domOptions);
  const { document } = window;
  const main = document.querySelector('main')!;
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: { open: boolean }) {
      this.open = true;
    },
    close(this: { open: boolean; dispatchEvent(event: unknown): void }) {
      this.open = false;
      this.dispatchEvent(new window.Event('close'));
    },
  });
  Object.assign(window.HTMLElement.prototype, { scrollIntoView: () => undefined });
  Object.assign(window.HTMLCanvasElement.prototype, { getContext: () => null });
  const calls: Request[] = [];
  const replacement = {
    window,
    document,
    location: window.location,
    history: window.history,
    AbortController: window.AbortController,
    HTMLDialogElement: window.HTMLDialogElement,
    MutationObserver: window.MutationObserver,
    CustomEvent: window.CustomEvent,
    FormData: window.FormData,
    Option: window.Option,
    HTMLSelectElement: window.HTMLSelectElement,
    fetch: async (path: string, options?: { method?: string; body?: string; headers?: Record<string, string> }) => {
      const request = { path, method: options?.method ?? 'GET', body: options?.body ? JSON.parse(options.body) : undefined };
      Object.defineProperty(request, 'key', { value: options?.headers?.['Idempotency-Key'] });
      calls.push(request);
      const match = /^\/api\/diagrams\/(d_\w+)(?:\?rev=(\d+))?$/.exec(path);
      if (match && request.method === 'GET') {
        const id = match[1],
          rev = Number(match[2] || 5);
        const base = '/api/diagrams/' + id + '/revisions/' + rev + '/blobs/';
        return Response.json({
          diagram: { id, head: 5, epoch: 2, kind, voting_enabled: voting, updated_at: 't1', title: '受付フロー', format: 'scene' },
          revision: { rev, manifest_url: edit ? base + 'manifest' : undefined, source_url: edit ? base + 'original' : undefined },
          capabilities: { can_edit: edit, can_comment: true, can_manage: manage, can_read_source: edit },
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
      await until(() => main.querySelector(id ? '[data-mode][aria-pressed=true]' : '.diagram-list article'));
    };
    function get(selector: string) {
      const element = document.querySelector(selector);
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
        assert.equal(get('[data-mode][aria-pressed=true]').getAttribute('aria-label'), '図のみ');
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
          assert.equal(get('[data-mode][aria-pressed=true]').getAttribute('aria-label'), '課題の進捗');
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

  it('compares the selected revision in a dialog and preserves the review draft when returning to the history', async () => {
    const version = (rev: number) => ({ rev, purpose: rev === 5 ? 'manual' : 'auto', created_at: '2026-01-01 10:11:12' });
    await withViewer(
      ({ path }) => {
        if (path.endsWith('/revisions')) return { items: [version(5), version(4)], next_before: 4 };
        if (path.endsWith('/revisions?before=4')) return { items: [version(3), version(2)] };
        return { items: [], messages: [] };
      },
      async ({ window, show, get, click, calls }) => {
        await show('?mode=review&rev=2');
        const doc = window.document;
        await until(() => doc.querySelector('[data-new-thread] textarea'));
        const input = doc.querySelector('textarea')!;
        input.value = '変更箇所を確認中';
        click('[data-changes]');
        await until(() => doc.querySelectorAll('dialog[open] [data-result] figure').length === 2);
        assert.match(get('[data-comparison]').textContent ?? '', /第2版.*第5版（最新版）/s);
        assert.ok(!doc.querySelector('main [data-history-panel]'));
        assert.ok(!doc.querySelector('[data-restore]'));
        click('[data-back]');
        assert.ok(!get('[data-history-panel]').hidden && get('[data-comparison]').hidden);
        assert.match(get('[data-history-panel]').textContent ?? '', /手動保存.*自動保存/s);
        click('[data-older]');
        await until(() => doc.querySelectorAll('dialog li').length === 4);
        assert.ok(get('[data-older]').hidden);
        click('[data-compare="3"]');
        await until(() => get('[data-result]').textContent?.includes('第3版'));
        click('#modal-close-btn');
        assert.equal(doc.querySelector('[data-new-thread] textarea'), input);
        assert.equal(input.value, '変更箇所を確認中');
        assert.ok(!calls.some((r) => r.path.includes('/blobs/')));
        click('[data-history]');
        assert.ok(doc.querySelector('dialog[open]'));
        await show('?mode=diagram');
        assert.equal(doc.querySelector('dialog'), null);
      },
      false
    );
  });

  it('lets a manager switch voting on and off without changing modes or discarding an unsent review', async () => {
    await withViewer(
      ({ method, body }) => {
        if (method === 'PATCH') {
          const next = (body as { voting_enabled: boolean }).voting_enabled;
          return { diagram: { voting_enabled: next, updated_at: next ? 't2' : 't3' } };
        }
        return { items: [], messages: [] };
      },
      async ({ window, show, get, calls, click }) => {
        await show('?mode=review');
        await until(() => window.document.querySelector('[data-inspector] textarea'));
        const draft = window.document.querySelector('textarea')!;
        draft.value = '書きかけの指摘';
        assert.ok(!window.document.querySelector('[data-votes]:not([hidden])'));
        click('[data-diagram-settings]');
        await until(() => window.document.querySelector('dialog [role=switch]'));
        const toggle = get('dialog [role=switch]');
        assert.ok(toggle instanceof window.HTMLInputElement);
        assert.equal(toggle.checked, false);
        toggle.click();
        await until(() => !get('[data-votes]').hidden);
        assert.deepEqual(calls.find((c) => c.method === 'PATCH')?.body, {
          voting_enabled: true,
          expected_updated_at: 't1',
          base_rev: 5,
          epoch: 2,
        });
        assert.match(get('dialog output').textContent ?? '', /保存/);
        toggle.click();
        await until(() => get('[data-votes]').hidden);
        assert.deepEqual(calls.filter((c) => c.method === 'PATCH')[1].body, {
          voting_enabled: false,
          expected_updated_at: 't2',
          base_rev: 5,
          epoch: 2,
        });
        click('#modal-close-btn');
        assert.equal(draft.isConnected, true);
        assert.equal(draft.value, '書きかけの指摘');
        assert.ok(!calls.some((c) => c.path.includes('/votes/')));
      },
      true,
      'project',
      true
    );
  });

  it('restores the last saved voting switch when a settings update conflicts', async () => {
    await withViewer(
      () => Response.json({ error: '更新されています' }, { status: 409 }),
      async ({ window, show, get, click }) => {
        await show();
        click('[data-diagram-settings]');
        await until(() => window.document.querySelector('dialog [role=switch]'));
        const toggle = get('dialog [role=switch]');
        assert.ok(toggle instanceof window.HTMLInputElement);
        toggle.click();
        await until(() => !toggle.disabled);
        assert.equal(toggle.checked, false);
        assert.ok(get('[data-votes]').hidden);
        assert.match(get('dialog output').textContent ?? '', /再読み込み/);
      },
      true,
      'team',
      true
    );
  });

  it('does not show the setting to a viewer or allow them to vote', async () => {
    await withViewer(
      () => ({ count: 2 }),
      async ({ window, show, get, click }) => {
        await show();
        assert.ok(!window.document.querySelector('[data-diagram-settings]'));
        click('[data-votes]');
        await until(() => get('dialog').textContent?.includes('2票'));
        assert.doesNotMatch(get('dialog').textContent ?? '', /この版に投票|自分の票/);
      },
      false,
      'project',
      false,
      true
    );
  });

  it('keeps task progress out of personal diagrams and explains which actions are available', async () => {
    await withViewer(
      () => ({ items: [], messages: [] }),
      async ({ window, show, get, click, calls }) => {
        await show('?mode=progress');
        await until(() => window.document.querySelector('[data-link-form]'));
        assert.ok(
          !window.document.querySelector(
            '[data-mode=progress], [data-public-crops], [data-votes], [data-diagram-settings], [data-new-issue]'
          )
        );
        assert.equal(get('[data-mode][aria-pressed=true]').getAttribute('aria-label'), '関連課題');
        assert.match(get('[data-inspector]').textContent ?? '', /個人図は共有されません/);
        assert.ok(calls.some((r) => r.path.endsWith('/issues')));
        assert.ok(!calls.some((r) => r.path.includes('/links?')));
        click('[data-backlinks]');
        await until(() => calls.some((r) => r.path.endsWith('/backlinks')));
        click('[data-view-help]');
        assert.match(get('dialog[open]').textContent ?? '', /変更履歴.*更新を購読.*レビュー/s);
        click('#modal-close-btn');
        click('[data-review]');
        assert.equal(get('[data-selection]').textContent, '図全体');
        assert.ok(get('[data-reset]').hidden);
        assert.doesNotMatch(get('[data-selection-hint]').textContent ?? '', /右側|左側/);
      },
      true,
      'personal',
      true
    );
  });

  it('offers deletion only to managers, confirms the diagram and restores the same version from the trash', async () => {
    const item = {
      id: 'd_x',
      kind: 'project',
      format: 'scene',
      title: '申請図',
      head: 5,
      epoch: 2,
      updated_at: '2026-02-03 04:05:06',
      can_manage: true,
    };
    const other = { ...item, id: 'd_y', title: '閲覧用', can_manage: false };
    await withViewer(
      ({ path }) => {
        if (path === '/api/diagrams?') return { items: [item, other] };
        if (path === '/api/diagrams?archived=1') return { items: [{ ...item, archived_at: item.updated_at, epoch: 3 }] };
      },
      async ({ window, show, get, click, calls }) => {
        const doc = window.document;
        await show('', 7, '');
        assert.equal(doc.querySelectorAll('[data-archive]').length, 1);
        click('[aria-label="申請図を削除"]');
        assert.match(get('dialog[open]').textContent ?? '', /申請図.*共有相手.*ゴミ箱/s);
        click('[data-cancel]');
        assert.ok(!calls.some((r) => r.method === 'PATCH'));
        click('button[data-layout=rows]');
        click('[data-archive]');
        click('[data-confirm]');
        await until(() => doc.querySelectorAll('.diagram-list article').length === 1);
        assert.equal(get('article strong').textContent, '閲覧用');
        click('[data-scope=archived]');
        await until(() => doc.querySelector('[aria-label="申請図を復元"]'));
        assert.equal(get('[data-trash-hint]').hidden, false);
        click('[data-archive]');
        click('[data-confirm]');
        await until(() => calls.filter((r) => r.method === 'PATCH').length === 2);
        assert.deepEqual(
          calls.filter((r) => r.method === 'PATCH'),
          [true, false].map((archived, index) => ({
            method: 'PATCH',
            path: '/api/diagrams/d_x',
            body: { archived, expected_updated_at: item.updated_at, base_rev: 5, epoch: 2 + index },
          }))
        );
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
        assert.ok(!get('[data-pin=a_3]').textContent?.includes('担当者'));
        assert.match(get('[data-pin=a_3]').getAttribute('aria-label') ?? '', /DEMO-1.*担当者7/);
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

  it('keeps search read-only through Japanese composition, pagination, selection and cancellation', async () => {
    const candidate = (id: number) => ({
      id,
      issue_key: 'TASK-' + id,
      summary: '検討案 ' + id,
      project_name: '企画',
      status_name: '確認中',
    });
    await withViewer(
      ({ path }) => {
        const url = new URL(path, 'https://tasklog.example');
        if (url.pathname.endsWith('/links')) {
          if (url.searchParams.get('offset')) return { items: [candidate(5)], next_offset: null };
          if (url.searchParams.get('q')) return { items: [candidate(3), candidate(4)], next_offset: 2 };
          return { items: [candidate(1)], next_offset: null };
        }
      },
      async ({ window, get, show, calls, click }) => {
        await show('?mode=links');
        await until(() => window.document.querySelector('#diagram-issue-query'));
        const input = get('#diagram-issue-query');
        assert.ok(input instanceof window.HTMLInputElement);
        const key = (key: string) => input.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        input.focus();
        await until(() => input.getAttribute('aria-expanded') === 'true');
        assert.match(get('[data-link-form] output').textContent ?? '', /最近更新/);
        input.dispatchEvent(new window.Event('compositionstart'));
        input.value = 'けん';
        input.dispatchEvent(new window.Event('input'));
        key('Enter');
        assert.equal(input.getAttribute('aria-expanded'), 'false');
        assert.equal(get('[data-choice]').hidden, true);
        input.value = '検討';
        input.dispatchEvent(new window.Event('compositionend'));
        await until(() => window.document.querySelectorAll('[role=option]').length === 2);
        assert.deepEqual(
          calls.filter((c) => c.path.includes('/links?')).map((c) => decodeURIComponent(c.path.split('?q=')[1])),
          ['', '検討']
        );
        key('ArrowDown');
        key('ArrowDown');
        assert.match(get('[aria-selected=true]').textContent ?? '', /TASK-4/);
        click('[data-more]');
        await until(() => window.document.querySelectorAll('[role=option]').length === 3);
        assert.match(get('[aria-selected=true]').textContent ?? '', /TASK-5/);
        key('Enter');
        assert.match(get('[data-choice]').textContent ?? '', /TASK-5/);
        assert.ok(get('[data-query]').hidden);
        click('[data-change]');
        await until(() => input.getAttribute('aria-expanded') === 'true');
        key('Escape');
        assert.equal(input.getAttribute('aria-expanded'), 'false');
        assert.equal(window.document.querySelectorAll('[role=option]').length, 0);
        assert.ok(!calls.some((r) => r.method !== 'GET'));
        await show('?rev=5&mode=links');
        await until(() => window.document.querySelector('.diagram-inspector-content a'));
        assert.equal(get('.diagram-inspector-content a').getAttribute('href'), '/diagrams/d_x?mode=links');
        assert.ok(!window.document.querySelector('[data-link-form], [data-new-issue]'));
      },
      true,
      'personal'
    );
  });

  it('retries a completed empty search and a failed request without changing the text', async () => {
    let requests = 0;
    await withViewer(
      ({ path }) => {
        if (!path.endsWith('/links?q=')) return;
        if (++requests === 1) return { items: [], next_offset: null };
        if (requests === 2) return Response.json({ message: '接続できません' }, { status: 503 });
        return { items: [{ id: 42, issue_key: 'DEMO-42', summary: '再取得' }], next_offset: null };
      },
      async ({ window, show, get }) => {
        await show('?mode=links');
        await until(() => window.document.querySelector('#diagram-issue-query'));
        const input = get('#diagram-issue-query');
        input.focus();
        await until(() => requests === 1 && get('output').textContent?.includes('ありません'));
        input.click();
        await until(() => requests === 2 && !get('output').textContent?.includes('検索中'));
        input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        await until(() => get('#diagram-issue-results').textContent?.includes('DEMO-42'));
        assert.equal(requests, 3);
      }
    );
  });

  it('never displays stale suggestions or attaches an earlier choice when the search changes', async () => {
    let finish: ((value: unknown) => void) | undefined;
    const delayed = new Promise((resolve) => {
      finish = resolve;
    });
    await withViewer(
      ({ path }) => {
        if (path.endsWith('/links?q=')) return delayed;
        if (path.endsWith('/links?q=latest'))
          return { items: [{ id: 35, issue_key: 'DEMO-35', summary: '<b>最新版</b>' }], next_offset: null };
        if (path.endsWith('/links?q=missing')) return { items: [], next_offset: null };
      },
      async ({ window, get, calls, show, click }) => {
        await show('?mode=links');
        await until(() => window.document.querySelector('#diagram-issue-query'));
        const input = get('#diagram-issue-query');
        assert.ok(input instanceof window.HTMLInputElement);
        input.focus();
        await until(() => calls.some((r) => r.path.endsWith('/links?q=')));
        input.value = 'latest';
        input.dispatchEvent(new window.Event('input'));
        await until(() => window.document.querySelector('[role=option]'));
        finish?.({ items: [{ id: 2, issue_key: 'STALE-2', summary: 'old' }], next_offset: null });
        await pause();
        assert.equal(window.document.querySelectorAll('[role=option]').length, 1);
        assert.match(get('[role=option]').textContent ?? '', /DEMO-35.*<b>最新版<\/b>/);
        assert.ok(!window.document.querySelector('[role=option] b'));
        click('[role=option]');
        click('[data-change]');
        input.value = 'missing';
        input.dispatchEvent(new window.Event('input'));
        await until(() => get('[data-link-form] output').textContent?.includes('該当'));
        input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
        assert.equal(get('[data-choice]').hidden, true);
        assert.equal(window.document.querySelectorAll('[role=option]').length, 0);
        assert.ok(!calls.some((c) => c.method !== 'GET'));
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
        if (path.endsWith('/links?q=DEMO-9'))
          return { items: [{ id: 9, issue_key: 'DEMO-9', summary: 'フォーム確認' }], next_offset: null };
        if (path.endsWith('/links')) return { link: { created: true } };
      },
      async ({ window, calls, show, get, click }) => {
        await show('?mode=links');
        await until(() => window.document.querySelector('[data-pin]'));
        assert.equal(get('[data-pin]').textContent, 'DEMO-1 ほか1件');
        assert.ok(!calls.some((r) => r.path.endsWith('/backlinks')));
        click('[data-pin]');
        assert.equal(window.document.activeElement?.tagName, 'LI');
        assert.equal(get('li .diagram-pin-key[data-active]').textContent, get('[data-pin]').dataset.marker);
        assert.equal(window.document.querySelectorAll('li .diagram-pin-key[data-active]').length, 2);
        assert.equal(new URLSearchParams(window.location.search).get('anchor'), 'a_1');
        assert.equal(get('[data-diagram-focus]').style.left, '25%');
        const input = window.document.querySelector('[data-link-form] input[type=search]')!;
        Object.assign(input, { value: 'DEMO-9' });
        click('[data-backlinks]');
        await until(() => get('[data-inspector]').textContent?.includes('コメント'));
        assert.equal(get('[data-inspector] section a').getAttribute('data-nav'), '/view/DEMO-1?comment=8');
        click('[data-backlinks]');
        assert.ok(!get('[data-inspector]').textContent?.includes('コメント'));
        assert.ok(input.isConnected);
        input.dispatchEvent(new window.Event('input'));
        await until(() => window.document.querySelector('[data-link-form] [role=option]'));
        click('[data-link-form] [role=option]');
        assert.ok(!calls.some((r) => r.method === 'POST' && r.path.endsWith('/links')));
        click('[data-link-confirm]');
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

  for (const [mode, selector, route] of [
    ['links', '[data-new-issue]', '/issues'],
    ['review', '[data-new-thread]', '/threads'],
    ['review', '[data-reply]', '/messages'],
  ]) {
    it('reuses the same operation when a response is lost for ' + route, async () => {
      const sent: Request[] = [];
      await withViewer(
        (request) => {
          if (request.method === 'POST' && request.path.endsWith(route)) {
            sent.push(request);
            if (sent.length === 1) throw new Error('connection lost');
            return { ok: true };
          }
          if (request.path.endsWith('/threads'))
            return { items: [{ id: 't_1', anchor_id: 'whole', rev: 5, resolved_at: null }], messages: [] };
          if (request.path.endsWith('/anchors')) return { anchor_id: 'whole' };
          return { items: [] };
        },
        async ({ window, show, click }) => {
          await show('?mode=' + mode);
          const find = () => window.document.querySelector(selector + ' :is(input,textarea)');
          await until(find);
          const input = find()!;
          input.value = '内容';
          const before = window.document.querySelector(selector + ' button')!;
          before.click();
          await until(() => sent.length === 1 && !before.disabled);
          assert.equal(input.value, '内容');
          click(selector + ' button');
          await until(() => sent.length === 2 && !before.disabled);
          assert.ok(sent[0].key);
          assert.equal(sent[0].key, sent[1].key);
          assert.deepEqual(sent[0].body, sent[1].body);
          await until(find);
          find()!.value = '内容';
          click(selector + ' button');
          await until(() => sent.length === 3);
          assert.notEqual(sent[1].key, sent[2].key);
        }
      );
    });
  }

  it('inserts earlier replies after the initial message without removing the reply draft', async () => {
    await withViewer(
      ({ path }) =>
        path.endsWith('/threads')
          ? {
              items: [{ id: 't', anchor_id: 'whole', rev: 1, resolved_at: null }],
              messages: [
                { id: 'm_t', thread_id: 't', body: 'first' },
                { id: 'new', thread_id: 't', body: 'latest' },
              ],
              next_before_message: 'new',
            }
          : path.endsWith('/threads?before_message=new')
            ? { items: [], messages: [{ id: 'old', thread_id: 't', body: 'earlier' }] }
            : { items: [] },
      async ({ window, show }) => {
        await show('?mode=review');
        const find = () => [...window.document.querySelectorAll('button')].find((b) => b.textContent === '以前の返信を表示');
        await until(find);
        const draft = window.document.querySelector('[data-reply] input')!;
        draft.value = '入力中';
        find()!.click();
        await until(() => !find());
        assert.deepEqual(
          [...window.document.querySelectorAll('[data-messages] p')].map((p) => p.textContent?.split('：')[1]),
          ['first', 'earlier', 'latest']
        );
        assert.ok(draft.isConnected);
        assert.equal(draft.value, '入力中');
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

  it('selects a shape or region from the keyboard using the same review target as a click', async () => {
    for (const edit of [true, false]) {
      await withViewer(
        ({ path }) => {
          if (path.endsWith('/manifest')) return { pages: [{ pageId: 'p_a', elements: [{ id: 'e_next', bounds: [155, 75, 10, 10] }] }] };
          if (path.endsWith('/anchors')) return { anchor_id: 'a_keyboard' };
          return { items: [], messages: [] };
        },
        async ({ window, show, get, calls, click }) => {
          await show('?mode=review');
          await until(() => window.document.querySelector('[data-new-thread]'));
          const img = get('.diagram-preview img');
          assert.equal(img.tabIndex, 0);
          Object.assign(img, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }) });
          img.focus();
          const key = (key: string) => img.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
          key('ArrowRight');
          assert.ok(window.document.querySelector('[data-preview-cursor]'));
          key('Enter');
          await until(() => window.document.querySelector('[data-diagram-focus]'));
          assert.ok(!window.document.querySelector('[data-preview-cursor]'));
          Object.assign(get('[data-new-thread] textarea'), { value: '確認' });
          click('[data-new-thread] button');
          await until(() => calls.some((r) => r.method === 'POST' && r.path.endsWith('/threads')));
          assert.deepEqual(calls.find((r) => r.path.endsWith('/anchors'))?.body, {
            rev: 5,
            target: edit
              ? { kind: 'element', pageId: 'p_a', elementId: 'e_next' }
              : { kind: 'region', pageId: 'p_a', bounds: [150, 70, 20, 20] },
          });
          if (!edit) assert.ok(!calls.some((r) => r.path.includes('/blobs/')));
        },
        edit
      );
    }
  });

  it('discards responses after switching mode and does not fetch later cursors after leaving progress', async () => {
    const body = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const response = Response.json({ items: [issue(9, 'a_9', 1, 7)], next_cursor: 'later' });
    const read = response.json.bind(response);
    response.json = async <T>() => {
      reading.resolve();
      await body.promise;
      return read<T>();
    };
    await withViewer(
      ({ path }) => (path.endsWith('/issues') ? response : { items: [], messages: [] }),
      async ({ window, calls, show, get, click }) => {
        await show('?mode=progress');
        await reading.promise;
        click('[data-review]');
        await until(() => window.document.querySelector('[data-new-thread]'));
        body.resolve();
        await pause();
        assert.doesNotMatch(get('[data-inspector]').textContent ?? '', /DEMO-9/);
        assert.ok(!calls.some((r) => r.path.includes('later') || r.path.endsWith('/resolve')));
      }
    );
  });

  it('detects changes to icon glyphs, connector label positions and stacking order', async () => {
    const { sceneChanges } = await import(modeModule);
    const rect = { kind: 'rect', id: 'a', box: [0, 0, 32, 32], icon: 'mdi:database' };
    const edge = { kind: 'connector', id: 'b', from: [0, 0], to: [50, 0] };
    const scene = (...elements: unknown[]) => ({ schema: 1, pages: [{ id: 'p', elements }] });
    const original = scene(rect, edge);
    const diff = sceneChanges(original, scene({ ...rect, icon: 'bi:cloud' }, { ...edge, labelAt: 0.25 })).changes;
    assert.deepEqual(diff.get('a'), ['スタイル']);
    assert.deepEqual(diff.get('b'), ['位置']);
    assert.deepEqual(sceneChanges(original, scene({ ...rect, icon: undefined }, { ...edge, labelAt: 0.5 })).changes.get('a'), ['スタイル']);
    assert.equal(sceneChanges(original, scene(rect, { ...edge, labelAt: 0.5 })).changes.size, 0);
    assert.deepEqual(sceneChanges(original, scene(edge, rect)).changes.get('b'), ['位置']);
    const added = scene({ ...rect, id: 'c' }, rect, edge);
    assert.deepEqual([...sceneChanges(original, added).changes], [['c', ['追加']]]);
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

describe('diagram generation from the board', () => {
  const board = {
    items: [{ id: 'd_existing', kind: 'personal', format: 'scene', title: '既存の図', head: 0, updated_at: '2026-02-03 04:05:06' }],
  };
  const endpoint = '/api/ai/diagram';
  const plan = {
    title: '申請 <img src=x>',
    kind: 'flow',
    nodes: [
      { id: 'a', label: '申請' },
      { id: 'b', label: '確認' },
    ],
    edges: [{ from: 'a', to: 'b' }],
  };

  it('keeps pagination tied to the visible search and cancels its button during a scope change', async () => {
    let resolveTrash!: (answer: unknown) => void;
    const trash = new Promise((resolve) => {
      resolveTrash = resolve;
    });
    await withViewer(
      ({ path }) => (path.includes('archived=1') ? trash : { ...board, next_cursor: 'page2' }),
      async ({ window, get, show, click, calls }) => {
        await show('', 7, '');
        const q = get('input[name=q]');
        assert.ok(q instanceof window.HTMLInputElement);
        q.value = 'まだ未送信';
        click('[data-more]');
        await until(() => window.document.querySelectorAll('.diagram-list article').length === 2);
        assert.equal(calls.at(-1)?.path, '/api/diagrams?cursor=page2');
        const stale = get('[data-more]');
        click('[data-scope=archived]');
        assert.equal(stale.isConnected, false);
        stale.click();
        resolveTrash({ items: [] });
        await until(() => get('.diagram-list').textContent?.includes('条件に合う図がありません'));
        assert.equal(calls.filter((r) => r.path.includes('cursor=')).length, 1);
      }
    );
  });

  it('groups draw.io changes in a single disclosure and keeps file errors next to the optional PNG', async () => {
    await withViewer(
      () => board,
      async ({ window, show, get, click }) => {
        await show('', 7, '');
        const attach = (selector: string, file: File) => {
          const input = get(selector);
          Object.defineProperty(input, 'files', { value: [file], configurable: true });
          input.dispatchEvent(new window.Event('change'));
        };
        const cells = Array.from(
          { length: 6 },
          (_, i) =>
            `<mxCell id="c${i}" parent="1" vertex="1" style="rounded=1;shadow=1;dashed=1"><mxGeometry width="80" height="40"/></mxCell>`
        ).join('');
        const xml = `<mxfile><diagram name="受付" id="pg"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram></mxfile>`;
        attach('#diagram-open-file', new File([xml], '受付.drawio'));
        await until(() => window.document.querySelector('[data-convert]:enabled'));
        const notes = get('.drawio-notes');
        assert.match(notes.textContent ?? '', /影を省略 6件、破線を省略 6件/);
        assert.doesNotMatch(get('.diagram-import').textContent ?? '', /rounded|shadow|dashed|セルID|再現できない/);
        assert.equal(get('[data-page]').hidden, true);
        assert.equal(get('[data-original]').parentElement!.hidden, true);
        click('.drawio-notes summary');
        await until(() => notes.querySelector('dd'));
        assert.equal(notes.querySelectorAll('dt').length, 2);
        assert.match(notes.querySelector('dd')!.textContent ?? '', /受付.*pg.*c0、c1、c2、c3、c4、c5/);
        attach('[data-png-file]', new File(['bad'], 'invalid.png'));
        await until(() => get('.drawio-attachment [role=alert]').textContent);
        assert.match(get('.drawio-attachment [role=alert]').textContent ?? '', /別のPNG/);
        assert.equal(get('[data-keep]').matches(':disabled'), true);
        assert.equal(get('[data-convert]').matches(':disabled'), true);
        click('[data-remove]');
        assert.equal(get('.drawio-attachment [role=alert]').textContent, '');
        assert.equal(get('[data-keep]').matches(':disabled'), false);
        assert.equal(get('[data-convert]').matches(':disabled'), false);
      }
    );
  });

  it('keeps the import destination and ignores an earlier file that finishes late', async () => {
    const jobs: Array<(title: string) => void> = [];
    class ImportWorker {
      onmessage?: (event: unknown) => void;
      terminate() {}
      postMessage() {
        jobs.push((name) =>
          this.onmessage?.({
            data: {
              result: {
                format: 'drawio',
                scene: { schema: 1, pages: [{ id: 'p_1', name, elements: [] }] },
                manifest: { pages: [] },
                warnings: [],
                assets: [],
                source: new Uint8Array(),
              },
            },
          })
        );
      }
    }
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
    Object.defineProperty(globalThis, 'Worker', { value: ImportWorker, configurable: true });
    try {
      await withViewer(
        ({ path, method }) => (method === 'POST' && path === '/api/diagrams' ? { diagram: { id: 'd_1', head: 1 } } : board),
        async ({ window, show, get, click, calls }) => {
          await show('', 7, '');
          const select = get('select[name=destination]');
          assert.ok(select instanceof window.HTMLSelectElement);
          select.add(new window.Option('共有先', '47'));
          const picker = get('#diagram-open-file');
          function choose(name: string) {
            Object.defineProperty(picker, 'files', { value: [new File(['content'], name + '.drawio')], configurable: true });
            picker.dispatchEvent(new window.Event('change'));
          }
          choose('old');
          await until(() => jobs.length === 1);
          choose('new');
          await until(() => jobs.length === 2);
          select.value = '47';
          select.dispatchEvent(new window.Event('change'));
          jobs[1]('second');
          await until(() => window.document.querySelector('[data-keep]:not(:disabled)'));
          jobs[0]('first');
          await pause();
          assert.equal(get('h1').textContent, 'new');
          assert.match(get('.diagrams-header').textContent ?? '', /個人用/);
          click('[data-keep]');
          await until(() => calls.some((r) => r.method === 'POST' && r.path === '/api/diagrams'));
          assert.deepEqual(calls.find((r) => r.method === 'POST' && r.path === '/api/diagrams')?.body, {
            personal: true,
            format: 'drawio',
            title: 'new',
            write_mode: 'single',
          });
          await pause();
        }
      );
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'Worker', descriptor);
      else Reflect.deleteProperty(globalThis, 'Worker');
    }
  });

  it('requires an explicit request, previews without creating a diagram and disables stale results', async () => {
    let attempt = 0;
    await withViewer(
      ({ path }) => {
        if (path !== endpoint) return board;
        if (++attempt === 1) return Response.json({ error: { message: 'もう一度生成してください。' } }, { status: 502 });
        return { plan };
      },
      async ({ window, show, get, click, calls }) => {
        const doc = window.document;
        doc.body.dataset.ai = 'on';
        await show('?ai=1', 7, '');
        assert.equal(get('[data-ai-diagram]').textContent?.trim(), 'AIで作図');
        assert.equal(get('.diagram-connect').getAttribute('href'), '/connect');
        assert.ok(get('.generator-preview [data-use]').hasAttribute('disabled'));
        assert.equal(get('.generator-preview header span').textContent, '見本');
        click('dialog [data-example=flow]');
        const input = doc.querySelector('dialog textarea')!;
        assert.ok(input.value.includes('上司'));
        input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true }));
        assert.ok(calls.every((r) => r.method === 'GET'));
        const submit = 'dialog [type=submit]';
        click(submit);
        await until(() => !get('dialog [role=alert]').hidden);
        assert.match(get('dialog [role=alert]').textContent ?? '', /もう一度生成/);
        assert.ok(get('dialog [data-use]').hasAttribute('disabled'));
        click(submit);
        await until(() => doc.querySelector('dialog [data-use]:enabled'));
        assert.equal(get('.generator-preview header strong').textContent, plan.title);
        assert.equal(doc.querySelector('dialog img'), null);
        assert.match(get('dialog canvas').getAttribute('aria-label') ?? '', /申請、確認/);
        click('dialog [data-connections]');
        assert.equal(get('dialog .generator-viewport').hidden, true);
        assert.match(get('dialog .generator-connections li').textContent ?? '', /申請.*確認/s);
        click('dialog [data-connections]');
        assert.equal(get('dialog .generator-viewport').hidden, false);
        const post = { path: endpoint, method: 'POST', body: { kind: 'flow', prompt: input.value } };
        input.value += '修正';
        input.dispatchEvent(new window.Event('input'));
        assert.ok(get('dialog [data-use]').hasAttribute('disabled'));
        assert.match(get('.generator-preview [role=status]').textContent ?? '', /変わりました/);
        click('#modal-close-btn');
        assert.deepEqual(
          calls.filter((call) => call.method !== 'GET'),
          [post, post]
        );
        assert.ok(!doc.querySelector('dialog[open]'));
      }
    );
  });

  it('keeps literal text conversion local when the assistant is unavailable', async () => {
    await withViewer(
      () => board,
      async ({ window, show, get, click, calls }) => {
        window.document.body.dataset.ai = 'off';
        await show('', 7, '');
        assert.equal(get('[data-ai-diagram]').textContent?.trim(), 'テキストから作図');
        click('[data-ai-diagram]');
        click('dialog [data-example=flow]');
        click('dialog [type=submit]');
        await until(() => window.document.querySelector('dialog [data-use]:enabled'));
        assert.match(get('dialog canvas').getAttribute('aria-label') ?? '', /内容を確認する/);
        assert.ok(calls.every((request) => request.method === 'GET'));
      }
    );
  });

  it('discards the result when the user leaves a pending generation', async () => {
    let finish!: (value: unknown) => void;
    const response = new Promise((resolve) => {
      finish = resolve;
    });
    await withViewer(
      ({ path }) => (path === endpoint ? response : board),
      async ({ window, show, get, click, calls }) => {
        window.document.body.dataset.ai = 'on';
        await show('?ai=1', 7, '');
        click('dialog [data-example=flow]');
        click('dialog [type=submit]');
        await until(() => calls.some((call) => call.path === endpoint));
        assert.equal(get('.generator-preview').getAttribute('aria-busy'), 'true');
        click('#modal-close-btn');
        click('[data-ai-diagram]');
        finish({ plan });
        await pause();
        assert.equal(get('.generator-preview header span').textContent, '見本');
        assert.ok(get('dialog [data-use]').hasAttribute('disabled'));
        assert.equal(calls.filter((call) => call.method === 'POST').length, 1);
      }
    );
  });
});
