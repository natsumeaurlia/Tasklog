import { it } from 'bun:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { EMOJI } from '../../spec/comment-reactions.ts';

const viewPath = '../../src/views/comment-inbox.ts';
const apiPath = '../../src/api.ts';
const markdownPath = '../../src/markdown.ts';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const card = (id: number) => ({
  id,
  issue_id: id + 100,
  reply_id: null,
  comment_id: id + 10,
  my_reaction: null,
  issue_key: `TASK-${id}`,
  issue_summary: `課題${id}`,
  is_read: 0,
  read_version: 0,
  is_internal: Number(id === 1),
  content: '**確認**をお願いします ![remote](https://example.com/test.png)',
  sender_name: '佐藤',
  created_at: '2026-01-01 00:00:00',
  reason: 'mention',
});

it('ignores late bell counts and failed-read rollbacks from a previous login but accepts same-session navigation', async () => {
  const { window } = new JSDOM('<button id="nav-notif-btn"></button>');
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const { state, beginUnreadRequest, setUnreadNotifications, resetUnreadNotifications, isCurrentUnreadSession } = await import(apiPath);
  const { user, unreadNotifications } = state;
  try {
    Object.assign(globalThis, { document: window.document });
    state.user = { id: 1 };
    resetUnreadNotifications(6);
    const write = beginUnreadRequest();
    setUnreadNotifications(5, write);
    const count = beginUnreadRequest();
    state.user = null;
    resetUnreadNotifications(0);
    state.user = { id: 2 };
    resetUnreadNotifications(1);
    assert.equal(isCurrentUnreadSession(write), false);
    assert.equal(setUnreadNotifications(6, write), false);
    assert.equal(setUnreadNotifications(5, count), false);
    assert.equal(state.unreadNotifications, 1);
    assert.equal(window.document.querySelector('.badge-dot')?.textContent, '1');
    const next = beginUnreadRequest();
    window.document.body.innerHTML = '<button id="nav-notif-btn"></button>';
    assert.equal(setUnreadNotifications(3, next), true);
    assert.equal(window.document.querySelector('.badge-dot')?.textContent, '3');
    resetUnreadNotifications(2);
    assert.equal(isCurrentUnreadSession(next), false);
  } finally {
    state.user = user;
    resetUnreadNotifications(unreadNotifications);
    if (saved) Object.defineProperty(globalThis, 'document', saved);
    else Reflect.deleteProperty(globalThis, 'document');
    window.close();
  }
});

it('previews a reaction, undoes a swipe and retries a private reply without posting it twice', async () => {
  const { window } = new JSDOM('<button id="nav-notif-btn"></button><main></main><div id="modal-root"></div>');
  const { document, HTMLDialogElement, MutationObserver } = window;
  Object.assign(window, { matchMedia: () => ({ matches: true }) });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  const writes: { path: string; body: unknown }[] = [];
  const replyPath = '/api/issues/101/comments/11/reply';
  const failed = new Set([replyPath]);
  let pending: Promise<void> | undefined;
  let bellCount = 5;
  let holdCounts: Promise<void> | undefined;
  let conflict = false;
  const send = async (path: string, { method, body }: RequestInit) => {
    if (path.endsWith('/comment-reactions'))
      return Response.json({
        reactions: [{ ...card(1), emoji: EMOJI.revise, responded_at: card(1).created_at }],
        nextBefore: null,
      });
    if (path.endsWith('?limit=0')) await holdCounts;
    if (path.includes('notification_id=2'))
      return Response.json({
        unreadCount: 1,
        attentionCount: 1,
        unreadNotifications: 4,
        nextBefore: null,
        notifications: [{ ...card(2), is_read: 1, read_version: 9, content: '更新後' }],
      });
    if (method === 'GET')
      return Response.json({
        unreadCount: bellCount - 3,
        attentionCount: bellCount - 3,
        unreadNotifications: bellCount,
        nextBefore: null,
        notifications: [{ ...card(2), via_connector: 1, content: '**確認** ![remote](https://example.com/test.png)' }, card(1)],
      });
    const data = typeof body === 'string' ? JSON.parse(body) : undefined;
    writes.push({ path, body: data });
    await pending;
    if (conflict) return Response.json({ error: '既読状態が変更されています' }, { status: 409 });
    if (failed.delete(path)) return Response.json({ error: '保存失敗' }, { status: 503 });
    if (!pending) bellCount += data?.is_read === false ? 1 : -1;
    return Response.json({ ok: true, commentId: 52, read_version: 7 });
  };
  const globals = { window, document, HTMLDialogElement, MutationObserver, fetch: send };
  const saved = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  const { state, setUnreadNotifications } = await import(apiPath);
  await import(markdownPath);
  const previous = state.unreadNotifications;
  try {
    Object.assign(globalThis, globals);
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    const { mountCommentInbox } = await import(viewPath);
    const $ = (s: string) => document.querySelector(s)!;
    const click = async (s: string) => {
      $(s).click();
      await tick();
    };
    const key = (key: string) => $('dialog').dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
    state.unreadNotifications = 4;
    mountCommentInbox($('main'), 'TASK');
    await click('#comment-inbox-trigger');
    assert.equal($('#nav-notif-btn .badge-dot').textContent, '5');
    assert.match($('.inbox-author').textContent, /AI連携/);
    assert.equal($('.md-body strong').textContent, '確認');
    assert.equal(document.querySelector('.md-body img'), null);
    key('ArrowLeft');
    await tick();
    assert.equal($('.inbox-meta a').textContent.trim(), 'TASK-1');
    assert.equal(document.querySelector('.md-body img'), null);
    assert.equal(writes.length, 0);
    await click('.inbox-back');
    assert.equal($('.inbox-card').dataset.right, '既読');
    assert.equal(document.querySelector('.inbox-reactions [aria-pressed="true"]'), null);
    await click('[aria-label="ありがとう"]');
    assert.equal(writes.length, 0);
    assert.equal($('.inbox-card').dataset.right, EMOJI.thanks);
    assert.equal($('[aria-label="ありがとう"]').textContent, EMOJI.thanks);
    assert.equal(document.querySelector('.reaction-option[title]'), null);
    key('ArrowRight');
    key('ArrowRight');
    await tick();
    assert.equal($('#nav-notif-btn .badge-dot').textContent, '4');
    assert.equal($('#comment-inbox-trigger span').textContent, '1');
    assert.ok($('.inbox-result').textContent.includes(EMOJI.thanks));
    assert.equal($('.inbox-card').dataset.right, '既読');
    assert.equal(document.querySelector('.inbox-reactions [aria-pressed="true"]'), null);
    await click('.inbox-back');
    assert.equal($('#nav-notif-btn .badge-dot').textContent, '5');
    const path = '/api/issues/TASK-2/comments/12/reaction';
    const undoId = (writes.at(-1)!.body as { undo_id: string }).undo_id;
    assert.ok(undoId);
    const swipeId = (writes[0].body as { request_id: string }).request_id;
    assert.ok(swipeId);
    assert.deepEqual(writes.slice(), [
      { path, body: { emoji: EMOJI.thanks, notification_id: 2, is_read: true, if_emoji: 'none', if_read_version: 0, request_id: swipeId } },
      { path, body: { emoji: 'none', notification_id: 2, is_read: false, if_emoji: EMOJI.thanks, if_read_version: 7, undo_id: undoId } },
    ]);
    await click('[data-unread]');
    await click('[data-reply]');
    assert.match($('.inbox-reply label').textContent, /社内メモ/);
    $('#inbox-text').value = '確認しました';
    key('ArrowRight');
    await click('.inbox-reply [type="submit"]');
    assert.equal($('#inbox-text').value, '確認しました');
    assert.equal($('.inbox-error').textContent, '保存失敗');
    await click('.inbox-reply [type="submit"]');
    const request_id = (writes.at(-1)!.body as { request_id: string }).request_id;
    assert.match(request_id, /^[a-z0-9-]{7,64}$/i);
    const reply = {
      path: replyPath,
      body: { request_id, if_read_version: 0, content: '確認しました', is_internal: true, notification_id: 1, last_reply_id: 0 },
    };
    assert.deepEqual(writes.slice(2), [reply, reply]);
    assert.match($('.inbox-empty').textContent, /未読のコメントが1件/);
    await click('[data-filter="responses"]');
    assert.ok($('.response-list').textContent.includes(EMOJI.revise));
    assert.doesNotMatch($('.response-list').textContent, /要修正/);
    assert.equal($('.response-list a').getAttribute('href'), '/view/TASK-1?comment=11');
    assert.equal($('.inbox-controls').hidden, true);
    assert.equal(writes.length, 4);

    // A delayed POST can finish after a newly opened dialog has already loaded the updated bell count.
    await click('#comment-inbox-trigger');
    await click('[aria-label="確認中"]');
    await click('[aria-label="確認中"]');
    assert.equal($('.inbox-card').dataset.right, '既読');
    let finish!: () => void;
    pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await click('[data-read]');
    const readId = (writes.at(-1)!.body as { request_id: string }).request_id;
    assert.ok(readId);
    assert.deepEqual(writes.at(-1), {
      path,
      body: { emoji: 'keep', notification_id: 2, is_read: true, if_read_version: 0, request_id: readId },
    });
    bellCount = 4;
    await click('#comment-inbox-trigger');
    assert.equal(state.unreadNotifications, 4);
    let finishSecond!: () => void;
    pending = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    await click('[data-read]');
    bellCount = 3;
    finish();
    await tick();
    assert.equal(state.unreadNotifications, 3);
    finishSecond();
    await tick();
    assert.equal(state.unreadNotifications, 3);

    // A bell read invalidates even a count response already on its way to the connected trigger.
    $('#comment-inbox-trigger').dispatchEvent(new window.Event('refresh'));
    setUnreadNotifications(2);
    await tick();
    assert.equal(state.unreadNotifications, 2);
    bellCount = 2;
    $('#comment-inbox-trigger').dispatchEvent(new window.Event('refresh'));
    await tick();
    assert.equal(state.unreadNotifications, 2);

    pending = undefined;
    await click('#comment-inbox-trigger');
    await click('[data-reply]');
    $('#inbox-text').value = '残しておく下書き';
    conflict = true;
    await click('.inbox-reply [type="submit"]');
    const savedWrites = writes.length;
    await click('[data-reload-card]');
    assert.equal(writes.length, savedWrites);
    assert.equal($('#inbox-text').value, '残しておく下書き');
    assert.match($('.md-body').textContent, /更新後/);
    conflict = false;
    let release!: () => void;
    holdCounts = new Promise<void>((resolve) => {
      release = resolve;
    });
    await click('.inbox-reply [type="submit"]');
    assert.equal((writes.at(-1)!.body as { if_read_version: number }).if_read_version, 9);
    assert.equal($('.inbox-reply').hidden, true);
    assert.match($('.inbox-card').textContent, /TASK-1/);
    assert.equal($('[data-filter="read"]').disabled, false);
    release();
    await tick();
  } finally {
    state.unreadNotifications = previous;
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
    else Reflect.deleteProperty(DOMPurify, 'sanitize');
    window.close();
  }
});

async function withGlobalInbox(
  send: (path: string, init: RequestInit) => Promise<Response>,
  run: (window: JSDOM['window'], open: (mode: 'list' | 'cards') => Promise<void>) => Promise<void>
) {
  const { window } = new JSDOM(
    '<main class="app-shell"><div class="notification-switch"><button id="nav-notif-btn"></button><button id="nav-card-btn"></button></div></main>'
  );
  const { document, HTMLDialogElement } = window;
  Object.assign(window, { matchMedia: () => ({ matches: true }) });
  HTMLDialogElement.prototype.show = function () {
    this.open = true;
  };
  const globals = { window, document, HTMLDialogElement, fetch: send };
  const saved = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  const { state } = await import(apiPath);
  const previous = state.unreadNotifications;
  try {
    await import(markdownPath);
    Object.assign(globalThis, globals);
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    const { toggleGlobalInbox } = await import(viewPath);
    const open = async (mode: string) => {
      toggleGlobalInbox(mode, () => {});
      await tick();
    };
    await run(window, open);
  } finally {
    state.unreadNotifications = previous;
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
    else Reflect.deleteProperty(DOMPurify, 'sanitize');
    window.close();
  }
}

it('shows non-comment notices in both views and pins privately with one versioned write', async () => {
  const row = { ...card(3), comment_id: null, content: null, reason: 'assign', pinned: 0, completed: 0, work_version: 0 };
  const writes: unknown[] = [];
  const send = async (path: string, { method, body }: RequestInit) => {
    if (method === 'POST') {
      assert.ok(typeof body === 'string');
      const input = JSON.parse(body);
      writes.push({ path, input });
      row.is_read = Number(input.is_read);
      row.read_version++;
      row.work_version++;
      row.pinned = Number(input.pinned);
      return Response.json({ read_version: row.read_version, work_version: row.work_version });
    }
    const count = 1 - row.is_read;
    return Response.json({
      unreadCount: count,
      unreadNotifications: count,
      attentionCount: 0,
      notifications: count ? [row] : [],
      nextBefore: null,
    });
  };
  await withGlobalInbox(send, async (window, open) => {
    const { state } = await import(apiPath);
    const { document } = window;
    await open('list');
    assert.match(document.querySelector('.inbox-item')!.textContent, /担当者に追加/);
    assert.equal(document.querySelector('[data-answer]'), null);
    await open('cards');
    assert.ok(document.querySelector('.inbox-response-row')!.hidden);
    const key = async (key: string) => {
      document.querySelector('dialog')!.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
      await tick();
    };
    await key('ArrowLeft');
    assert.equal(writes.length, 0);
    document.querySelector('.inbox-back')!.click();
    await tick();
    await key('ArrowUp');
    assert.equal(state.unreadNotifications, 0);
    assert.equal(document.querySelector('.inbox-show-work')!.textContent, '仕事を見る');
    await key('z');
    assert.equal(state.unreadNotifications, 1);
    assert.deepEqual(writes, [
      {
        path: '/api/notifications/3/state',
        input: { if_read_version: 0, is_read: true, if_work_version: 0, pinned: true, completed: false },
      },
      {
        path: '/api/notifications/3/state',
        input: { if_read_version: 1, is_read: false, if_work_version: 1, pinned: false, completed: false },
      },
    ]);
    await open('list');
    const link = document.querySelector('a[data-open]')!;
    link.addEventListener('click', (event: Event) => event.preventDefault());
    link.dispatchEvent(new window.MouseEvent('click', { ctrlKey: true, bubbles: true, cancelable: true }));
    await tick();
    assert.equal(state.unreadNotifications, 0);
    assert.equal(document.querySelector('.inbox-item.unread'), null);
    assert.equal(writes.length, 3);
  });
});

it('defers dashboard changes through a pending load and an open reply without replacing draft text', async () => {
  const row = { ...card(4), pinned: 0, completed: 0, work_version: 0 };
  const writes: { if_work_version: number }[] = [];
  let pages = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const send = async (path: string, { method, body }: RequestInit) => {
    if (method === 'POST') {
      assert.ok(typeof body === 'string');
      writes.push(JSON.parse(body));
      return Response.json({ read_version: 1, work_version: row.work_version + 1 });
    }
    const result = Response.json({ unreadCount: 1, attentionCount: 1, unreadNotifications: 1, notifications: [row], nextBefore: null });
    if (!path.includes('limit=0') && ++pages === 1) await pending;
    return result;
  };
  await withGlobalInbox(send, async (window, open) => {
    const $ = (selector: string) => window.document.querySelector(selector)!;
    const change = (pinned: number) => {
      row.pinned = pinned;
      row.work_version++;
      $('dialog').dispatchEvent(new window.CustomEvent('workchanged', { detail: row.issue_id }));
    };
    await open('cards');
    change(1);
    release();
    await tick();
    assert.equal(pages, 2);
    assert.match($('[data-pin]').textContent, /ピン済み/);
    $('[data-reply]').click();
    $('#inbox-text').value = '入力中の返信';
    change(0);
    assert.equal(pages, 2);
    assert.equal($('#inbox-text').value, '入力中の返信');
    assert.equal($('.inbox-reply').hidden, false);
    $('[data-cancel]').click();
    await tick();
    assert.equal(pages, 3);
    assert.match($('[data-pin]').textContent, /ピン留め/);
    $('[data-pin]').click();
    await tick();
    assert.equal(writes[0].if_work_version, 2);
  });
});

it('keeps a filtered bulk read off the unscoped route even when the server does not support it', async () => {
  const requests: string[] = [];
  const send = async (path: string, { method }: RequestInit) => {
    if (method === 'POST') {
      requests.push(path);
      return Response.json({ error: '未対応' }, { status: 404 });
    }
    const content = '見てください。\n\n[構成図](/diagrams/d_flow?view=embed&anchor=a_page&rev=3)';
    return Response.json({
      unreadCount: 1,
      attentionCount: 1,
      unreadNotifications: 1,
      notifications: [{ ...card(2), content }],
      nextBefore: null,
    });
  };
  await withGlobalInbox(send, async (window, open) => {
    const $ = (selector: string) => window.document.querySelector(selector)!;
    await open('list');
    assert.equal($('.inbox-item p').textContent, '見てください。\n\n図「構成図」');
    $('[data-filter="attention"]').click();
    await tick();
    $('.inbox-read-all').click();
    await tick();
    assert.deepEqual(requests, ['/api/notifications/read-filtered?filter=attention']);
    assert.equal($('.inbox-error').hidden, false);
    assert.ok($('.inbox-item.unread'));
  });
});
