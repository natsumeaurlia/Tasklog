import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import DOMPurify from 'dompurify';
import { findMediaBlocks, findTopLevelRuleBodies } from '../helpers/css-rules.ts';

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
}

interface FakeGanttHarness {
  container: FakeElement;
  getHost: () => FakeElement;
  getRows: () => FakeElement[];
  getLeft: () => FakeElement | null;
  getRight: () => FakeElement | null;
  getCloseButton: () => FakeElement | null;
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
  let hostHtml = '';
  let closeBtn: FakeElement | null = null;
  let rows: FakeElement[] = [];
  let leftEl: FakeElement | null = null;
  let rightEl: FakeElement | null = null;

  const host: FakeElement = {
    id: 'gantt-sidepanel-host',
    dataset: {},
    get innerHTML() {
      return hostHtml;
    },
    set innerHTML(next: string) {
      hostHtml = next;
      closeBtn = next.includes('id="gantt-close-side"') ? makeElement('gantt-close-side') : null;
    },
    onclick: null,
    onchange: null,
    onmousedown: null,
    querySelector(selector: string) {
      if (selector === '#gantt-close-side') return closeBtn;
      return null;
    },
    querySelectorAll: () => [],
  };

  const controlIds = new Set([
    '#g-toggle-filter',
    '#g-start-date',
    '#g-prev',
    '#g-next',
    '#g-today',
    '#g-scale',
    '#g-group',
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
      hostHtml = '';
      closeBtn = null;
      controls.clear();
      rows = [];
      leftEl = next.includes('class="gantt-left') ? makeElement('gantt-left') : null;
      rightEl = next.includes('class="gantt-right"') ? { ...makeElement('gantt-right'), scrollLeft: 0 } : null;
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
    getCloseButton: () => closeBtn,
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

async function withTestBrowserShims(fetchImpl: (input: RequestInfo | URL) => Promise<Response>, run: () => Promise<void>): Promise<void> {
  const prevFetch = globalThis.fetch;
  const purifyRecord = DOMPurify as unknown as Record<string, unknown>;
  const prevSanitize = Object.getOwnPropertyDescriptor(purifyRecord, 'sanitize');

  globalThis.fetch = fetchImpl as typeof fetch;
  purifyRecord.sanitize = (dirty: string) => dirty;

  try {
    await run();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSanitize) {
      Object.defineProperty(purifyRecord, 'sanitize', prevSanitize);
    } else {
      delete purifyRecord.sanitize;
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
      const url = String(input);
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

  it('delegates checklist fold clicks on .gantt-left and bar drag/click on .gantt-right', async () => {
    const ganttIssues = [
      {
        id: 10,
        issue_key: 'DEMO-1',
        summary: 'Delegation test issue',
        start_date: '2026-12-01',
        due_date: '2026-12-10',
        status_name: '処理中',
        status_color: '#4488C5',
        assignee_name: 'Alice',
        assignee_color: '#4655C4',
        is_closed: 0,
        child_count: 0,
        parent_issue_id: null,
      },
    ];
    const checklistItems = [
      {
        id: 99,
        issue_id: 10,
        checklist_title: '準備',
        content: '項目A',
        checked: 0,
        start_date: '2026-12-02',
        due_date: '2026-12-04',
        start_time: '',
        due_time: '',
        assignee_name: null,
        assignee_color: null,
      },
    ];
    let ganttCalls = 0;
    const patchCalls: { url: string; body: unknown }[] = [];
    const issueCalls: string[] = [];

    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/gantt')) {
        ganttCalls++;
        return jsonResponse({
          issues: ganttIssues,
          undatedIssues: [],
          undatedCount: 0,
          milestones: [],
          truncated: false,
          checklistItems,
          checklistItemsTruncated: false,
        });
      }
      if (init?.method === 'PATCH') {
        patchCalls.push({ url, body: JSON.parse(String(init.body)) });
        return jsonResponse({ ok: true });
      }
      if (url.startsWith('/api/issues/')) {
        issueCalls.push(url);
        return jsonResponse({ issue: { ...ganttIssues[0], description: 'Detail' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const listeners = new Map<string, Set<(e: unknown) => unknown>>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).window = {
      addEventListener(type: string, fn: (e: unknown) => unknown) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (e: unknown) => unknown) {
        listeners.get(type)?.delete(fn);
      },
    };
    (globalThis as Record<string, unknown>).document = {
      getElementById: () => null,
    };

    try {
      await withTestBrowserShims(fakeFetch, async () => {
        const { renderGantt } = await import(ganttModulePath);
        const harness = createFakeGanttContainer();
        await renderGantt(harness.container, 'DEMO');

        assert.equal(ganttCalls, 1);
        assert.match(harness.container.innerHTML, /項目A/);

        // Clicking a fold button must not open the sidepanel via row.onclick.
        const foldTarget = {
          dataset: { foldItems: '10' },
          closest: (sel: string) => (sel === '[data-fold-items]' ? { dataset: { foldItems: '10' } } : null),
        };
        harness.getRows()[0].onclick!({ target: foldTarget });
        await flushAsync();
        assert.equal(issueCalls.length, 0);

        // Delegated fold click on .gantt-left folds without refetching /api/gantt and preserves scrollLeft.
        harness.getRight()!.scrollLeft = 140;
        harness.getLeft()!.onclick!({ target: foldTarget });
        assert.equal(ganttCalls, 1);
        assert.doesNotMatch(harness.container.innerHTML, /項目A/);
        assert.equal(harness.getRight()!.scrollLeft, 140);

        // Unfold again.
        harness.getLeft()!.onclick!({ target: foldTarget });
        assert.match(harness.container.innerHTML, /項目A/);

        // Empty-space mousedown on .gantt-right is ignored.
        let prevented = false;
        harness.getRight()!.onmousedown!({
          target: { dataset: {}, closest: () => null },
          preventDefault: () => {
            prevented = true;
          },
          clientX: 100,
        });
        assert.equal(prevented, false);

        // Delegated bar drag on a checklist item bar sends PATCH to checklist-items endpoint.
        const barEl = {
          dataset: { barKey: 'DEMO-1', itemId: '99', start: '2026-12-02', end: '2026-12-04' },
          style: { left: '28px', width: '83px' },
        };
        harness.getRight()!.onmousedown!({
          target: { dataset: {}, closest: (sel: string) => (sel === '.gantt-bar' ? barEl : null) },
          preventDefault: () => {
            prevented = true;
          },
          clientX: 100,
        });
        assert.equal(prevented, true);
        // Move +56px (= +2 days in day scale where dayWidth=28).
        for (const fn of Array.from(listeners.get('mousemove') ?? [])) fn({ clientX: 156 });
        for (const fn of Array.from(listeners.get('mouseup') ?? [])) await fn({ clientX: 156 });
        await waitFor(() => patchCalls.length === 1);
        assert.deepEqual(patchCalls[0], {
          url: '/api/issues/DEMO-1/checklist-items/99',
          body: { start_date: '2026-12-04', due_date: '2026-12-06' },
        });
      });
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  });

  it('draws every issue the API returns with items, also one whose dated items fall past the 1,000 sent', async () => {
    const issue = (id: number, key: string, dated: boolean) => ({
      id,
      issue_key: key,
      summary: `課題 ${key}`,
      start_date: dated ? '2026-12-01' : '',
      due_date: dated ? '2026-12-10' : '',
      status_name: '処理中',
      status_color: '#4488C5',
      assignee_name: null,
      assignee_color: null,
      is_closed: 0,
      child_count: 0,
      parent_issue_id: null,
    });
    const fakeFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (!url.startsWith('/api/gantt')) throw new Error(`Unexpected fetch: ${url}`);
      return jsonResponse({
        issues: [issue(10, 'DEMO-1', true), issue(11, 'DEMO-2', false)],
        undatedIssues: [],
        undatedCount: 0,
        milestones: [],
        truncated: false,
        checklistItems: [],
        checklistItemsTruncated: true,
      });
    };
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevDoc = globals.document;
    globals.window = { addEventListener() {}, removeEventListener() {} };
    globals.document = { getElementById: () => null };
    try {
      await withTestBrowserShims(fakeFetch, async () => {
        const { renderGantt } = await import(ganttModulePath);
        const harness = createFakeGanttContainer();
        await renderGantt(harness.container, 'DEMO');
        assert.match(harness.container.innerHTML, /課題 DEMO-1/);
        assert.match(harness.container.innerHTML, /課題 DEMO-2/);
      });
    } finally {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      if (prevDoc === undefined) delete globals.document;
      else globals.document = prevDoc;
    }
  });
});
