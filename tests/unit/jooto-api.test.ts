import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import * as v from 'valibot';
import { jootoApi } from '../../cli/src/jooto/api-client.ts';
import { jootoApiFixture } from '../helpers/jooto-api-fixture.ts';

const board = v.object({ id: v.number() });
function testClient(intercept: (url: URL) => Response | undefined) {
  let clock = 1_000;
  const waits: number[] = [];
  const fixture = jootoApiFixture(intercept);
  const api = jootoApi(
    {
      env: { JOOTO_API_KEY: 'jooto-test-only' },
      sleep(ms) {
        waits.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    },
    fixture.fetch,
    () => clock
  );
  return { api, waits, seen: fixture.seen };
}

describe('Jooto API v1 client', () => {
  it('retries 429 on the same page and waits for the reset before reading the next page', async () => {
    let calls = 0;
    const { api, waits, seen } = testClient(() => {
      if (++calls === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '2' } });
      if (calls === 2)
        return Response.json(
          { boards: [{ id: 7 }], page: 1, per_page: 1, total: 2, total_pages: 2 },
          { headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '8' } }
        );
    });
    assert.deepEqual(await api.list('boards', board), [{ id: 7 }, { id: 8 }]);
    assert.deepEqual(waits, [2_000, 5_000]);
    assert.deepEqual(
      seen.map((url) => url.searchParams.get('page')),
      ['1', '1', '2']
    );
  });

  it('bounds retries and reports a long rate limit without waiting for it', async () => {
    const limited = testClient(() => new Response(null, { status: 429 }));
    await assert.rejects(limited.api.list('boards', board), /HTTP 429/);
    assert.deepEqual(limited.waits, [1000, 2000, 4000]);
    const monthly = testClient(() => new Response(null, { status: 429, headers: { 'Retry-After': '86400' } }));
    await assert.rejects(monthly.api.list('boards', board), /利用上限/);
    assert.deepEqual(monthly.waits, []);
  });

  it('rejects changed totals, duplicate IDs and malformed JSON', async () => {
    for (const res of [
      Response.json({ boards: [{ id: 8 }], page: 2, total: 3, total_pages: 2 }),
      Response.json({ boards: [{ id: 7 }], page: 2, total: 2, total_pages: 2 }),
      new Response('incomplete'),
    ]) {
      const { api } = testClient((url) => (url.searchParams.get('page') === '2' ? res : undefined));
      await assert.rejects(api.list('boards', board), /応答の形式または件数/);
    }
  });

  it('does not return truncated or oversized attachments', async () => {
    const { api } = testClient(() => undefined);
    await assert.rejects(api.download('91', 5, 10), /attachments\/91/);
    await assert.rejects(api.download('91', 3, 10), /attachments\/91/);
    await assert.rejects(api.download('91', 4, 3), /attachments\/91/);
    assert.equal(new TextDecoder().decode(await api.download('91', 4, 4)), 'test');
  });
});
