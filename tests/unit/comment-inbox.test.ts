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
  comment_id: id + 10,
  my_reaction: null,
  issue_key: `TASK-${id}`,
  issue_summary: `課題${id}`,
  is_read: 0,
  is_internal: Number(id === 1),
  content: '**確認**をお願いします',
  sender_name: '佐藤',
  created_at: '2026-01-01 00:00:00',
  reason: 'mention',
});

it('previews a reaction, undoes a swipe and retries a private reply without posting it twice', async () => {
  const { window } = new JSDOM('<button id="nav-notif-btn"></button><main></main><div id="modal-root"></div>');
  const { document, HTMLDialogElement, MutationObserver } = window;
  Object.assign(window, { matchMedia: () => ({ matches: true }) });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  const writes: { path: string; body: unknown }[] = [];
  const failed = new Set(['/api/issues/TASK-1/comments', '/api/notifications/1/read']);
  let pending: Promise<void> | undefined;
  let bellCount = 5;
  const send = async (path: string, { method, body }: RequestInit) => {
    if (method === 'GET')
      return Response.json({
        unreadCount: 2,
        attentionCount: 2,
        unreadNotifications: bellCount,
        nextBefore: null,
        notifications: [{ ...card(2), via_connector: 1, content: '**確認** ![remote](https://example.com/test.png)' }, card(1)],
      });
    writes.push({ path, body: typeof body === 'string' ? JSON.parse(body) : undefined });
    await pending;
    return failed.delete(path) ? Response.json({ error: '保存失敗' }, { status: 503 }) : Response.json({ ok: true, previous: null });
  };
  const globals = { window, document, HTMLDialogElement, MutationObserver, fetch: send };
  const saved = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  const { state } = await import(apiPath);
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
    assert.equal(writes.length, 0);
    await click('.inbox-back');
    assert.equal($('.inbox-card').dataset.right, `${EMOJI.eyes} 見ました`);
    await click('[aria-label="ありがとう"]');
    assert.equal(writes.length, 0);
    assert.equal($('.inbox-card').dataset.right, `${EMOJI.thanks} ありがとう`);
    key('ArrowRight');
    key('ArrowRight');
    await tick();
    assert.equal($('#nav-notif-btn .badge-dot').textContent, '4');
    assert.equal($('#comment-inbox-trigger span').textContent, '1');
    assert.ok($('.inbox-result').textContent.includes(EMOJI.thanks));
    assert.equal($('.inbox-card').dataset.right, `${EMOJI.eyes} 見ました`);
    await click('.inbox-back');
    assert.equal($('#nav-notif-btn .badge-dot').textContent, '5');
    const path = '/api/issues/TASK-2/comments/12/reaction';
    assert.deepEqual(writes, [
      { path, body: { emoji: EMOJI.thanks, notification_id: 2, is_read: true } },
      { path, body: { emoji: 'none', notification_id: 2, is_read: false, if_emoji: EMOJI.thanks } },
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
    assert.equal($('[data-reply]').disabled, true);
    assert.match($('.inbox-error').textContent, /送信済み/);
    await click('[data-read]');
    const reply = { path: '/api/issues/TASK-1/comments', body: { content: '確認しました', is_internal: true } };
    const mark = { path: '/api/notifications/1/read', body: undefined };
    assert.deepEqual(writes.slice(2), [reply, reply, mark, mark]);
    assert.match($('.inbox-empty').textContent, /未読のコメントが1件/);

    // A delayed POST can finish after a newly opened dialog has already loaded the updated bell count.
    await click('#comment-inbox-trigger');
    await click('[data-emoji="none"]');
    assert.equal($('.inbox-card').dataset.right, '既読');
    let finish!: () => void;
    pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await click('[data-read]');
    assert.deepEqual(writes.at(-1), { path: '/api/notifications/2/read', body: undefined });
    bellCount = 4;
    await click('#comment-inbox-trigger');
    assert.equal(state.unreadNotifications, 4);
    finish();
    await tick();
    assert.equal(state.unreadNotifications, 4);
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
