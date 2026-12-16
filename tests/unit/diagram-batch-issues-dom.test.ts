import { describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { Scene } from '../../spec/diagrams/scene.ts';

// Exercise the actual route, editor selection and modal. Canvas rendering and
// the network are synthetic; the issue transaction is covered by route tests.
const viewPath = '../../src/views/diagrams.ts';
const apiPath = '../../src/api.ts';

async function until(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(check());
}

type Posted = { url: string; key: string; body: unknown };
async function withView(check: (w: JSDOM['window'], posts: Posted[]) => Promise<void>, variant = 'project') {
  const { window } = new JSDOM('<main></main>', { url: 'https://tasklog.test/diagrams/d_1/edit' });
  const { document } = window;
  const stage = document.querySelector('main')!;
  Object.defineProperty(document, 'fonts', { value: Object.assign(new window.EventTarget(), { ready: Promise.resolve() }) });
  Object.assign(window.HTMLCanvasElement.prototype, {
    getContext() {
      return { canvas: this };
    },
  });
  Object.assign(window.HTMLElement.prototype, { scrollIntoView() {} });
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: { open: boolean }) {
      this.open = true;
    },
    close(this: { open: boolean; dispatchEvent(event: unknown): void }) {
      this.open = false;
      this.dispatchEvent(new window.Event('close'));
    },
  });
  Object.defineProperties(window.HTMLElement.prototype, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  const scene: Scene = {
    schema: 1,
    pages: [
      {
        id: 'p_1',
        name: '申請',
        elements: Array.from({ length: 23 }, (_, i) => ({
          kind: 'rect',
          id: 'e_' + i,
          box: [i * 100, 0, 80, 40],
          text: i ? '内容' + i : '"><img src=x>',
          locked: i === 21,
          hidden: i === 22,
        })),
      },
    ],
  };
  const posts: Posted[] = [];
  let projectReads = 0;
  let detailReads = 0;
  let interrupted = true;
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const fetch = async (url: string, opts: { method: string; body: string; headers: Record<string, string> }) => {
    if (url === '/api/diagrams/d_1') {
      const stale = ++detailReads > 1 && variant === 'stale';
      const personal = variant === 'personal';
      return json({
        diagram: {
          id: 'd_1',
          title: '申請フロー',
          format: 'scene',
          head: stale ? 2 : 1,
          epoch: 1,
          write_mode: 'single',
          project_id: personal ? null : 1,
          kind: personal ? 'personal' : 'project',
        },
        revision: { rev: stale ? 2 : 1, source_blob: 'source' },
        capabilities: { can_edit: true, can_read_source: true },
        pages: [],
      });
    }
    if (url === '/api/diagrams/d_1/revisions/1/blobs/source') return json(scene);
    if (url === '/api/projects/1') {
      projectReads++;
      return json({
        project: { id: 1, project_key: 'TASK', name: 'テスト', my_role: variant === 'guest' ? 'guest' : 'member', subtasking_enabled: 1 },
        members: [{ id: 2, name: '担当者' }],
        issueTypes: [
          { id: 3, name: '作業' },
          { id: 4, name: '修正' },
        ],
        customFields: variant === 'required' ? [{ id: 5, name: '分類', field_type: 'select', options: ['A', 'B'], required: 1 }] : [],
      });
    }
    if (opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      const { issue, target, anchor_id } = body;
      const key = opts.headers['Idempotency-Key'];
      posts.push({ url, key, body });
      if (url.endsWith('/anchors')) return json({ anchor_id: 'a_' + target.elementId }, 201);
      if (url.endsWith('/issues')) {
        if (issue.summary === '変更後' && interrupted) {
          interrupted = false;
          throw new Error('Lost reply');
        }
        const id = Number(anchor_id.slice(4)) + 1;
        return json(
          {
            issue: { id, issue_key: 'TASK-' + id, project_id: 1 },
            link: { id: 'l_' + id, issue_id: id, diagram_id: 'd_1', anchor_id },
          },
          201
        );
      }
    }
    throw new Error('Unexpected request: ' + url);
  };
  const env = {
    window,
    document,
    location: window.location,
    Option: window.Option,
    AbortController: window.AbortController,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    fetch,
  };
  const previous = Object.keys(env).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  Object.assign(globalThis, env);
  const { state } = await import(apiPath);
  const user = state.user;
  state.user = { id: 1, role: 'member' };
  try {
    const { renderDiagrams } = await import(viewPath);
    const dispose = renderDiagrams(stage, { id: 'd_1', edit: true, realtime: false });
    try {
      await until(() => !!document.querySelector('.tld-stage'));
      const button = document.querySelector('[data-batch-issues]');
      if (variant === 'personal') expect(button).toBeNull();
      else expect(button.disabled).toBe(true);
      document.querySelector('.tld-stage').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
      if (button) expect(button.textContent).toContain('21件');
      await check(window, posts);
      if (variant === 'personal' || variant === 'stale') expect(projectReads).toBe(0);
    } finally {
      dispose();
    }
  } finally {
    state.user = user;
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    window.close();
  }
}

describe('batch issue editor entry', () => {
  test('paginates the real selection, preserves review edits and replays only the unconfirmed row, even after reopening', async () => {
    await withView(async ({ document }, posts) => {
      const trigger = document.querySelector('[data-batch-issues]');
      const row = () => document.querySelector('tbody tr');
      const submit = () => document.querySelector('[data-submit]');
      trigger.click();
      await until(() => !!row());
      expect(posts).toHaveLength(0);
      expect(document.querySelectorAll('tbody tr')).toHaveLength(20);
      expect(document.querySelector('dialog img')).toBeNull();
      const field = (name: string) => row().querySelector('[name=' + name + ']');
      field('summary').value = '変更後';
      field('assignee').value = '2';
      field('type').value = '4';
      field('due').value = '2026-12-31';
      field('parent').value = 'TASK-12';
      expect(field('embed').checked).toBe(true);
      field('embed').checked = false;
      document.querySelector('[data-next]').click();
      expect(document.querySelectorAll('tbody tr')).toHaveLength(1);
      document.querySelector('[data-prev]').click();
      expect(field('summary').value).toBe('変更後');
      expect(field('embed').checked).toBe(false);
      expect(field('parent').value).toBe('TASK-12');
      submit().click();
      submit().click();
      await until(() => submit().textContent.includes('1件のみ再送'));
      expect(posts).toHaveLength(42);
      expect(document.querySelectorAll('tr[data-state=created]')).toHaveLength(19);
      expect(document.querySelector('tr[data-state=created] input').disabled).toBe(true);
      expect(field('summary').disabled).toBe(true);
      document.querySelector('[data-close]').click();
      await until(() => !document.querySelector('dialog'));
      trigger.click();
      await until(() => !!row());
      expect(field('summary').value).toBe('変更後');
      expect(field('assignee').value).toBe('2');
      expect(field('type').value).toBe('4');
      expect(field('due').value).toBe('2026-12-31');
      submit().click();
      await until(() => submit().textContent === '作成完了');
      expect(posts).toHaveLength(43);
      const original = posts.find((post) => post.url.endsWith('/issues') && (post.body as { anchor_id: string }).anchor_id === 'a_e_0');
      expect(original?.body).toEqual({
        rev: 1,
        anchor_id: 'a_e_0',
        role: 'work',
        embed: false,
        issue: {
          project_id: 1,
          summary: '変更後',
          assignee_ids: [2],
          due_date: '2026-12-31',
          parent_issue_key: 'TASK-12',
          issue_type_id: 4,
          custom_fields: {},
        },
      });
      expect(original?.key).toBeTruthy();
      expect(posts.at(-1)).toEqual(original);
      expect(row().querySelector('a').getAttribute('href')).toBe('/view/TASK-1');
      expect(submit().disabled).toBe(true);
    });
  }, 10000);
  test('required project fields block unreviewed rows on another page, without starting any writes', async () => {
    await withView(async ({ document }, posts) => {
      document.querySelector('[data-batch-issues]').click();
      await until(() => !!document.querySelector('[name=cf_5]'));
      document.querySelector('[data-submit]').click();
      expect(posts).toHaveLength(0);
      for (const field of document.querySelectorAll('[name=cf_5]')) field.value = 'A';
      document.querySelector('[data-submit]').click();
      expect(document.querySelector('dialog [role=status][aria-live]').textContent).toContain('21行目');
      expect(document.querySelector('[name=cf_5]').getAttribute('aria-label')).toBe('21行目の分類');
      expect(posts).toHaveLength(0);
    }, 'required');
  });
  test('personal diagrams, stale heads, revoked edit roles and uncommitted IME titles do not expose a batch', async () => {
    for (const variant of ['personal', 'stale', 'guest', 'ime']) {
      await withView(async ({ document, CompositionEvent }, posts) => {
        if (variant === 'ime') document.querySelector('[name=diagram-title]').dispatchEvent(new CompositionEvent('compositionstart'));
        document.querySelector('[data-batch-issues]')?.click();
        if (variant !== 'personal')
          await until(() => /最新版|作成できません|変換を確定/.test(document.querySelector('.diagram-notice').textContent));
        expect(document.querySelector('dialog')).toBeNull();
        expect(posts).toHaveLength(0);
      }, variant);
    }
  });
});
