import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as chatRoute from '../../routes/api/ai/chat.ts';
import * as reviewRoute from '../../routes/api/ai/review.ts';
import * as summarizeRoute from '../../routes/api/ai/summarize-issue.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

describe('AI requests', () => {
  it('stop at the hourly limit per user, and refuse an oversized text', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    let calls = 0;
    const AI = {
      async run() {
        calls++;
        return { response: 'ok' };
      },
    };
    const app = createRouteApp({ DB, AI } as unknown as Env, {
      '/api/ai/chat': chatRoute,
      '/api/ai/review': reviewRoute,
      '/api/ai/summarize-issue': summarizeRoute,
    });
    const keyOf = (handle: string) => {
      const { id } = sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number };
      return { 'X-API-Key': issueApiKey(sqlite, id) };
    };
    const tanaka = keyOf('tanaka');
    const post = (path: string, body: object, headers = tanaka) => app.request(path, { method: 'POST', headers, body });
    const review = (text: string) => post('/api/ai/review', { text, target: 'comment' });

    assert.equal((await review('x'.repeat(50_001))).status, 400);
    assert.equal((await post('/api/ai/chat', { message: 'x'.repeat(4_001) })).status, 400);
    for (let n = 0; n < 60; n++) assert.equal((await review('推敲して')).status, 200);
    for (const over of [
      await review('推敲して'),
      await post('/api/ai/chat', { projectKey: 'TASK', message: '進捗は？' }),
      await post('/api/ai/summarize-issue', { issueKey: 'TASK-1' }),
    ]) {
      assert.deepEqual([over.status, over.data.error?.code], [429, 'RATE_LIMITED']);
      assert.ok(Number(over.headers.get('Retry-After')) > 0);
    }
    assert.equal(calls, 60);
    assert.equal((sqlite.prepare("SELECT count FROM rate_limits WHERE bucket_key LIKE 'ai:%'").get() as { count: number }).count, 60);
    assert.equal((await post('/api/ai/review', { text: '推敲して' }, keyOf('sato'))).status, 200);
  });
});
