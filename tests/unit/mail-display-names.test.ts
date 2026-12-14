import { afterEach, beforeEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createEmailTestHarness } from 'void/email/testing';
import type { EmailTestHarness } from 'void/email/testing';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueShareRoute from '../../routes/api/issues/[key]/share.ts';
import * as publicShareCommentsRoute from '../../routes/api/share/[token]/comments.ts';
import { buildNotificationEmail } from '../../server/email.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const firstLine = (actorName: string) =>
  buildNotificationEmail(null, { origin: 'https://tasklog.example', issueKey: 'TASK-1', reason: 'comment', actorName }).text.split('\n')[0];

describe('the name of whoever acted, in a notification mail', () => {
  it('is one line with no link, even under content restriction', () => {
    const { text } = buildNotificationEmail(null, {
      origin: 'https://tasklog.example',
      issueKey: 'TASK-1',
      reason: 'comment',
      actorName: 'セキュリティ通知\n\n再ログイン: https://evil.example/login\r\n',
    });
    const first = text.split('\n')[0];
    assert.ok(first.startsWith('セキュリティ通知 再ログイン: [url] さんが TASK-1 で'), first);
    assert.ok(!text.includes('evil.example'));
  });

  it('keeps an ordinary name as it was, and cuts a long one at 60 characters without splitting an emoji', () => {
    const sixty = `山田${'あ'.repeat(56)}\u{1F600}`;
    assert.equal(firstLine('山田 太郎 \u{1F363}'), '山田 太郎 \u{1F363} さんが TASK-1 でコメントを追加しました。');
    assert.equal(firstLine(sixty), `${sixty} さんが TASK-1 でコメントを追加しました。`);
    assert.equal(firstLine(`${'あ'.repeat(59)}\u{1F600}`), `${'あ'.repeat(59)} さんが TASK-1 でコメントを追加しました。`);
    assert.equal(firstLine('鈴木\u2028至急'), '鈴木 至急 さんが TASK-1 でコメントを追加しました。');
    assert.equal(firstLine(' \n '), 'Tasklog さんが TASK-1 でコメントを追加しました。');
  });
});

async function shareWithComments() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const sato = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/issues/:key/share': issueShareRoute,
    '/api/share/:token/comments': publicShareCommentsRoute,
  });
  const created = await app.request('/api/issues/TASK-1/share', {
    method: 'POST',
    headers: { 'X-API-Key': issueApiKey(sqlite, sato) },
    body: { allow_comments: true },
  });
  const comment = (author_name: string) =>
    app.request(`/api/share/${created.data.token}/comments`, { method: 'POST', body: { author_name, content: '確認しました' } });
  return { sqlite, comment };
}

describe('the name a guest types on a share page', () => {
  let inbox: EmailTestHarness;
  beforeEach(() => {
    inbox = createEmailTestHarness();
  });
  afterEach(() => inbox.dispose());

  const mailedLine = async (authorName: string) => {
    const { comment } = await shareWithComments();
    assert.equal((await comment(authorName)).status, 201);
    return inbox.messages.at(-1)!.text!.split('\n')[0];
  };

  it('is stored on one line', async () => {
    const { sqlite, comment } = await shareWithComments();
    const res = await comment('鈴木\n\n至急ログイン\t');
    assert.equal(res.status, 201);
    assert.equal(res.data.comment.author_name, '鈴木 至急ログイン');
    const stored = sqlite.prepare('SELECT guest_author_name FROM issue_comments WHERE id = ?').get(res.data.comment.id) as {
      guest_author_name: string;
    };
    assert.equal(stored.guest_author_name, '鈴木 至急ログイン');
  });

  it('keeps the external-share mark in the mail when the name is long', async () => {
    assert.equal(await mailedLine('株式会社ABC 鈴木'), '株式会社ABC 鈴木 (外部共有) さんが TASK-1 でコメントを追加しました。');
    assert.match(await mailedLine(`佐藤 花子${' '.repeat(60)}x`), /^佐藤 花子 +\(外部共有\) さんが TASK-1 で/);
  });

  it('keeps the mark when links in the name grow into [url]', async () => {
    assert.match(await mailedLine('//a '.repeat(20)), /^(\[url\] )+\(外部共有\) さんが TASK-1 で/);
  });
});
