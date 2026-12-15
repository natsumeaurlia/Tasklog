import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as exportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as issueTypesRoute from '../../routes/api/projects/[key]/issue-types/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as statusRoute from '../../routes/api/projects/[key]/statuses/[id].ts';
import * as statusesRoute from '../../routes/api/projects/[key]/statuses/index.ts';
import * as statusOrderRoute from '../../routes/api/projects/[key]/statuses/order.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// Computed paths keep the root type check out of client modules, which have their own tsconfig with DOM types.
const apiModulePath = '../../src/api.ts';
const boardModulePath = '../../src/views/board.ts';
const listsModulePath = '../../src/views/settings-lists.ts';
const settingsModulePath = '../../src/views/settings.ts';

async function withDom(html: string, fn: (win: JSDOM['window'], calls: { url: string; method: string; body: unknown }[]) => Promise<void>) {
  const { window } = new JSDOM(html);
  const calls: { url: string; method: string; body: unknown }[] = [];
  const prev = {
    fetch: globalThis.fetch,
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    FormData: Object.getOwnPropertyDescriptor(globalThis, 'FormData'),
    confirm: Object.getOwnPropertyDescriptor(globalThis, 'confirm'),
    sanitize: Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize'),
  };
  Object.assign(globalThis, { window, document: window.document, FormData: window.FormData, confirm: () => true });
  Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
  try {
    await fn(window, calls);
  } finally {
    globalThis.fetch = prev.fetch;
    for (const key of ['window', 'document', 'FormData', 'confirm'] as const) {
      const desc = prev[key];
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    if (prev.sanitize) Object.defineProperty(DOMPurify, 'sanitize', prev.sanitize);
    else Reflect.deleteProperty(DOMPurify, 'sanitize');
  }
}

describe('board filtering and category pills', () => {
  it('omits hidden columns and their issues, routes unassigned issues to the first visible column, and renders category pills', async () => {
    await withDom('<main></main><div id="toast-root"></div>', async (win, calls) => {
      const { state } = await import(apiModulePath);
      const { renderBoard } = await import(boardModulePath);
      const prevMeta = state.projectMeta;
      state.projectMeta = {
        issueTypes: [{ id: 1, name: 'タスク' }],
        categories: [{ id: 1, name: 'UI', color: '#00836B' }],
        milestones: [],
        members: [],
        statuses: [
          { id: 10, name: '下書き', color: '#999999', is_closed: 0, hidden_on_board: 1 },
          { id: 11, name: '対応中', color: '#3E63DD', is_closed: 0, hidden_on_board: 0 },
          { id: 12, name: '完了', color: '#30A46C', is_closed: 1, hidden_on_board: 1 },
        ],
      };
      const issues = [
        { issue_key: 'TASK-1', summary: '非表示列の課題', status_id: 10, category_name: 'UI', category_color: '#00836B' },
        { issue_key: 'TASK-2', summary: '表示課題', status_id: 11, category_name: 'UI', category_color: '#00836B' },
        { issue_key: 'TASK-3', summary: '状態欠損', status_id: 999, category_name: null, category_color: null },
      ];
      globalThis.fetch = (async (url: string) => {
        calls.push({ url, method: 'GET', body: null });
        return Response.json({ issues, total: issues.length });
      }) as typeof fetch;

      try {
        const main = win.document.querySelector('main');
        await renderBoard(main, 'TASK');
        const cols = [...main.querySelectorAll('.board-col')].map((el: { getAttribute: (n: string) => string | null }) =>
          el.getAttribute('data-status-id')
        );
        assert.deepEqual(cols, ['11']);
        assert.equal(main.querySelector('[data-issue-key="TASK-1"]'), null);
        assert.ok(main.querySelector('[data-issue-key="TASK-2"]'));
        assert.ok(main.querySelector('[data-issue-key="TASK-3"]'));
        const pill = main.querySelector('.pill-cat-board');
        assert.equal(pill?.textContent, 'UI');
        assert.ok(pill?.getAttribute('style')?.includes('--pill:#00836B'));

        state.projectMeta.statuses = state.projectMeta.statuses.map((s: { hidden_on_board: number }) => ({ ...s, hidden_on_board: 1 }));
        await renderBoard(main, 'TASK');
        assert.equal(main.querySelectorAll('.board-col').length, 0);
        assert.ok(main.textContent.includes('ボードに表示する状態がありません'));
      } finally {
        state.projectMeta = prevMeta;
      }
    });
  });
});

describe('settings list interactions', () => {
  type Row = { id: number; name: string; color: string; is_closed: number; hidden_on_board: number };
  type Call = { url: string; method: string; body: Record<string, unknown> | null };
  // The root type check has no DOM types, so the nodes of the page are untyped here.
  type Page = JSDOM['window']['document'];
  type Lists = {
    win: JSDOM['window'];
    host: Page['body'];
    /** What the server holds. */
    rows: Row[];
    calls: Call[];
    /** Reads a project and draws its page, as opening the settings or changing the tab does. */
    render: (key?: string, into?: Page['body']) => Promise<{ statuses: Row[]; categories: Row[] }>;
    /** Makes the next request wait; the returned function lets it through, or answers it with a 500. */
    hold: () => (fail?: boolean) => void;
  };
  const row = (id: number, name: string): Row => ({ id, name, color: '#3a9', is_closed: 0, hidden_on_board: 0 });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  // TASK is project 1 under any name a URL may give it; OTHER is project 2.
  const projectIdOf = (key: string) => (key === 'OTHER' ? 2 : 1);
  const names = (host: Page['body']) =>
    [...host.querySelectorAll('[data-list="status"] [data-row] td:first-child')].map((td: { textContent: string }) => td.textContent);

  /** The status list over a server that keeps `rows` and answers as the routes do. */
  async function withLists(rows: Row[], fn: (lists: Lists) => Promise<void>) {
    await withDom('<div id="host"></div><div id="toast-root"></div>', async (win) => {
      const { bindSettingsLists, readProject, statusTableHtml } = await import(listsModulePath);
      const host = win.document.querySelector('#host');
      const calls: Call[] = [];
      const gates: Promise<boolean>[] = [];
      const releases: ((fail: boolean) => void)[] = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const call = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body as string) : null };
        calls.push(call);
        if (await gates.shift()) return Response.json({ error: { message: '失敗' } }, { status: 500 });
        if (call.method === 'GET') {
          const key = call.url.split('/').at(-1);
          const id = projectIdOf(key!);
          return Response.json({ project: { id, project_key: id === 1 ? 'TASK' : key }, statuses: id === 1 ? rows : [], categories: [] });
        }
        const target = rows.find((r) => call.url.endsWith(`/statuses/${r.id}`));
        if (call.method === 'PATCH') Object.assign(target!, call.body);
        if (call.method === 'DELETE') rows.splice(rows.indexOf(target!), 1);
        if (call.method === 'PUT') {
          const ids: number[] = call.body!.ids;
          if (ids.length !== rows.length || rows.some((r) => !ids.includes(r.id)))
            return Response.json({ error: { code: 'CONFLICT', message: '失敗' }, current: rows }, { status: 409 });
          rows.sort((x, y) => ids.indexOf(x.id) - ids.indexOf(y.id));
        }
        if (call.method === 'POST') rows.push({ ...row(rows.length + 1, ''), ...call.body });
        return Response.json({ statuses: rows });
      }) as typeof fetch;
      const render = async (key = 'TASK', into = host) => {
        const meta = await readProject(key, projectIdOf(key));
        into.innerHTML = `<form id="add-status-form"><input name="name" /><input name="color" value="#687076" /></form>${statusTableHtml(meta.statuses)}`;
        bindSettingsLists(into, key, projectIdOf(key));
        return meta;
      };
      const hold = () => {
        gates.push(new Promise((r) => releases.push(r)));
        const release = releases.at(-1)!;
        return (fail = false) => release(fail);
      };
      try {
        await fn({ win, host, rows, calls, render, hold });
      } finally {
        // A project's line of saves outlives the test: a request left waiting would stop the tests after it.
        for (const release of releases) release(false);
        await settle();
      }
    });
  }
  const fire = (win: JSDOM['window'], el: Page['body'], type: string) =>
    el.dispatchEvent(new win.Event(type, { bubbles: true, cancelable: true }));
  const toggle = (lists: Lists, id: number) => {
    const box = lists.host.querySelector(`[data-row="status:${id}"] [data-status-hidden]`)!;
    box.checked = !box.checked;
    fire(lists.win, box, 'change');
    return box;
  };

  it('sends only the fields an edit changed and draws the row from the answer, without reading the project again', async () => {
    await withLists([{ ...row(5, 'レビュー'), color: '#3a9' }], async (lists) => {
      const meta = await lists.render();
      lists.host.querySelector('[data-row="status:5"] [data-edit]').click();
      const form = lists.host.querySelector('[data-edit-form]');
      assert.equal(form.querySelector('input[name="color"]')!.value, '#33aa99');
      form.querySelector('input[name="name"]')!.value = '確認中';
      const answer = lists.hold();
      fire(lists.win, form, 'submit');
      assert.deepEqual(
        [...form.querySelectorAll('button, input')].map((el) => el.disabled),
        [true, true, true, true, true],
        'the form takes no second save while the first is on its way'
      );
      answer();
      await settle();
      assert.deepEqual(lists.calls.slice(1), [{ url: '/api/projects/TASK/statuses/5', method: 'PATCH', body: { name: '確認中' } }]);
      assert.deepEqual(
        [names(lists.host), meta.statuses[0].name, lists.host.querySelector('[data-edit-form]')],
        [['確認中'], '確認中', null]
      );
    });
  });

  it('keeps a failed change out of the list, and leaves the row and its form usable', async () => {
    await withLists([row(5, 'レビュー')], async (lists) => {
      await lists.render();
      let answer = lists.hold();
      const box = toggle(lists, 5);
      assert.equal(box.disabled, true);
      answer(true);
      await settle();
      const drawn = lists.host.querySelector('[data-status-hidden]')!;
      assert.deepEqual([drawn.checked, drawn.disabled, lists.calls.length], [false, false, 2]);

      lists.host.querySelector('[data-edit]').click();
      const form = lists.host.querySelector('[data-edit-form]');
      const name = form.querySelector('input[name="name"]')!;
      name.value = '確認中';
      answer = lists.hold();
      fire(lists.win, form, 'submit');
      answer(true);
      await settle();
      assert.deepEqual(
        [lists.host.querySelector('[data-edit-form] input[name="name"]') === name, name.value, name.disabled],
        [true, '確認中', false]
      );
    });
  });

  it('holds a row whose save is on its way across a redraw of the page, so its changes reach the server in order', async () => {
    await withLists([row(5, 'レビュー')], async (lists) => {
      await lists.render();
      const read = lists.hold();
      const page = lists.render();
      const answer = lists.hold();
      toggle(lists, 5);
      read();
      const meta = await page;
      await settle();
      const redrawn = lists.host.querySelector('[data-status-hidden]')!;
      assert.deepEqual(
        [redrawn.disabled, lists.calls.map((c) => c.method)],
        [true, ['GET', 'GET', 'PATCH']],
        'the new checkbox cannot send a second request beside the first'
      );
      answer();
      await settle();
      assert.deepEqual([meta.statuses[0].hidden_on_board, lists.host.querySelector('[data-status-hidden]')!.checked], [true, true]);

      toggle(lists, 5);
      await settle();
      assert.deepEqual(
        lists.calls.slice(2).map((c) => c.body),
        [{ hidden_on_board: true }, { hidden_on_board: false }]
      );
      assert.equal(lists.host.querySelector('[data-status-hidden]')!.checked, false);
    });
  });

  it('reads the page after the saves asked for before it, so a row being added is drawn once', async () => {
    await withLists([row(1, 'A')], async (lists) => {
      await lists.render();
      const answer = lists.hold();
      const add = lists.host.querySelector('#add-status-form')!;
      add.querySelector('input[name="name"]')!.value = 'B';
      fire(lists.win, add, 'submit');
      const page = lists.render();
      await settle();
      assert.deepEqual(
        lists.calls.map((c) => c.method),
        ['GET', 'POST'],
        'the page is not read while the row is being added'
      );
      answer();
      await page;
      await settle();
      assert.deepEqual(
        [lists.calls.map((c) => c.method), names(lists.host)],
        [
          ['GET', 'POST', 'GET'],
          ['A', 'B'],
        ]
      );
    });
  });

  it('moves across several rows only on a grip drop and leaves cancelled drags unsaved', async () => {
    await withLists([row(1, 'A'), row(2, 'B'), row(3, 'C')], async (lists) => {
      const { host, win, calls } = lists;
      await lists.render();
      const body = host.querySelector('[data-list]');
      // jsdom has no layout or pointer capture. Hit testing points to the last row.
      body.setPointerCapture = () => {};
      body.hasPointerCapture = () => false;
      const last = body.lastElementChild;
      win.document.elementFromPoint = () => last.firstElementChild;
      const pointer = (type: string, target = body) =>
        target.dispatchEvent(new win.PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true }));
      const grip = body.querySelector('[data-grip] svg');
      pointer('pointerdown', body.querySelector('[data-edit]'));
      pointer('pointerup');
      for (const end of ['Escape', 'pointercancel', 'pointerup']) {
        pointer('pointerdown', grip);
        pointer('pointermove');
        assert.equal(last.dataset.insert, 'after');
        assert.equal(calls.length, 1);
        if (end === 'Escape') win.dispatchEvent(new win.KeyboardEvent('keydown', { key: end }));
        else pointer(end);
        assert.equal(last.dataset.insert, undefined);
        await settle();
      }
      assert.deepEqual(calls.slice(1), [{ url: '/api/projects/TASK/statuses/order', method: 'PUT', body: { ids: [2, 3, 1] } }]);
      assert.deepEqual(names(host), ['B', 'C', 'A']);
    });
  });

  const moveByKey = ({ host, win }: Pick<Lists, 'host' | 'win'>, row: string, key: 'ArrowUp' | 'ArrowDown') =>
    host
      .querySelector(`[data-row="${row}"] [data-grip]`)
      .dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  it('keeps focus on the grip across keyboard moves and skips moves beyond the ends', async () => {
    await withLists([row(1, 'A'), row(2, 'B')], async (lists) => {
      const { host, win, calls } = lists;
      await lists.render();
      const grip = () => host.querySelector('[data-row="status:1"] [data-grip]');
      assert.equal(host.querySelectorAll('thead th').length, 4);
      grip().focus();
      moveByKey(lists, 'status:1', 'ArrowUp');
      moveByKey(lists, 'status:1', 'ArrowDown');
      await settle();
      assert.deepEqual(names(host), ['B', 'A']);
      assert.equal(win.document.activeElement, grip());
      moveByKey(lists, 'status:1', 'ArrowDown');
      moveByKey(lists, 'status:1', 'ArrowUp');
      await settle();
      assert.equal(win.document.activeElement, grip());
      assert.deepEqual(
        calls.slice(1).map((c) => c.body?.ids),
        [
          [2, 1],
          [1, 2],
        ]
      );
    });
  });

  it('reads another project while a save of this one is on its way, and carries out the moves that waited behind it', async () => {
    await withLists([row(1, 'A'), row(2, 'B'), row(3, 'C')], async (lists) => {
      await lists.render();
      const press = () => moveByKey(lists, 'status:1', 'ArrowDown');
      const answer = lists.hold();
      press();
      press();
      await lists.render('OTHER');
      assert.deepEqual(
        lists.calls.slice(1).map((c) => [c.url, c.body?.ids]),
        [
          ['/api/projects/TASK/statuses/order', [2, 1, 3]],
          ['/api/projects/OTHER', undefined],
        ]
      );
      // The other project is on the page by the time the second move, pressed on the page before it, takes its turn.
      answer();
      await settle();
      assert.deepEqual(lists.calls.at(-1)!.body, { ids: [2, 3, 1] });
      await lists.render();
      assert.deepEqual(names(lists.host), ['B', 'C', 'A']);
    });
  });

  it('shows what another session did from the answer of a delete and from the refusal of an order', async () => {
    await withLists([row(1, 'A'), row(2, 'B'), row(3, 'C')], async (lists) => {
      await lists.render();
      lists.rows.push(row(4, 'D'));
      lists.host.querySelector('[data-row="status:1"] [data-del]').click();
      await settle();
      assert.deepEqual(names(lists.host), ['B', 'C', 'D']);

      lists.rows.push(row(5, 'E'));
      up(lists, 4);
      await settle();
      assert.deepEqual(lists.calls.at(-1)!.body, { ids: [2, 4, 3] });
      assert.deepEqual(
        [names(lists.host), held(lists.rows)],
        [
          ['B', 'C', 'D', 'E'],
          ['B', 'C', 'D', 'E'],
        ],
        'the refused order moved nothing'
      );
      up(lists, 5);
      await settle();
      assert.deepEqual([lists.calls.at(-1)!.body, names(lists.host)], [{ ids: [2, 3, 5, 4] }, ['B', 'C', 'E', 'D']]);
    });
  });

  // Every failure found in these lists was a save on its way meeting something else. Each pair is checked for the same
  // three things: the page and the server hold what the save leaves, no row is left locked, and the next move starts
  // from that order.
  const up = (lists: Lists, id: number) => moveByKey(lists, `status:${id}`, 'ArrowUp');
  // A row as its name, marked when it is hidden on the board: on the page, and on the server.
  const shown = (host: Page['body']) =>
    [...host.querySelectorAll('[data-list="status"] [data-row]')].map(
      (tr: Page['body']) => tr.querySelector('td').textContent + (tr.querySelector('[data-status-hidden]').checked ? ' hidden' : '')
    );
  const held = (rows: Row[]) => rows.map((r) => r.name + (r.hidden_on_board ? ' hidden' : ''));
  // What each save leaves of the rows it finds is written here, not read from the server of the test.
  const SAVES: Record<string, { press: (lists: Lists) => void; leaves: (rows: string[]) => string[] }> = {
    'change of a row': { press: (lists) => void toggle(lists, 1), leaves: ([a, ...rest]) => [`${a} hidden`, ...rest] },
    move: {
      press: (lists) => moveByKey(lists, 'status:1', 'ArrowDown'),
      leaves: ([a, b, ...rest]) => [b, a, ...rest],
    },
    'new row': {
      press: (lists) => {
        const form = lists.host.querySelector('#add-status-form')!;
        form.querySelector('input[name="name"]')!.value = 'N';
        fire(lists.win, form, 'submit');
      },
      leaves: (rows) => [...rows, 'N'],
    },
    delete: { press: (lists) => lists.host.querySelector('[data-row="status:1"] [data-del]').click(), leaves: ([, ...rest]) => rest },
  };
  // The move that waits behind a save takes C one row up.
  const cUp = (rows: string[]) => {
    const at = rows.indexOf('C');
    return [...rows.slice(0, at - 1), 'C', rows[at - 1], ...rows.slice(at + 1)];
  };
  const MEETS: Record<string, (lists: Lists, save: () => void) => Promise<unknown>> = {
    'is refused': async (lists, save) => {
      const answer = lists.hold();
      save();
      answer(true);
    },
    'is refused with a move waiting behind it': async (lists, save) => {
      const answer = lists.hold();
      save();
      up(lists, 3);
      answer(true);
    },
    'has a move waiting behind it': async (lists, save) => {
      const answer = lists.hold();
      save();
      up(lists, 3);
      answer();
    },
    'is answered while the page waits to be read again': async (lists, save) => {
      const answer = lists.hold();
      save();
      const page = lists.render();
      answer();
      await page;
    },
    'is answered after the page was drawn again': async (lists, save) => {
      const read = lists.hold();
      const page = lists.render();
      const answer = lists.hold();
      save();
      read();
      await page;
      await settle();
      answer();
    },
    'is answered after the settings of another project opened': async (lists, save) => {
      const read = lists.hold();
      const other = lists.render('OTHER');
      const answer = lists.hold();
      save();
      read();
      await other;
      answer();
      await settle();
      assert.deepEqual(names(lists.host), [], 'the page of the other project takes no row of this one');
      await lists.render();
    },
  };
  for (const [what, save] of Object.entries(SAVES)) {
    for (const [meets, run] of Object.entries(MEETS)) {
      it(`shows what the server holds when a ${what} ${meets}`, async () => {
        await withLists([row(1, 'A'), row(2, 'B'), row(3, 'C')], async (lists) => {
          const saved = meets.startsWith('is refused') ? ['A', 'B', 'C'] : save.leaves(['A', 'B', 'C']);
          const left = meets.includes('move waiting') ? cUp(saved) : saved;
          await lists.render();
          await run(lists, () => save.press(lists));
          await settle();
          assert.deepEqual([shown(lists.host), held(lists.rows)], [left, left]);
          assert.equal(lists.host.querySelector('[data-row] input:disabled, [data-row] [data-edit]:disabled'), null);
          assert.equal(lists.win.document.querySelector('#toast-root')!.textContent.includes('失敗'), meets.startsWith('is refused'));

          const ids = lists.rows.map((r) => r.id);
          up(lists, ids.at(-1)!);
          await settle();
          assert.deepEqual(lists.calls.at(-1)!.body, { ids: [...ids.slice(0, -2), ids.at(-1), ids.at(-2)] });
        });
      });
    }
  }

  it('draws a save on the page now shown after a page left behind has finished loading', async () => {
    await withLists([row(1, 'A'), row(2, 'B')], async (lists) => {
      await lists.render();
      // The settings of another project were left while their requests were on their way, and finish off the document.
      await lists.render('OTHER', lists.win.document.createElement('div'));
      lists.host.querySelector('[data-row="status:1"] [data-del]').click();
      await settle();
      assert.deepEqual(names(lists.host), ['B']);
    });
  });

  it('draws a renamed category where the server lists it, so the next move starts from the order on the server', async () => {
    await withDom('<div id="host"></div><div id="toast-root"></div>', async (win, calls) => {
      const { bindSettingsLists, categorySettingsHtml, readProject } = await import(listsModulePath);
      const host = win.document.querySelector('#host');
      // Until the list is ordered by hand, the server lists the categories by name.
      const cats = ['A', 'B', 'C'].map((name, i) => ({ id: i + 1, name, color: '' }));
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(init.body as string) : null;
        calls.push({ url: String(url), method: init?.method ?? 'GET', body });
        if (init?.method === 'PATCH')
          Object.assign(
            cats.find((c) => String(url).endsWith(`/${c.id}`))!,
            body
          );
        return Response.json({ statuses: [], categories: [...cats].sort((x, y) => x.name.localeCompare(y.name)) });
      }) as typeof fetch;
      host.innerHTML = categorySettingsHtml((await readProject('CATS', 1)).categories);
      bindSettingsLists(host, 'CATS', 1);
      const shown = () => [...host.querySelectorAll('[data-list="cat"] [data-row] td:first-child')].map((td) => td.textContent.trim());

      host.querySelector('[data-row="cat:1"] [data-edit]').click();
      const form = host.querySelector('[data-edit-form]');
      form.querySelector('input[name="name"]').value = 'D';
      form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(shown(), ['B', 'C', 'D']);

      assert.equal(host.querySelectorAll('thead th').length, 3);
      moveByKey({ host, win }, 'cat:3', 'ArrowUp');
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(
        calls.map((c) => [c.method, c.body]),
        [
          ['GET', null],
          ['PATCH', { name: 'D' }],
          ['PUT', { ids: [3, 2, 1] }],
        ]
      );
    });
  });

  it('starts each move from the order the server last answered, and adds and deletes without reading the project again', async () => {
    await withLists([row(1, 'A'), row(2, 'B'), row(3, 'C')], async (lists) => {
      await lists.render();
      const answer = lists.hold();
      moveByKey(lists, 'status:1', 'ArrowDown');
      up(lists, 3);
      answer();
      await settle();
      assert.deepEqual(
        lists.calls.slice(1).map((c) => [c.method, c.body?.ids]),
        [
          ['PUT', [2, 1, 3]],
          ['PUT', [2, 3, 1]],
        ]
      );
      assert.deepEqual(names(lists.host), ['B', 'C', 'A']);

      lists.host.querySelector('[data-row="status:3"] [data-del]').click();
      const add = lists.host.querySelector('#add-status-form')!;
      add.querySelector('input[name="name"]')!.value = 'D';
      fire(lists.win, add, 'submit');
      await settle();
      assert.deepEqual(
        lists.calls.slice(3).map((c) => [c.method, c.url, c.body]),
        [
          ['DELETE', '/api/projects/TASK/statuses/3', null],
          ['POST', '/api/projects/TASK/statuses', { name: 'D', color: '#687076', is_closed: false, hidden_on_board: false }],
        ]
      );
      assert.deepEqual([names(lists.host), add.querySelector('input[name="name"]')!.value], [['B', 'A', 'D'], '']);

      // A name typed for the next status while the save of this one is on its way is not cleared with it.
      const held = lists.hold();
      add.querySelector('input[name="name"]')!.value = 'E';
      fire(lists.win, add, 'submit');
      add.querySelector('input[name="name"]')!.value = 'F';
      held();
      await settle();
      assert.deepEqual([lists.calls.at(-1)!.body?.name, add.querySelector('input[name="name"]')!.value], ['E', 'F']);
    });
  });

  it('keeps an open form, what was typed in it and the focus while the rows around it are saved, moved and deleted', async () => {
    await withLists([row(1, 'A'), row(2, 'B'), row(3, 'C')], async (lists) => {
      await lists.render();
      lists.host.querySelector('[data-row="status:2"] [data-edit]').click();
      const typed = lists.host.querySelector('[data-row="status:2"] input[name="name"]')!;
      typed.value = '下書き';
      toggle(lists, 1);
      up(lists, 3);
      await settle();
      lists.host.querySelector('[data-row="status:1"] [data-del]').click();
      await settle();
      assert.deepEqual(
        lists.calls.map((c) => c.method),
        ['GET', 'PATCH', 'PUT', 'DELETE']
      );
      const rows = [...lists.host.querySelectorAll('[data-list="status"] [data-row]')].map((tr) => tr.dataset.row);
      assert.deepEqual(rows, ['status:3', 'status:2']);
      assert.deepEqual(
        [
          lists.host.querySelector('[data-row="status:2"] input[name="name"]') === typed,
          typed.value,
          lists.win.document.activeElement === typed,
        ],
        [true, '下書き', true]
      );
    });
  });

  it('keeps one line of saves for a project under every name a URL gives it', async () => {
    await withLists([row(1, 'A'), row(2, 'B'), row(3, 'C')], async (lists) => {
      await lists.render('1');
      const answer = lists.hold();
      moveByKey(lists, 'status:1', 'ArrowDown');
      const page = lists.render('task');
      await settle();
      assert.deepEqual(
        lists.calls.slice(1).map((c) => c.url),
        ['/api/projects/1/statuses/order'],
        'the read under the other name waits for the save'
      );
      answer();
      await page;
      assert.deepEqual([lists.calls.at(-1)!.url, names(lists.host)], ['/api/projects/task', ['B', 'A', 'C']]);
    });
  });

  it('draws the settings and sets the project in view, but not once the settings were left', async () => {
    await withLists([row(1, 'A')], async (lists) => {
      const [{ renderProjectSettings }, { state }] = await Promise.all([import(settingsModulePath), import(apiModulePath)]);
      const before = state.projectMeta;
      try {
        await renderProjectSettings(lists.host, 'TASK', 1, null, 'statuses');
        assert.deepEqual([names(lists.host), state.projectMeta.project.project_key], [['A'], 'TASK']);

        // The read waits for a save, and the page is left before its turn comes.
        const inView = { project: { project_key: 'OTHER' } };
        const read = lists.hold();
        const page = renderProjectSettings(lists.host, 'TASK', 1, null, 'statuses');
        lists.host.remove();
        state.projectMeta = inView;
        read();
        await page;
        assert.equal(state.projectMeta, inView);
      } finally {
        state.projectMeta = before;
      }
    });
  });

  it('keeps the focus in an open form when the order of another session moves its row', async () => {
    await withLists([row(1, 'A'), row(2, 'B'), row(3, 'C')], async (lists) => {
      await lists.render();
      lists.host.querySelector('[data-row="status:2"] [data-edit]').click();
      lists.host.querySelector('[data-row="status:3"] [data-edit]').click();
      const typed = lists.host.querySelector('[data-row="status:3"] input[name="name"]')!;
      lists.rows.reverse();
      toggle(lists, 1);
      await settle();
      const rows = [...lists.host.querySelectorAll('[data-list="status"] [data-row]')].map((tr) => tr.dataset.row);
      assert.deepEqual([rows, lists.win.document.activeElement === typed], [['status:3', 'status:2', 'status:1'], true]);
    });
  });
});

describe('status rename burndown, POST compat, and colliding-name round-trip', () => {
  it('reads a log that names one of two same-named statuses by name, so renaming another status keeps the burndown', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp(
      { DB, APP_URL: 'https://tasklog.example.net' } as unknown as Env,
      {
        '/api/projects/:key/home': homeRoute,
        '/api/projects/:key/issues': issuesRoute,
        '/api/issues/:key': issueRoute,
        '/api/projects/:key/export/json': exportRoute,
        '/api/migration/json/import': jsonImportRoute,
        '/api/projects/:key/statuses': statusesRoute,
        '/api/projects/:key/statuses/order': statusOrderRoute,
        '/api/projects/:key/statuses/:id': statusRoute,
      },
      { origin: 'https://tasklog.example.net' }
    );
    const call = (method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') }, ...(body === undefined ? {} : { body }) });
    const now = Date.now();
    const [today, yesterday] = [now, now - 86400000].map((at) => new Date(at).toISOString().slice(0, 10));

    // The open X has the smaller ID; the closed X is the later one in the list, which is the one a name alone finds.
    const openX = (await call('POST', '/api/projects/MKT/statuses', { name: 'X' })).data.status.id;
    const closedX = (await call('POST', '/api/projects/MKT/statuses', { name: 'X', is_closed: true })).data.status.id;
    const ms = sqlite
      .prepare("INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (3, 'S1', ?, ?) RETURNING id")
      .get(yesterday, today) as { id: number };
    const issue = (await call('POST', '/api/projects/MKT/issues', { summary: 'A', milestone_id: ms.id })).data.issue;
    sqlite.prepare('UPDATE issues SET created_at = ? WHERE id = ?').run(`${yesterday} 09:00:00`, issue.id);
    await call('PATCH', `/api/issues/${issue.issue_key}`, { status_id: closedX });
    sqlite
      .prepare('UPDATE issue_comments SET change_log_json = ?, created_at = ? WHERE issue_id = ?')
      .run(JSON.stringify([{ field: 'status_id', label: '状態', old: '未対応', new: 'X' }]), `${today} 00:00:00`, issue.id);
    const remaining = async (key = 'MKT') =>
      ((await call('GET', `/api/projects/${key}/home`)).data.burndown.series as { remaining: number }[]).map((p) => p.remaining);
    assert.deepEqual(await remaining(), [1, 0]);

    // Listed the other way round the name finds the open X, and a copy made from the JSON export reads it the same.
    const listed = (sqlite.prepare('SELECT id FROM statuses WHERE project_id = 3 ORDER BY display_order').all() as { id: number }[]).map(
      (st) => st.id
    );
    await call('PUT', '/api/projects/MKT/statuses/order', { ids: listed.toReversed() });
    const copy = await call('POST', '/api/migration/json/import', (await call('GET', '/api/projects/MKT/export/json')).data);
    assert.deepEqual(
      [await remaining(), await remaining(copy.data.project.project_key)],
      [
        [1, 1],
        [1, 1],
      ]
    );
    await call('PUT', '/api/projects/MKT/statuses/order', { ids: listed });

    const log = () =>
      JSON.parse(
        (sqlite.prepare('SELECT change_log_json FROM issue_comments WHERE issue_id = ?').get(issue.id) as { change_log_json: string })
          .change_log_json
      );
    // A rename of a status that is not there changes nothing, the logs included.
    assert.equal((await call('PATCH', '/api/projects/MKT/statuses/99999', { name: '別名' })).status, 404);
    assert.deepEqual(log(), [{ field: 'status_id', label: '状態', old: '未対応', new: 'X' }]);

    // A rename reaches its own project only: a log of another project keeps its bytes, and a name that only a status
    // of another project holds gets no ID here.
    const nameOnly = (name: string) => JSON.stringify([{ field: 'status_id', label: '状態', old: name, new: name }]);
    const elsewhere = sqlite.prepare('SELECT id FROM issues WHERE project_id = 1 LIMIT 1').get() as { id: number };
    const aside = (await call('POST', '/api/projects/MKT/issues', { summary: 'B' })).data.issue;
    sqlite.prepare("INSERT INTO statuses (project_id, name) VALUES (1, '他所')").run();
    const addLog = sqlite.prepare('INSERT INTO issue_comments (issue_id, change_log_json, created_by) VALUES (?, ?, 1)');
    addLog.run(elsewhere.id, nameOnly('未対応'));
    addLog.run(aside.id, nameOnly('他所'));
    const lastLog = sqlite.prepare('SELECT change_log_json FROM issue_comments WHERE issue_id = ? ORDER BY id DESC');
    const lastLogOf = (issueId: number) => (lastLog.get(issueId) as { change_log_json: string }).change_log_json;

    const other = sqlite.prepare("SELECT id FROM statuses WHERE project_id = 3 AND name NOT IN ('未対応', 'X') LIMIT 1").get() as {
      id: number;
    };
    assert.equal((await call('PATCH', `/api/projects/MKT/statuses/${other.id}`, { name: '別名' })).status, 200);
    assert.deepEqual([lastLogOf(elsewhere.id), lastLogOf(aside.id)], [nameOnly('未対応'), nameOnly('他所')]);
    const openId = (sqlite.prepare("SELECT id FROM statuses WHERE project_id = 3 AND name = '未対応'").get() as { id: number }).id;
    assert.deepEqual(log(), [{ field: 'status_id', label: '状態', old: '未対応', new: 'X', old_id: openId }]);
    assert.deepEqual(await remaining(), [1, 0]);

    // Nothing was written for X while two statuses held the name, so once one holds it its ID goes in before it is renamed.
    await call('PATCH', `/api/projects/MKT/statuses/${openX}`, { name: 'Y' });
    await call('PATCH', `/api/projects/MKT/statuses/${closedX}`, { name: 'Z' });
    assert.deepEqual([log()[0].new_id, await remaining()], [closedX, [1, 0]]);

    // A null says the status was changed to none. It stays, also when a status has the name the log shows for none,
    // and it stays in a copy made from the JSON export.
    const none = (await call('POST', '/api/projects/MKT/statuses', { name: '未設定' })).data.status.id;
    await call('PATCH', `/api/issues/${issue.issue_key}`, { status_id: null });
    const twin = (await call('POST', '/api/migration/json/import', (await call('GET', '/api/projects/MKT/export/json')).data)).data.project;
    const copied = sqlite
      .prepare(
        "SELECT s.id AS status, i.id AS issue FROM statuses s, issues i WHERE s.project_id = ?1 AND s.name = '未設定' AND i.project_id = ?1 AND i.summary = 'A'"
      )
      .get(twin.id) as { status: number; issue: number };
    for (const [key, statusId, issueId] of [
      ['MKT', none, issue.id],
      [twin.project_key, copied.status, copied.issue],
    ]) {
      const renamed = await call('PATCH', `/api/projects/${key}/statuses/${statusId}`, { name: '保管' });
      const entry = JSON.parse(lastLogOf(issueId))[0];
      assert.deepEqual([renamed.status, renamed.data.status.name, entry.new, entry.new_id], [200, '保管', '未設定', null]);
    }
  });

  it('preserves POST compatibility, burndown across status renames, and colliding-name export associations', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp(
      { DB, APP_URL: 'https://tasklog.example.net' } as unknown as Env,
      {
        '/api/projects/:key': projectRoute,
        '/api/projects/:key/home': homeRoute,
        '/api/projects/:key/issues': issuesRoute,
        '/api/issues/:key': issueRoute,
        '/api/projects/:key/export/json': exportRoute,
        '/api/migration/json/import': jsonImportRoute,
        '/api/projects/:key/statuses': statusesRoute,
        '/api/projects/:key/statuses/order': statusOrderRoute,
        '/api/projects/:key/statuses/:id': statusRoute,
        '/api/projects/:key/categories': categoriesRoute,
        '/api/projects/:key/issue-types': issueTypesRoute,
      },
      { origin: 'https://tasklog.example.net' }
    );
    const call = (method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') }, ...(body === undefined ? {} : { body }) });

    // POST compatibility & Japanese validation messages.
    const emptyPost = await call('POST', '/api/projects/TASK/statuses', {});
    assert.deepEqual([emptyPost.status, emptyPost.data.error?.message], [400, '状態名を入力してください']);
    const emptyOrder = await call('PUT', '/api/projects/TASK/statuses/order', {});
    assert.deepEqual([emptyOrder.status, emptyOrder.data.error?.message], [400, 'ids に並べる順の ID を重複なく指定してください']);
    assert.equal((await call('POST', '/api/projects/TASK/statuses', { name: 'ヌル', is_closed: null })).data.status.is_closed, 0);
    assert.equal((await call('POST', '/api/projects/TASK/issue-types', { name: '調査', is_closed: 'yes' })).status, 201);

    // Name-only logs (60 comments) get stamped atomically before rename, even when Done -> Open collides with Open.
    const now = Date.now();
    const [today, yesterday] = [now, now - 86400000].map((at) => new Date(at).toISOString().slice(0, 10));
    const ms = sqlite
      .prepare("INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (3, 'S1', ?, ?) RETURNING id")
      .get(yesterday, today) as { id: number };
    const iss = await call('POST', '/api/projects/MKT/issues', { summary: 'A', milestone_id: ms.id });
    sqlite.prepare('UPDATE issues SET created_at = ? WHERE id = ?').run(`${yesterday} 09:00:00`, iss.data.issue.id);
    const openId = (sqlite.prepare("SELECT id FROM statuses WHERE project_id = 3 AND name = '未対応'").get() as { id: number }).id;
    const closedId = (sqlite.prepare("SELECT id FROM statuses WHERE project_id = 3 AND name = '完了'").get() as { id: number }).id;
    await call('PATCH', `/api/issues/${iss.data.issue.issue_key}`, { status_id: closedId });
    const legacyLog = JSON.stringify([{ field: 'status_id', label: '状態', old: '未対応', new: '完了' }]);
    for (let k = 0; k < 60; k++) {
      sqlite
        .prepare('INSERT INTO issue_comments (issue_id, content, change_log_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(iss.data.issue.id, '', legacyLog, `${today} 00:00:00`, `${today} 00:00:00`);
    }
    await call('PATCH', `/api/projects/MKT/statuses/${closedId}`, { name: '未対応' });
    const stamped = sqlite.prepare('SELECT change_log_json FROM issue_comments WHERE issue_id = ?').all(iss.data.issue.id) as {
      change_log_json: string;
    }[];
    assert.equal(stamped.length, 61);
    assert.ok(
      stamped.every((r) => {
        const e = JSON.parse(r.change_log_json)[0] as { old_id?: number; new_id?: number };
        return e.old_id === openId && e.new_id === closedId;
      })
    );
    assert.deepEqual(
      ((await call('GET', '/api/projects/MKT/home')).data.burndown.series as { remaining: number }[]).map((p) => p.remaining),
      [1, 0]
    );

    // Colliding status/category names keep issue associations via refs, and import remaps mapped IDs while clearing unmapped ones.
    const stOpen = await call('POST', '/api/projects/TASK/statuses', {
      name: '重複',
      color: '#3E63DD',
      is_closed: false,
      hidden_on_board: false,
    });
    const stHide = await call('POST', '/api/projects/TASK/statuses', {
      name: '重複',
      color: '#9E9E9E',
      is_closed: true,
      hidden_on_board: true,
    });
    const catA = await call('POST', '/api/projects/TASK/categories', { name: '同名', color: '#00836B' });
    const catB = await call('POST', '/api/projects/TASK/categories', { name: '同名', color: '#E5484D' });
    const i1 = await call('POST', '/api/projects/TASK/issues', {
      summary: 'A',
      status_id: stOpen.data.status.id,
      category_id: catA.data.category.id,
    });
    const i2 = await call('POST', '/api/projects/TASK/issues', {
      summary: 'B',
      status_id: stHide.data.status.id,
      category_id: catB.data.category.id,
    });

    const bundle = (await call('GET', '/api/projects/TASK/export/json')).data;
    bundle.issues[0].comments.push({
      content: '',
      created_at: `${today} 00:00:00`,
      change_log: [
        { field: 'status_id', label: '状態', old: '未対応', new: '重複', old_id: stOpen.data.status.id, new_id: stHide.data.status.id },
        { field: 'status_id', label: '状態', old: '消えた状態', new: '消えた完了', old_id: 99999, new_id: 88888 },
      ],
    });
    const imported = await call('POST', '/api/migration/json/import', bundle);
    assert.equal(imported.status, 201);
    const copyIssues = (await call('GET', `/api/projects/${imported.data.project.project_key}/issues`)).data.issues as {
      key_id: number;
      status_id: number;
      is_closed: number;
      category_color: string;
    }[];
    const [a, b] = [i1.data.issue.key_id, i2.data.issue.key_id].map((k) => copyIssues.find((i) => i.key_id === k)!);
    assert.deepEqual([a.is_closed, a.category_color, b.is_closed, b.category_color], [0, '#00836B', 1, '#E5484D']);

    const copyComments = sqlite
      .prepare('SELECT cm.change_log_json FROM issue_comments cm JOIN issues i ON i.id = cm.issue_id WHERE i.project_id = ?')
      .all(imported.data.project.id) as { change_log_json: string }[];
    const importedEntries = copyComments.flatMap(
      (c) => JSON.parse(c.change_log_json) as { old?: string; old_id?: number; new_id?: number }[]
    );
    const mappedEntry = importedEntries.find((e) => e.old === '未対応' && e.new_id !== undefined)!;
    const unmappedEntry = importedEntries.find((e) => e.old === '消えた状態')!;
    assert.deepEqual([mappedEntry.old_id, mappedEntry.new_id], [a.status_id, b.status_id]);
    assert.deepEqual(['old_id' in unmappedEntry, 'new_id' in unmappedEntry], [false, false]);

    // A bundle without refs accepts `__proto__` category name, and mixed change_log arrays survive subsequent status renames.
    const protoImport = await call('POST', '/api/migration/json/import', {
      project: { project_key: 'PROTO', name: 'Proto' },
      categories: [{ name: '__proto__' }],
      issues: [
        {
          key_id: 1,
          summary: 'P',
          category_name: '__proto__',
          comments: [{ content: '', change_log: ['free text', true, { field: 'status_id', old: '未対応', new: '完了' }] }],
        },
      ],
    });
    assert.equal(protoImport.status, 201);
    const pKey = protoImport.data.project.project_key;
    assert.equal((await call('GET', `/api/projects/${pKey}/issues`)).data.issues[0].category_name, '__proto__');
    const pDoneId = (await call('GET', `/api/projects/${pKey}`)).data.statuses.find((s: { name: string }) => s.name === '完了').id;
    assert.equal((await call('PATCH', `/api/projects/${pKey}/statuses/${pDoneId}`, { name: 'Closed' })).status, 200);
    const mixedLog = JSON.parse(
      (
        sqlite
          .prepare('SELECT cm.change_log_json FROM issue_comments cm JOIN issues i ON i.id = cm.issue_id WHERE i.project_id = ?')
          .get(protoImport.data.project.id) as { change_log_json: string }
      ).change_log_json
    );
    assert.deepEqual([mixedLog[0], mixedLog[1], mixedLog[2].new_id], ['free text', true, pDoneId]);
  });
});
