import { it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// Client modules use their own DOM tsconfig.
const apiPath = '../../src/api.ts';
const boardPath = '../../src/views/board.ts';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const updated = '2026-05-13 09:20:00';

interface Board {
  window: JSDOM['window'];
  $: (selector: string) => JSDOM['window']['document']['body'];
  pages: number[];
  writes: { path: string; method: string; body: unknown }[];
  drag: (key: string, id: number) => Promise<void>;
  reload: () => Promise<void>;
}

async function withBoard(check: (board: Board) => Promise<void>, failWrites = false, duplicatePost = false) {
  const { window } = new JSDOM('<main></main>', { url: 'https://tasklog.example/projects/TASK/board' });
  const { document, Element, HTMLElement, FormData } = window;
  const { state } = await import(apiPath);
  const { user, projectMeta } = state;
  const members = [
    { id: 5, name: '佐藤' },
    { id: 8, name: '山田' },
  ];
  const categories = [
    { id: 1, name: 'UI' },
    { id: 2, name: 'API' },
  ];
  const issues = [
    { id: 3, issue_key: 'TASK-3', summary: 'ログイン画面', status_id: 10, updated_at: updated },
    { id: 2, issue_key: 'TASK-2', summary: '検索画面', status_id: 20, assignee_id: 8, assignees: [members[1]], category_id: 1 },
    {
      id: 1,
      issue_key: 'TASK-1',
      summary: '検索結果の表示',
      status_id: 10,
      assignee_id: 5,
      assignees: members,
      category_id: 1,
      categories,
    },
  ];
  const pages: number[] = [];
  const writes: Board['writes'] = [];
  const send = async (path: string, { method, body }: RequestInit) => {
    if (method === 'GET') {
      const query = new URL(path, window.location.href).searchParams;
      assert.equal(query.get('limit'), '500');
      const offset = Number(query.get('offset'));
      pages.push(offset);
      return Response.json({ issues: issues.slice(offset, offset + 2), total: issues.length });
    }
    const change = typeof body === 'string' ? JSON.parse(body) : null;
    writes.push({ path, method: String(method), body: change });
    if (failWrites) return Response.json({ error: '保存に失敗しました' }, { status: 503 });
    if (method === 'POST' && duplicatePost) {
      const issue = issues[0];
      Object.assign(issue, { summary: '再取得した件名', status_id: change.status_id });
      return Response.json({ issue: { ...issue, summary: 'POST応答の件名' } });
    }
    const issue = issues.find((i) => path.endsWith('/' + i.issue_key))!;
    Object.assign(issue, { status_id: change.status_id, updated_at: '2026-05-13 09:21:00' });
    return Response.json({ issue });
  };
  const globals = { window, document, Element, HTMLElement, FormData, fetch: send };
  const saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  try {
    Object.assign(globalThis, globals);
    state.user = members[1];
    state.projectMeta = {
      members,
      categories,
      issueTypes: [],
      milestones: [],
      statuses: [
        { id: 10, name: '未対応', is_closed: 0 },
        { id: 20, name: '対応中', is_closed: 0 },
      ],
    };
    const { renderBoard } = await import(boardPath);
    const $ = (selector: string) => document.querySelector(selector)!;
    const reload = () => renderBoard($('main'), 'TASK');
    const drag = async (key: string, id: number) => {
      const dataTransfer = { setData() {}, effectAllowed: '', dropEffect: '' };
      const fire = (type: string) => Object.assign(new window.MouseEvent(type, { bubbles: true, cancelable: true }), { dataTransfer });
      const source = $(`[data-issue-key="${key}"]`);
      source.dispatchEvent(fire('dragstart'));
      const zone = $(`[data-drop-status="${id}"]`);
      zone.dispatchEvent(fire('dragover'));
      zone.dispatchEvent(fire('drop'));
      source.dispatchEvent(fire('dragend'));
      await tick();
    };
    await reload();
    await check({ window, $, pages, writes, drag, reload });
  } finally {
    Object.assign(state, { user, projectMeta });
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    window.close();
  }
}

it('filters all loaded pages locally, matching secondary assignees and categories and resetting the counts', async () => {
  await withBoard(async ({ window, $, pages }) => {
    const counts = () => [10, 20].map((id) => Number($(`[data-status-id="${id}"] .board-count-pill`).textContent));
    const search = async (value: string) => {
      $('#b-keyword').value = value;
      $('#b-keyword').dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
    };
    assert.deepEqual(counts(), [2, 1]);
    await search('検索');
    assert.deepEqual(counts(), [1, 1]);
    await search('task-3');
    assert.deepEqual(counts(), [1, 0]);
    await search('存在しない件名');
    assert.deepEqual(counts(), [0, 0]);
    $('#board-clear').click();
    $('#b-assignee-me').click();
    assert.deepEqual(counts(), [1, 1]);
    $('#b-cat').value = '2';
    $('#b-cat').dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.deepEqual(counts(), [1, 0]);
    $('#board-clear').click();
    assert.deepEqual(counts(), [2, 1]);
    assert.deepEqual(pages, [0, 2]);
  });
});

it('keeps a quick-add draft when filters and columns are toggled without another fetch', async () => {
  await withBoard(async ({ window, $, pages, writes }) => {
    const toggle = '[data-status-id="10"] [data-collapse]';
    const input = '[data-status-id="10"] input[name="summary"]';
    $('[data-quick-add-st="10"]').click();
    $(input).value = '編集中の件名';
    $(input).dispatchEvent(new window.Event('input', { bubbles: true }));
    $(toggle).click();
    assert.equal($(toggle).getAttribute('aria-expanded'), 'false');
    $('#board-toggle-filter').click();
    assert.equal($('#board-filters').hidden, true);
    $('#board-toggle-filter').click();
    assert.equal($('#board-filters').hidden, false);
    $('#b-assignee-me').click();
    $(toggle).click();
    await tick();
    assert.equal($(toggle).getAttribute('aria-expanded'), 'true');
    assert.equal($(input).value, '編集中の件名');
    assert.deepEqual(pages, [0, 2]);
    assert.equal(writes.length, 0);
  });
});

it('keeps manual order locally and moves the card using the returned version without reloading every page', async () => {
  await withBoard(async ({ $, writes, pages, drag, reload }) => {
    const first = () => $('[data-status-id="10"] .board-card').dataset.issueKey;
    assert.equal(first(), 'TASK-3');
    await drag('TASK-3', 10);
    assert.equal(first(), 'TASK-1');
    assert.equal(writes.length, 0);
    await reload();
    assert.equal(first(), 'TASK-1');
    await drag('TASK-3', 20);
    assert.ok($('[data-status-id="20"] [data-issue-key="TASK-3"]'));
    assert.equal($('[data-status-id="10"] .board-count-pill').textContent, '1');
    await drag('TASK-3', 10);
    assert.deepEqual(writes[1].body, { status_id: 10, expected_updated_at: '2026-05-13 09:21:00' });
    assert.deepEqual(pages, [0, 2, 0, 2]);
  });
});

it('keeps a card in its original status if a cross-column move fails', async () => {
  await withBoard(async ({ window, $, writes, drag }) => {
    await drag('TASK-3', 20);
    assert.deepEqual(writes, [{ path: '/api/issues/TASK-3', method: 'PATCH', body: { status_id: 20, expected_updated_at: updated } }]);
    assert.ok($('[data-status-id="10"] [data-issue-key="TASK-3"]'));
    assert.equal(window.document.querySelector('.dragging, .drag-over'), null);
  }, true);
});

it('retains the summary and column on a failed quick add', async () => {
  await withBoard(async ({ $, window, writes }) => {
    $('[data-quick-add-st="20"]').click();
    $('.board-quick input').value = '新しい課題';
    $('.board-quick form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    assert.deepEqual(writes, [{ path: '/api/projects/TASK/issues', method: 'POST', body: { status_id: 20, summary: '新しい課題' } }]);
    assert.equal($('.board-quick input').value, '新しい課題');
    assert.equal($('.board-quick [type=submit]').disabled, false);
    assert.equal($('.board-quick [role=alert]').textContent, '保存に失敗しました');
  }, true);
});

it('reloads an existing issue instead of duplicating it after quick add', async () => {
  for (const status of [10, 20]) {
    await withBoard(
      async ({ $, window, pages }) => {
        $(`[data-quick-add-st="${status}"]`).click();
        $('.board-quick input').value = '新しい課題';
        $('.board-quick form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await tick();
        const matches = window.document.querySelectorAll('[data-issue-key="TASK-3"]');
        assert.equal(matches.length, 1);
        assert.ok($(`[data-status-id="${status}"] [data-issue-key="TASK-3"]`).textContent.includes('再取得した件名'));
        assert.equal($('[data-status-id="10"] .board-count-pill').textContent, status === 10 ? '2' : '1');
        assert.equal($('[data-status-id="20"] .board-count-pill').textContent, status === 10 ? '1' : '2');
        assert.equal($('.board-total').textContent, '3件');
        assert.deepEqual(pages, [0, 2, 0, 2]);
      },
      false,
      true
    );
  }
});
