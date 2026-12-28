import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { findMediaBlocks, findTopLevelRuleBodies } from '../helpers/css-rules.ts';
import { requestUrl } from '../helpers/fetch.ts';

// Computed path keeps the root type check out of client modules, which have their own tsconfig with DOM types.
const ganttModulePath = '../../src/views/gantt.ts';
const repoRoot = resolve(import.meta.dir, '../..');

interface FakeElement {
  id?: string;
  dataset: Record<string, string>;
  innerHTML: string;
  scrollLeft?: number;
  onclick: ((e: unknown) => unknown) | null;
  onchange: ((e: unknown) => unknown) | null;
  onmousedown: ((e: unknown) => unknown) | null;
  querySelector: (selector: string) => FakeElement | null;
  querySelectorAll: (selector: string) => FakeElement[];
  replaceWith?: (node: unknown) => void;
  focus?: () => void;
}

interface FakeGanttHarness {
  container: FakeElement;
  getHost: () => FakeElement;
  getRows: () => FakeElement[];
  getLeft: () => FakeElement | null;
  getRight: () => FakeElement | null;
  getControl: (selector: string) => FakeElement | null;
  getCloseButton: () => FakeElement | null;
  events: string[];
}

function makeElement(id?: string, dataset: Record<string, string> = {}): FakeElement {
  return {
    id,
    dataset,
    innerHTML: '',
    onclick: null,
    onchange: null,
    onmousedown: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function createFakeGanttContainer(): FakeGanttHarness {
  let html = '';
  let rows: FakeElement[] = [];
  let leftEl: FakeElement | null = null;
  let rightEl: FakeElement | null = null;
  const events: string[] = [];

  const makeHost = (): FakeElement => {
    let hostHtml = '';
    let hostCloseBtn: FakeElement | null = null;
    const el: FakeElement = {
      id: 'gantt-sidepanel-host',
      dataset: {},
      get innerHTML() {
        return hostHtml;
      },
      set innerHTML(next: string) {
        hostHtml = next;
        hostCloseBtn = next.includes('id="gantt-close-side"') ? makeElement('gantt-close-side') : null;
      },
      onclick: null,
      onchange: null,
      onmousedown: null,
      querySelector(selector: string) {
        if (selector === '#gantt-close-side') return hostCloseBtn;
        return null;
      },
      querySelectorAll: () => [],
      replaceWith: (kept: unknown) => {
        host = kept as FakeElement;
        events.push('replaceWith');
      },
    };
    return el;
  };
  let host = makeHost();

  const controlIds = new Set([
    '#g-toggle-filter',
    '#g-start-date',
    '#g-prev',
    '#g-next',
    '#g-today',
    '#g-scale',
    '#g-group',
    '#g-items',
    '#g-undated-btn',
  ]);
  const controls = new Map<string, FakeElement>();

  const container: FakeElement = {
    dataset: {},
    get innerHTML() {
      return html;
    },
    set innerHTML(next: string) {
      html = next;
      host = makeHost();
      controls.clear();
      rows = [];
      leftEl = next.includes('class="gantt-left') ? makeElement('gantt-left') : null;
      if (next.includes('class="gantt-right"')) {
        let scroll = 0;
        rightEl = makeElement('gantt-right');
        Object.defineProperty(rightEl, 'scrollLeft', {
          get: () => scroll,
          set: (v: number) => {
            scroll = v;
            events.push(`scrollLeft=${v}`);
          },
        });
      } else {
        rightEl = null;
      }
      for (const match of next.matchAll(/class="gantt-row[^"]*"\s+data-row-key="([^"]+)"/g)) {
        rows.push(makeElement(undefined, { rowKey: match[1] }));
      }
    },
    onclick: null,
    onchange: null,
    onmousedown: null,
    querySelector(selector: string) {
      if (selector === '#gantt-sidepanel-host') {
        return html.includes('id="gantt-sidepanel-host"') ? host : null;
      }
      if (selector === '.gantt-left') return leftEl;
      if (selector === '.gantt-right') return rightEl;
      if (selector.startsWith('[data-fold-items=')) {
        return html.includes(selector.slice(1, -1)) ? { ...makeElement(), focus: () => events.push(`focus${selector}`) } : null;
      }
      if (controlIds.has(selector)) {
        let el = controls.get(selector);
        if (!el) {
          el = makeElement(selector.slice(1));
          controls.set(selector, el);
        }
        return el;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === '.gantt-row[data-row-key]') return rows;
      return [];
    },
  };

  return {
    container,
    getHost: () => host,
    getRows: () => rows,
    getLeft: () => leftEl,
    getRight: () => rightEl,
    getControl: (selector: string) => controls.get(selector) ?? null,
    getCloseButton: () => host.querySelector('#gantt-close-side'),
    events,
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushAsync(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
  await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for async UI update');
    }
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 5));
  }
}

async function withTestBrowserShims(
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  run: (listeners: Map<string, Set<(e: unknown) => unknown>>) => Promise<void>,
  withWindow = false
): Promise<void> {
  const prevFetch = globalThis.fetch;
  const purifyRecord = DOMPurify as unknown as Record<string, unknown>;
  const prevSanitize = Object.getOwnPropertyDescriptor(purifyRecord, 'sanitize');
  const globals = globalThis as Record<string, unknown>;
  const prevWindow = globals.window;
  const prevDoc = globals.document;
  const prevObserver = globals.MutationObserver;
  const listeners = new Map<string, Set<(e: unknown) => unknown>>();

  globalThis.fetch = fetchImpl as typeof fetch;
  if (withWindow) {
    const { window: domWin } = new JSDOM('');
    globals.window = {
      addEventListener: (type: string, fn: (e: unknown) => unknown) =>
        (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn),
      removeEventListener: (type: string, fn: (e: unknown) => unknown) => listeners.get(type)?.delete(fn),
    };
    globals.document = domWin.document;
    globals.MutationObserver = domWin.MutationObserver;
    Object.defineProperty(purifyRecord, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(domWin), 'sanitize')!);
  } else {
    purifyRecord.sanitize = (dirty: string) => dirty;
  }

  try {
    await run(listeners);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSanitize) {
      Object.defineProperty(purifyRecord, 'sanitize', prevSanitize);
    } else {
      delete purifyRecord.sanitize;
    }
    if (withWindow) {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      if (prevDoc === undefined) delete globals.document;
      else globals.document = prevDoc;
      if (prevObserver === undefined) delete globals.MutationObserver;
      else globals.MutationObserver = prevObserver;
    }
  }
}

describe('Gantt sticky issue detail card CSS invariants', () => {
  const css = readFileSync(resolve(repoRoot, 'src/css/tasklog.css'), 'utf8');

  it('stretches .split-sidepanel-host across .issues-split-wrap and hides it when empty', () => {
    const hostRules = findTopLevelRuleBodies(css, '.split-sidepanel-host').join('\n');
    assert.match(hostRules, /align-self:\s*stretch\s*;/);
    assert.match(hostRules, /flex-shrink:\s*0\s*;/);

    const emptyRules = findTopLevelRuleBodies(css, '.split-sidepanel-host:empty').join('\n');
    assert.match(emptyRules, /display:\s*none\s*;/);
  });

  it('keeps .issue-slideover sticky with custom-property top/max-height and defines compact width', () => {
    const slideoverRules = findTopLevelRuleBodies(css, '.issue-slideover').join('\n');
    assert.match(slideoverRules, /position:\s*sticky\s*;/);
    assert.match(slideoverRules, /top:\s*calc\(var\(--global-header-h\)\s*\+\s*var\(--subheader-h\)\s*\+\s*14px\)\s*;/);
    assert.match(slideoverRules, /max-height:\s*calc\(100vh\s*-\s*var\(--global-header-h\)\s*-\s*var\(--subheader-h\)\s*-\s*28px\)\s*;/);
    assert.match(slideoverRules, /overflow-y:\s*auto\s*;/);

    const compactRules = findTopLevelRuleBodies(css, '.issue-slideover--compact').join('\n');
    assert.match(compactRules, /width:\s*380px\s*;/);
    assert.match(findTopLevelRuleBodies(css, '.gantt-bar-handle').join('\n'), /width:\s*min\(7px,\s*25%\)\s*;/);
  });

  it('turns .split-sidepanel-host into a fixed drawer below 1280px so timeline width stays positive above it', () => {
    const breakpointPx = 1280;
    const mediaBody = findMediaBlocks(css, `@media (max-width: ${breakpointPx}px)`).join('\n');
    assert.ok(mediaBody.length > 0, `Expected an @media (max-width: ${breakpointPx}px) block for narrow viewports`);

    const mobileHostRules = findTopLevelRuleBodies(mediaBody, '.split-sidepanel-host').join('\n');
    assert.match(mobileHostRules, /position:\s*fixed\s*;/);
    assert.match(mobileHostRules, /max-width:\s*calc\(100vw\s*-\s*32px\)\s*;/);

    const mobileCardRules = findTopLevelRuleBodies(mediaBody, '.split-sidepanel-host .issue-slideover').join('\n');
    assert.match(mobileCardRules, /position:\s*static\s*;/);

    const pxVal = (text: string, pattern: RegExp, label: string): number => {
      const m = text.match(pattern);
      assert.ok(m, `Expected ${label} in CSS`);
      return Number(m[1]);
    };
    const rootRules = findTopLevelRuleBodies(css, ':root').join('\n');
    const sidebarW = pxVal(rootRules, /--sidebar-w:\s*(\d+)px\s*;/, '--sidebar-w');
    const pageContentRules = findTopLevelRuleBodies(css, '.page-content').join('\n');
    const pagePadX = pxVal(pageContentRules, /padding:\s*\d+px\s+(\d+)px/, '.page-content horizontal padding') * 2;
    const splitGap = pxVal(findTopLevelRuleBodies(css, '.issues-split-wrap').join('\n'), /gap:\s*(\d+)px\s*;/, '.issues-split-wrap gap');
    const compactW = pxVal(findTopLevelRuleBodies(css, '.issue-slideover--compact').join('\n'), /width:\s*(\d+)px\s*;/, 'compact width');
    const ganttLeftW = pxVal(findTopLevelRuleBodies(css, '.gantt-left').join('\n'), /width:\s*(\d+)px\s*;/, '.gantt-left width');

    const minInlineTimelineWidth = breakpointPx + 1 - (sidebarW + pagePadX + splitGap + compactW + ganttLeftW);
    assert.ok(minInlineTimelineWidth > 0, `Expected positive .gantt-right width above ${breakpointPx}px, got ${minInlineTimelineWidth}px`);
  });

  it('keeps every layout ancestor of .issues-split-wrap free of sticky-breaking overflow or transform rules', () => {
    const ancestors = ['html', 'body', '.app-shell', '.workspace-body', '.main-column', '.page-content', '.issues-split-wrap'];
    for (const selector of ancestors) {
      const body = findTopLevelRuleBodies(css, selector).join('\n');
      assert.doesNotMatch(
        body,
        /\boverflow(?:-[xy])?:\s*(?:hidden|auto|scroll)\b/,
        `${selector} must not set scrolling/clipping overflow that breaks position: sticky`
      );
      assert.doesNotMatch(body, /\b(?:transform|contain|perspective):/, `${selector} must not create a sticky/fixed containing block`);
    }
  });
});

describe('Gantt view markup and row click behavior', () => {
  const ganttSource = readFileSync(resolve(repoRoot, 'src/views/gantt.ts'), 'utf8');

  it('renders .split-sidepanel-host on #gantt-sidepanel-host and contains zero inline event handler attributes', () => {
    assert.match(ganttSource, /id="gantt-sidepanel-host"\s+class="split-sidepanel-host"/);
    assert.doesNotMatch(ganttSource, /\bon[a-z]+\s*=\s*["']/i);
    assert.doesNotMatch(ganttSource, /style="width:380px;"/);
  });

  it('opens the compact sidepanel on row click, closes cleanly, and leaves anchor link clicks alone', async () => {
    const ganttIssues = [
      {
        issue_key: 'DEMO-1',
        summary: 'Sticky card verification issue',
        start_date: '2026-12-01',
        due_date: '2026-12-10',
        status_name: '処理中',
        status_color: '#3E63DD',
        assignee_name: 'Alice',
        assignee_color: '#4655C4',
        is_closed: 0,
        child_count: 0,
        parent_issue_id: null,
      },
      {
        issue_key: 'DEMO-2',
        summary: 'Second gantt issue',
        start_date: '2026-12-02',
        due_date: '2026-12-12',
        status_name: '未対応',
        status_color: '#E5484D',
        assignee_name: 'Bob',
        assignee_color: '#0D9488',
        is_closed: 0,
        child_count: 0,
        parent_issue_id: null,
      },
    ];

    const issueFetchCalls: string[] = [];
    let releaseFirstIssue: (() => void) | null = null;
    let holdNextIssueRequest = false;

    const fakeFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = requestUrl(input);
      if (url.startsWith('/api/gantt')) {
        return jsonResponse({ issues: ganttIssues, undatedIssues: [], undatedCount: 0, milestones: [], truncated: false });
      }
      if (url.startsWith('/api/issues/')) {
        issueFetchCalls.push(url);
        const key = decodeURIComponent(url.slice('/api/issues/'.length));
        if (holdNextIssueRequest) {
          holdNextIssueRequest = false;
          await new Promise<void>((resolvePromise) => {
            releaseFirstIssue = resolvePromise;
          });
        }
        const issue = ganttIssues.find((it) => it.issue_key === key);
        return jsonResponse({
          issue: {
            ...issue,
            description: `Details for ${key}`,
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await withTestBrowserShims(fakeFetch, async () => {
      const { renderGantt } = await import(ganttModulePath);
      const harness = createFakeGanttContainer();

      await renderGantt(harness.container, 'DEMO');

      assert.match(harness.container.innerHTML, /<div id="gantt-sidepanel-host" class="split-sidepanel-host"><\/div>/);
      assert.doesNotMatch(harness.container.innerHTML, /\bonclick=/i);
      assert.equal(harness.getHost().innerHTML, '');

      const rows = harness.getRows();
      assert.equal(rows.length, 2);
      const firstRow = rows[0];
      assert.equal(firstRow.dataset.rowKey, 'DEMO-1');
      assert.ok(firstRow.onclick, 'Expected row click handler to be attached');

      // Clicking the anchor link inside a row must not open the sidepanel or hijack navigation.
      firstRow.onclick({ target: { closest: (sel: string) => (sel === 'a' ? {} : null) } });
      await flushAsync();
      assert.equal(issueFetchCalls.length, 0);
      assert.equal(harness.getHost().innerHTML, '');

      // Clicking outside the anchor opens the compact sidepanel for the row's issue.
      firstRow.onclick({ target: { closest: () => null } });
      await waitFor(() => harness.getHost().innerHTML.includes('DEMO-1'));
      assert.deepEqual(issueFetchCalls, ['/api/issues/DEMO-1']);
      assert.match(harness.getHost().innerHTML, /class="issue-slideover issue-slideover--compact"/);
      assert.match(harness.getHost().innerHTML, /DEMO-1/);
      assert.match(harness.getHost().innerHTML, /Sticky card verification issue/);
      assert.doesNotMatch(harness.getHost().innerHTML, /style="width:380px;"/);

      // Clicking the close button clears the host so :empty hides it cleanly.
      const closeBtn = harness.getCloseButton();
      assert.ok(closeBtn?.onclick, 'Expected close button click handler to be attached');
      closeBtn.onclick({});
      assert.equal(harness.getHost().innerHTML, '');

      // A slow sidepanel request must not overwrite a newer selection or reopen after close.
      holdNextIssueRequest = true;
      firstRow.onclick({ target: { closest: () => null } });
      assert.match(harness.getHost().innerHTML, /class="issue-slideover issue-slideover--compact"/);
      rows[1].onclick!({ target: { closest: () => null } });
      await waitFor(() => harness.getHost().innerHTML.includes('DEMO-2'));
      assert.match(harness.getHost().innerHTML, /DEMO-2/);

      assert.ok(releaseFirstIssue, 'Expected first issue fetch to be pending');
      releaseFirstIssue();
      await flushAsync();
      assert.match(harness.getHost().innerHTML, /DEMO-2/);
      assert.doesNotMatch(harness.getHost().innerHTML, /DEMO-1/);
    });
  });

  it('restores the bar without saving when either edge would put the due time before the start', async () => {
    const overnight = { start_date: '2026-04-09', start_time: '18:00', due_date: '2026-04-10', due_time: '09:00' };
    const writes: unknown[] = [];
    const fetchChart = async (_path: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') writes.push(init.body);
      return jsonResponse({
        issues: [{ id: 1, issue_key: 'DEMO-1', summary: '夜間', ...overnight }],
        checklistItems: [{ id: 2, issue_id: 1, content: '準備', ...overnight }],
      });
    };
    await withTestBrowserShims(
      fetchChart,
      async (listeners) => {
        const { renderGantt } = await import(ganttModulePath);
        const main = new JSDOM('<main></main>').window.document.querySelector('main')!;
        await renderGantt(main, 'DEMO');
        for (const bar of main.querySelectorAll('.gantt-bar')) {
          for (const [edge, dx] of [
            ['left', 28],
            ['right', -28],
          ] as const) {
            const before = [bar.style.left, bar.style.width];
            main.querySelector('.gantt-right')!.onmousedown!({
              target: bar.querySelector(`[data-resize="${edge}"]`),
              preventDefault() {},
              clientX: 100,
            });
            for (const fn of listeners.get('mousemove') ?? []) fn({ clientX: 100 + dx });
            for (const fn of listeners.get('mouseup') ?? []) await fn({ clientX: 100 + dx });
            assert.deepEqual(writes, []);
            assert.deepEqual([bar.style.left, bar.style.width], before);
          }
        }
        assert.equal(main.querySelectorAll('.gantt-bar').length, 2);
      },
      true
    );
  });

  it('renders item bars, preserves scroll/sidepanel on fold, guards stale loads, and keeps endpoints on drag', async () => {
    const parseBar = (html: string, itemId: number) => {
      const tag = html.match(new RegExp(`<div class="gantt-bar gantt-item-bar[^"]*"[^>]*data-item-id="${itemId}"[^>]*>`))?.[0] ?? '';
      const attr = (name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? '';
      const style = attr('style');
      return {
        dataset: {
          barKey: attr('data-bar-key'),
          itemId: attr('data-item-id'),
          hasStart: attr('data-has-start'),
          hasDue: attr('data-has-due'),
          start: attr('data-start'),
          end: attr('data-end'),
        },
        style: { left: style.match(/left:([^;]+)/)?.[1] ?? '', width: style.match(/width:([^;]+)/)?.[1] ?? '' },
      };
    };
    const issues = [
      {
        id: 10,
        issue_key: 'DEMO-1',
        summary: 'Parent',
        start_date: '2026-12-01',
        due_date: '2026-12-10',
        status_color: '#4488C5',
        is_closed: 0,
      },
      { id: 11, issue_key: 'DEMO-2', summary: 'ItemDated', start_date: '', due_date: '', status_color: '#E5484D', is_closed: 1 },
    ];
    const items = [
      {
        id: 99,
        issue_id: 10,
        checklist_title: '準備',
        content: '項目<A>',
        checked: 0,
        start_date: '',
        due_date: '2026-12-04',
        due_time: '18:00',
      },
      {
        id: 100,
        issue_id: 10,
        checklist_title: '遅延',
        content: '遅延未完了',
        checked: 0,
        start_date: '',
        due_date: '2020-01-01',
        due_time: '',
      },
      {
        id: 101,
        issue_id: 10,
        checklist_title: '遅延',
        content: '遅延完了',
        checked: 1,
        start_date: '',
        due_date: '2020-01-01',
        due_time: '',
      },
      {
        id: 102,
        issue_id: 11,
        checklist_title: '閉',
        content: '閉課題遅延',
        checked: 0,
        start_date: '',
        due_date: '2020-01-01',
        due_time: '',
      },
    ];
    const ganttUrls: string[] = [];
    const deferredGets: (() => void)[] = [];
    const patchCalls: { url: string; body: unknown }[] = [];
    const issueCalls: string[] = [];
    let holdNextGet = false;
    let failNextPatch = false;
    let failGets = 0;
    let releasePatch: (() => void) | null = null;
    let holdNextPatch = false;

    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input as string;
      if (url.startsWith('/api/gantt')) {
        ganttUrls.push(url);
        const withItems = url.includes('checklistItems=true');
        if (holdNextGet) await new Promise<void>((resolve) => deferredGets.push(resolve));
        if (failGets > 0) {
          failGets--;
          throw new Error('offline');
        }
        return jsonResponse({
          issues,
          undatedIssues: [],
          undatedCount: 0,
          milestones: [],
          truncated: false,
          checklistItems: withItems ? items : [],
          checklistItemsTruncated: withItems,
        });
      }
      if (init?.method === 'PATCH') {
        const body = JSON.parse(init.body as string);
        patchCalls.push({ url, body });
        if (failNextPatch) {
          failNextPatch = false;
          return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
        }
        Object.assign(items.find((item) => url.endsWith(`/checklist-items/${item.id}`)) ?? {}, body);
        // A held save is stored already; it is its answer that waits.
        if (holdNextPatch) {
          holdNextPatch = false;
          await new Promise<void>((resolve) => (releasePatch = resolve));
        }
        return jsonResponse({ ok: true });
      }
      if (url.startsWith('/api/issues/')) {
        issueCalls.push(url);
        return jsonResponse({ issue: { ...issues[0], description: 'Detail' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const itemRow = (html: string, label: string) => html.split('<div class="gantt-row').find((row) => row.includes(label)) ?? '';

    await withTestBrowserShims(
      fakeFetch,
      async (listeners) => {
        const { renderGantt } = await import(ganttModulePath);
        const harness = createFakeGanttContainer();
        await renderGantt(harness.container, 'DEMO');

        assert.match(harness.container.innerHTML, /項目&lt;A&gt;/);
        assert.doesNotMatch(harness.container.innerHTML, /項目<A>/);
        assert.match(harness.container.innerHTML, /未設定 〜 2026\/12\/04 18:00/);
        assert.match(harness.container.innerHTML, /ItemDated/);
        assert.match(itemRow(harness.container.innerHTML, '遅延未完了'), /flame-icon/);
        assert.doesNotMatch(itemRow(harness.container.innerHTML, '遅延完了'), /flame-icon/);
        assert.doesNotMatch(itemRow(harness.container.innerHTML, '閉課題遅延'), /flame-icon/);

        // Open sidepanel once, verify fold target ignores row.onclick, then fold preserves host before scrollLeft.
        harness.getRows()[0].onclick!({ target: { closest: () => null } });
        await waitFor(() => harness.getHost().innerHTML.includes('DEMO-1'));
        const foldTarget = {
          dataset: { foldItems: '10' },
          closest: (sel: string) => (sel === '[data-fold-items]' ? { dataset: { foldItems: '10' } } : null),
        };
        harness.getRows()[0].onclick!({ target: foldTarget });
        await flushAsync();
        assert.equal(issueCalls.length, 1);

        harness.getRight()!.scrollLeft = 140;
        harness.events.length = 0;
        harness.getLeft()!.onclick!({ target: foldTarget });
        assert.equal(ganttUrls.length, 1);
        assert.doesNotMatch(harness.container.innerHTML, /項目&lt;A&gt;/);
        assert.deepEqual(harness.events, ['replaceWith', 'scrollLeft=140', 'focus[data-fold-items="10"]']);
        assert.match(harness.getHost().innerHTML, /DEMO-1/);
        harness.getLeft()!.onclick!({ target: foldTarget });
        assert.match(harness.container.innerHTML, /項目&lt;A&gt;/);

        const dragBar = async (bar: ReturnType<typeof parseBar>, dx: number, resize = '') => {
          harness.getRight()!.onmousedown!({
            target: { dataset: resize ? { resize } : {}, closest: (sel: string) => (sel === '.gantt-bar' ? bar : null) },
            preventDefault: () => {},
            clientX: 100,
          });
          for (const fn of listeners.get('mousemove') ?? []) fn({ clientX: 100 + dx });
          await Promise.all([...(listeners.get('mouseup') ?? [])].map((fn) => fn({ clientX: 100 + dx })));
        };
        const bar = () => parseBar(harness.container.innerHTML, 99);
        const refold = () => {
          harness.getLeft()!.onclick!({ target: foldTarget });
          harness.getLeft()!.onclick!({ target: foldTarget });
        };

        // A saved drag is drawn where it was saved however the chart is drawn again: by folding while the chart is
        // still being read again, or not from the server at all because every read failed.
        holdNextGet = true;
        await dragBar(bar(), 56);
        assert.deepEqual(patchCalls[0], { url: '/api/issues/DEMO-1/checklist-items/99', body: { due_date: '2026-12-06' } });
        refold();
        assert.equal(bar().dataset.end, '2026-12-06');

        await dragBar(bar(), 56);
        assert.deepEqual(patchCalls[1], { url: '/api/issues/DEMO-1/checklist-items/99', body: { due_date: '2026-12-08' } });
        holdNextGet = false;
        failGets = deferredGets.length;
        deferredGets.splice(0).forEach((fn) => fn());
        await flushAsync();
        assert.deepEqual([failGets, bar().dataset.end], [0, '2026-12-08']);

        // While a save is on its way its bar takes no drag, nor does the bar a redraw has drawn in its place.
        holdNextPatch = true;
        const save = dragBar(bar(), 56);
        await waitFor(() => releasePatch !== null);
        refold();
        await dragBar(bar(), 56);
        assert.equal(patchCalls.length, 3);
        releasePatch!();
        await save;
        await flushAsync();
        assert.deepEqual([patchCalls[2].body, bar().dataset.end], [{ due_date: '2026-12-10' }, '2026-12-10']);

        // The answer of a save comes after the chart was read again. Another session had put the date back after that
        // save, and what the read brought stays, also when the read after the save fails.
        holdNextPatch = true;
        releasePatch = null;
        const late = dragBar(bar(), 56);
        await waitFor(() => releasePatch !== null);
        items.find((item) => item.id === 99)!.due_date = '2026-12-10';
        const reads = ganttUrls.length;
        harness.getControl('#g-items')!.onchange!({ target: { value: 'show' } });
        await waitFor(() => ganttUrls.length > reads);
        await flushAsync();
        failGets = 1;
        releasePatch!();
        await late;
        await flushAsync();
        assert.deepEqual([patchCalls[3].body, failGets, bar().dataset.end], [{ due_date: '2026-12-12' }, 0, '2026-12-10']);

        // A read asked for during a save answers after the read that followed the save failed. What it brought is
        // drawn: only the answer of a later request leaves an earlier one out.
        holdNextPatch = true;
        releasePatch = null;
        const slow = dragBar(bar(), 56);
        await waitFor(() => releasePatch !== null);
        holdNextGet = true;
        harness.getControl('#g-items')!.onchange!({ target: { value: 'show' } });
        await waitFor(() => deferredGets.length === 1);
        holdNextGet = false;
        failGets = 1;
        releasePatch!();
        await slow;
        await flushAsync();
        const saved = bar().dataset.end;
        items.find((item) => item.id === 99)!.due_date = '2026-12-20';
        deferredGets.splice(0).forEach((fn) => fn());
        await flushAsync();
        assert.deepEqual(
          [patchCalls[4].body, failGets, saved, bar().dataset.end],
          [{ due_date: '2026-12-12' }, 0, '2026-12-12', '2026-12-20']
        );

        // A refused save, with the read after it failing too, draws the bar again where it was.
        const before = bar();
        failNextPatch = true;
        failGets = 1;
        harness.getRight()!.scrollLeft = 140;
        harness.events.length = 0;
        await dragBar(bar(), 56);
        await flushAsync();
        assert.deepEqual([patchCalls.length, bar(), harness.events], [6, before, ['replaceWith', 'scrollLeft=140']]);

        // Month-scale 1-day bar inward resize clamps to no date change, sends no PATCH, and restores 14px width.
        harness.getControl('#g-scale')!.onchange!({ target: { value: 'month' } });
        await waitFor(() => parseBar(harness.container.innerHTML, 99).style.width === '14px');
        const monthBar = parseBar(harness.container.innerHTML, 99);
        await dragBar(monthBar, -28, 'right');
        await flushAsync();
        assert.equal(patchCalls.length, 6);
        assert.equal(monthBar.style.width, '14px');

        // Out-of-order responses from show/hide toggles keep the latest selection, then hiding drops items while keeping toggle.
        holdNextGet = true;
        harness.getControl('#g-items')!.onchange!({ target: { value: 'hide' } });
        await waitFor(() => deferredGets.length === 1);
        harness.getControl('#g-items')!.onchange!({ target: { value: 'show' } });
        await waitFor(() => deferredGets.length === 2);
        deferredGets[1]();
        await flushAsync();
        assert.match(harness.container.innerHTML, /項目&lt;A&gt;/);
        deferredGets[0]();
        await flushAsync();
        assert.match(harness.container.innerHTML, /項目&lt;A&gt;/);

        holdNextGet = false;
        harness.getControl('#g-items')!.onchange!({ target: { value: 'hide' } });
        await waitFor(() => !harness.container.innerHTML.includes('項目&lt;A&gt;'));
        await flushAsync();
        assert.match(harness.container.innerHTML, /id="g-items"/);
      },
      true
    );
  });
});
