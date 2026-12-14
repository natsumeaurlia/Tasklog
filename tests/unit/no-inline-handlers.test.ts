import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import DOMPurify from 'dompurify';
import { requestUrl } from '../helpers/fetch.ts';

// Computed paths keep the root type check out of client modules, which have their own tsconfig with DOM types.
const apiModulePath = '../../src/api.ts';
const gitModulePath = '../../src/views/git.ts';
const issuesModulePath = '../../src/views/issues.ts';
const orgSettingsModulePath = '../../src/views/org-settings.ts';
const settingsModulePath = '../../src/views/settings.ts';
const repoRoot = resolve(import.meta.dir, '../..');

const INLINE_HANDLER_RE = /(?:^|[\s'"`])(on[a-z]+)\s*=\s*["']/gi;

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) results.push(full);
  }
  return results.sort();
}

function findInlineHandlers(text: string): { line: number; attr: string }[] {
  const hits: { line: number; attr: string }[] = [];
  for (const match of text.matchAll(INLINE_HANDLER_RE)) {
    const line = text.slice(0, match.index).split('\n').length;
    hits.push({ line, attr: match[1] });
  }
  return hits;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withBrowserEnv(
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  run: () => Promise<void>
): Promise<void> {
  const prevFetch = globalThis.fetch;
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const purifyObj = DOMPurify as unknown as Record<string, unknown>;
  const prevSanitize = Object.getOwnPropertyDescriptor(purifyObj, 'sanitize');
  const patchedPurify = typeof purifyObj.sanitize !== 'function';

  globalThis.fetch = fetchImpl as typeof fetch;
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://tasklog.example.com', search: '', pathname: '/', href: 'https://tasklog.example.com/' },
    configurable: true,
    writable: true,
  });
  if (patchedPurify) {
    purifyObj.sanitize = (html: string) => html;
  }

  try {
    await run();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation);
    else delete (globalThis as Record<string, unknown>).location;
    if (patchedPurify) {
      if (prevSanitize) Object.defineProperty(purifyObj, 'sanitize', prevSanitize);
      else delete purifyObj.sanitize;
    }
  }
}

interface MockEl {
  id?: string;
  tagName: string;
  dataset: Record<string, string>;
  style: Record<string, string>;
  value: string;
  checked: boolean;
  hidden: boolean;
  innerHTML: string;
  classList: {
    add: (cls: string) => void;
    remove: (cls: string) => void;
    toggle: (cls: string, force?: boolean) => void;
    contains: (cls: string) => boolean;
  };
  onclick: ((e?: unknown) => unknown) | null;
  onchange: ((e?: unknown) => unknown) | null;
  onkeydown: ((e?: unknown) => unknown) | null;
  onsubmit: ((e?: unknown) => unknown) | null;
  selectCalls: number;
  select: () => void;
  querySelector: (selector: string) => MockEl | null;
  querySelectorAll: (selector: string) => MockEl[];
}

function makeMockEl(tagName = 'DIV', opts: { id?: string; dataset?: Record<string, string>; value?: string } = {}): MockEl {
  const classes = new Set<string>();
  const el: MockEl = {
    id: opts.id,
    tagName: tagName.toUpperCase(),
    dataset: opts.dataset ?? {},
    style: {},
    value: opts.value ?? '',
    checked: false,
    hidden: false,
    innerHTML: '',
    classList: {
      add: (cls: string) => {
        classes.add(cls);
      },
      remove: (cls: string) => {
        classes.delete(cls);
      },
      toggle: (cls: string, force?: boolean) => {
        const next = force ?? !classes.has(cls);
        if (next) classes.add(cls);
        else classes.delete(cls);
      },
      contains: (cls: string) => classes.has(cls),
    },
    onclick: null,
    onchange: null,
    onkeydown: null,
    onsubmit: null,
    selectCalls: 0,
    select() {
      el.selectCalls++;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  return el;
}

function makeClickTarget(matchedSelectors: string[]) {
  const set = new Set(matchedSelectors);
  return {
    target: {
      closest(selector: string) {
        const parts = selector.split(',').map((s) => s.trim());
        return parts.some((p) => set.has(p)) ? {} : null;
      },
    },
  };
}

describe('CSP inline event handler scan across src/**/*.ts', () => {
  it('finds zero inline on[a-z]+= attributes anywhere in src/**/*.ts and catches interpolated attribute handlers', () => {
    const interpolated = '<button ${enabled ? \'onclick="run()"\' : ""}>Run</button>';
    assert.deepEqual(
      findInlineHandlers(interpolated).map((h) => h.attr),
      ['onclick']
    );

    const files = collectTsFiles(resolve(repoRoot, 'src'));
    assert.ok(files.length > 20, `Expected >20 TS files in src/, found ${files.length}`);

    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const hit of findInlineHandlers(source)) {
        violations.push(`${relative(repoRoot, file)}:${hit.line} (${hit.attr})`);
      }
    }
    assert.deepEqual(violations, []);
  });
});

describe('Issues view split-sidepanel-host and row click exclusion', () => {
  it('renders .split-sidepanel-host on #issue-slideover-host, opens slideover on row click, and ignores interactive elements', async () => {
    const { state } = await import(apiModulePath);
    const { renderIssuesList } = await import(issuesModulePath);
    const prevMeta = state.projectMeta;
    const prevUser = state.user;

    state.user = { id: 1, name: 'Alice', role: 'admin' };
    state.projectMeta = {
      project: { id: 1, project_key: 'DEMO', name: 'Demo' },
      statuses: [{ id: 1, name: '未対応', color: '#E5484D' }],
      issueTypes: [{ id: 1, name: 'タスク', color: '#1C7ED6' }],
      categories: [],
      milestones: [],
      members: [{ id: 1, name: 'Alice', avatar_color: '#4655C4' }],
    };

    const issuesPayload = {
      total: 1,
      issues: [
        {
          id: 101,
          issue_key: 'DEMO-1',
          summary: 'Slideover click handling issue',
          issue_type_name: 'タスク',
          issue_type_color: '#1C7ED6',
          status_id: 1,
          status_name: '未対応',
          status_color: '#E5484D',
          priority_id: 3,
          is_closed: 0,
          child_count: 1,
          child_closed_count: 0,
          created_at: '2026-12-01 10:00:00',
          updated_at: '2026-12-02 10:00:00',
        },
      ],
    };

    const fetchedIssues: string[] = [];
    const fakeFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = requestUrl(input);
      if (url.startsWith('/api/projects/DEMO/issues?')) {
        return jsonResponse(issuesPayload);
      }
      if (url === '/api/issues/DEMO-1') {
        fetchedIssues.push(url);
        return jsonResponse({
          issue: { ...issuesPayload.issues[0], description: 'Slideover body' },
          comments: [],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      await withBrowserEnv(fakeFetch, async () => {
        let html = '';
        let hostHtml = '';
        let rows: MockEl[] = [];
        let toggleBulkBtns: MockEl[] = [];
        const controls = new Map<string, MockEl>();

        const host = makeMockEl('DIV', { id: 'issue-slideover-host' });
        Object.defineProperty(host, 'innerHTML', {
          get: () => hostHtml,
          set: (next: string) => {
            hostHtml = next;
          },
        });
        host.querySelector = (sel: string) => {
          if (
            sel === '#close-slideover' ||
            sel === '#slide-pass-ball-btn' ||
            sel === '#slide-status-sel' ||
            sel === '#slide-comment-form'
          ) {
            return makeMockEl('DIV', { id: sel.slice(1) });
          }
          return null;
        };

        const container = makeMockEl('DIV');
        Object.defineProperty(container, 'innerHTML', {
          get: () => html,
          set: (next: string) => {
            html = next;
            hostHtml = '';
            controls.clear();
            rows = [];
            for (const match of next.matchAll(/data-row-key="([^"]+)"/g)) {
              rows.push(makeMockEl('TR', { dataset: { rowKey: match[1] } }));
            }
            toggleBulkBtns = next.includes('data-issues-action="toggle-bulk"') ? [makeMockEl('BUTTON')] : [];
          },
        });
        container.querySelector = (sel: string) => {
          if (sel === '#issue-slideover-host') return html.includes('id="issue-slideover-host"') ? host : null;
          if (sel === '#f-ms' || sel === '#f-assignee') return null;
          if (
            sel === '#toggle-search-panel' ||
            sel === '#f-assignee-me' ||
            sel === '#f-keyword' ||
            sel === '#copy-short-url' ||
            sel === '#save-filter-btn'
          ) {
            let el = controls.get(sel);
            if (!el) {
              el = makeMockEl('DIV', { id: sel.slice(1) });
              controls.set(sel, el);
            }
            return el;
          }
          return null;
        };
        container.querySelectorAll = (sel: string) => {
          if (sel === 'tbody tr[data-row-key]') return rows;
          if (sel === '[data-issues-action="toggle-bulk"]') return toggleBulkBtns;
          return [];
        };

        await renderIssuesList(container, 'DEMO');

        assert.match(html, /<div id="issue-slideover-host" class="split-sidepanel-host"><\/div>/);
        assert.deepEqual(findInlineHandlers(html), []);
        assert.match(html, /data-stop-row-click/);
        assert.equal(rows.length, 1);

        // Clicking interactive controls inside a row must not open the slideover.
        for (const interactive of ['a', 'input', 'button', 'label', '[data-stop-row-click]']) {
          rows[0].onclick?.(makeClickTarget([interactive]));
        }
        assert.deepEqual(fetchedIssues, []);
        assert.equal(hostHtml, '');

        // Clicking a non-interactive cell on the row opens the slideover.
        rows[0].onclick?.(makeClickTarget([]));
        await new Promise((r) => setTimeout(r, 0));
        assert.deepEqual(fetchedIssues, ['/api/issues/DEMO-1']);
        assert.match(hostHtml, /class="issue-slideover"/);

        // Toggling bulk mode renders the checkbox column cleanly with data-stop-row-click and zero inline onclick.
        toggleBulkBtns[0].onclick?.();
        await new Promise((r) => setTimeout(r, 0));
        assert.match(html, /class="issue-chk"/);
        assert.deepEqual(findInlineHandlers(html), []);
      });
    } finally {
      state.projectMeta = prevMeta;
      state.user = prevUser;
    }
  });
});

describe('Readonly copyable inputs select all text on click via JS listeners', () => {
  it('binds click-to-select cleanly in bindSelectOnClick and across git, org-settings, and space settings views', async () => {
    const { bindSelectOnClick, state } = await import(apiModulePath);
    const { renderGit } = await import(gitModulePath);
    const { renderOrgSettings } = await import(orgSettingsModulePath);
    const { renderSpaceSettings } = await import(settingsModulePath);

    // Direct helper check.
    const inputA = makeMockEl('INPUT', { value: 'https://tasklog.example.com/a' });
    const inputB = makeMockEl('INPUT', { value: 'https://tasklog.example.com/b' });
    const helperRoot = makeMockEl('DIV');
    helperRoot.querySelectorAll = (sel: string) => (sel === '[data-select-on-click]' ? [inputA, inputB] : []);
    bindSelectOnClick(helperRoot);
    inputA.onclick?.();
    inputB.onclick?.();
    assert.equal(inputA.selectCalls, 1);
    assert.equal(inputB.selectCalls, 1);

    const prevUser = state.user;
    const prevSpace = state.space;

    try {
      // 1) Git webhook tab readonly input.
      await withBrowserEnv(
        async (input) => {
          const url = requestUrl(input);
          if (url === '/api/projects/DEMO/git/repos') {
            return jsonResponse({ repos: [{ id: 1, owner: 'demo', repo: 'app', default_branch: 'main' }] });
          }
          if (url.includes('/pulls')) {
            return jsonResponse({ items: [] });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        },
        async () => {
          let bodyHtml = '';
          const selectInputs: MockEl[] = [];
          const tabBtns: MockEl[] = [];

          const bodyEl = makeMockEl('DIV', { id: 'git-tab-body' });
          Object.defineProperty(bodyEl, 'innerHTML', {
            get: () => bodyHtml,
            set: (next: string) => {
              bodyHtml = next;
              selectInputs.length = 0;
              if (next.includes('data-select-on-click')) selectInputs.push(makeMockEl('INPUT'));
            },
          });
          bodyEl.querySelectorAll = (sel: string) => (sel === '[data-select-on-click]' ? selectInputs : []);

          const container = makeMockEl('DIV');
          let outerHtml = '';
          Object.defineProperty(container, 'innerHTML', {
            get: () => outerHtml,
            set: (next: string) => {
              outerHtml = next;
              tabBtns.length = 0;
              tabBtns.push(makeMockEl('BUTTON', { dataset: { gitTab: 'webhook' } }));
            },
          });
          container.querySelector = (sel: string) => {
            if (sel === '#git-tab-body') return bodyEl;
            if (sel === '#gh-add-repo-btn') return makeMockEl('BUTTON');
            return null;
          };
          container.querySelectorAll = (sel: string) => (sel === '[data-git-tab]' ? tabBtns : []);

          await renderGit(container, 'DEMO');
          tabBtns[0].onclick?.();

          assert.match(bodyHtml, /data-select-on-click/);
          assert.deepEqual(findInlineHandlers(bodyHtml), []);
          assert.equal(selectInputs.length, 1);
          selectInputs[0].onclick?.();
          assert.equal(selectInputs[0].selectCalls, 1);
        }
      );

      // 2) Org settings SCIM provisioning readonly input.
      state.user = { id: 1, name: 'Admin', role: 'admin', email: 'admin@example.com' };
      state.space = { space_name: 'Demo', theme: 'indigo' };
      await withBrowserEnv(
        async (input) => {
          const url = requestUrl(input);
          if (url === '/api/org') {
            return jsonResponse({ org: { scim_enabled: 1, has_scim_token: 0 } });
          }
          if (url === '/api/users?status=pending') {
            return jsonResponse({ users: [] });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        },
        async () => {
          let html = '';
          const scimInputs: MockEl[] = [];
          const scimForm = makeMockEl('FORM', { id: 'org-scim-form' });
          scimForm.querySelectorAll = (sel: string) => (sel === '[data-select-on-click]' ? scimInputs : []);

          const container = makeMockEl('DIV');
          Object.defineProperty(container, 'innerHTML', {
            get: () => html,
            set: (next: string) => {
              html = next;
              scimInputs.length = 0;
              if (next.includes('data-select-on-click')) scimInputs.push(makeMockEl('INPUT'));
            },
          });
          container.querySelector = (sel: string) => {
            if (sel === '#org-scim-form') return scimForm;
            if (sel === '#gen-scim-token-btn') return makeMockEl('BUTTON');
            return null;
          };

          await renderOrgSettings(container, 'provisioning');

          assert.match(html, /\/api\/scim\/v2" data-select-on-click/);
          assert.deepEqual(findInlineHandlers(html), []);
          assert.equal(scimInputs.length, 1);
          scimInputs[0].onclick?.();
          assert.equal(scimInputs[0].selectCalls, 1);
        }
      );

      // 3) Space/personal API settings MCP command readonly input.
      await withBrowserEnv(
        async (input) => {
          const url = requestUrl(input);
          if (url === '/api/bootstrap') {
            return jsonResponse({
              space: { space_name: 'Demo', theme: 'indigo' },
              user: { id: 1, name: 'Admin', role: 'admin', email: 'admin@example.com' },
            });
          }
          if (url === '/api/users/me/api-keys') {
            return jsonResponse({ api_keys: [] });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        },
        async () => {
          let html = '';
          const mcpInputs: MockEl[] = [];
          const container = makeMockEl('DIV');
          Object.defineProperty(container, 'innerHTML', {
            get: () => html,
            set: (next: string) => {
              html = next;
              mcpInputs.length = 0;
              if (next.includes('id="mcp-command-in"') && next.includes('data-select-on-click')) {
                mcpInputs.push(makeMockEl('INPUT'));
              }
            },
          });
          container.querySelector = (sel: string) => {
            if (sel === '#copy-mcp-command') return makeMockEl('BUTTON');
            return null;
          };
          container.querySelectorAll = (sel: string) => (sel === '[data-select-on-click]' ? mcpInputs : []);

          await renderSpaceSettings(container, 'api');

          assert.match(html, /id="mcp-command-in"[^>]*data-select-on-click/);
          assert.deepEqual(findInlineHandlers(html), []);
          assert.equal(mcpInputs.length, 1);
          mcpInputs[0].onclick?.();
          assert.equal(mcpInputs[0].selectCalls, 1);
        }
      );
    } finally {
      state.user = prevUser;
      state.space = prevSpace;
    }
  });
});
