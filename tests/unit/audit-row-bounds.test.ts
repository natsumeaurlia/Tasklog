import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as auditLogsRoute from '../../routes/api/org/audit-logs.ts';
import { recordAuditLog } from '../../server/audit.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function harness() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  sqlite.exec('DELETE FROM audit_logs');
  const app = createRouteApp({ DB } as unknown as Env, { '/api/org/audit-logs': auditLogsRoute });
  const get = (query: string) => app.request(`/api/org/audit-logs?${query}`, { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });
  return { DB, sqlite, get };
}

describe('audit rows', () => {
  it('keep every free-text field to a bounded length', async () => {
    const { DB, sqlite } = await harness();
    const long = (c: string) => c.repeat(5000);
    await recordAuditLog(DB, {
      action: long('a'),
      category: long('c'),
      target: long('t'),
      user: { id: 1, name: long('n'), email: long('e') },
    });
    const row = sqlite
      .prepare(
        'SELECT length(actor_name) AS n, length(actor_email) AS e, length(action) AS a, length(category) AS c, length(target) AS t FROM audit_logs'
      )
      .get();
    assert.deepEqual({ ...row }, { n: 512, e: 512, a: 512, c: 512, t: 512 });
  });

  it('drop the half of an emoji that the cut splits', async () => {
    const { DB, sqlite } = await harness();
    await recordAuditLog(DB, { action: 'ログイン失敗', target: `${'y'.repeat(511)}\u{1F600}` });
    assert.deepEqual({ ...sqlite.prepare('SELECT target FROM audit_logs').get() }, { target: 'y'.repeat(511) });
  });

  it('keep the text after a NUL in the list', async () => {
    const { DB, get } = await harness();
    await recordAuditLog(DB, { action: 'ログイン失敗', target: 'visible\0suffix' });
    assert.equal((await get('')).data.logs[0].target, 'visible\u{FFFD}suffix');
  });

  it('still get written when a caller passes a number as the target', async () => {
    const { DB, sqlite } = await harness();
    await recordAuditLog(DB, { action: 'AIアシスタントに質問', target: 1 as unknown as string });
    assert.deepEqual({ ...sqlite.prepare('SELECT target FROM audit_logs').get() }, { target: '1' });
  });

  it('written before that bound come back cut to it from the list and the CSV', async () => {
    const { sqlite, get } = await harness();
    sqlite
      .prepare(
        "INSERT INTO audit_logs (actor_name, actor_email, action, category, target, created_at) VALUES (?, ?, ?, ?, ?, '2026-12-01 00:00:00')"
      )
      .run('n'.repeat(5000), 'e'.repeat(5000), 'a'.repeat(5000), 'c'.repeat(5000), 't'.repeat(5000));

    const [log] = (await get('')).data.logs;
    assert.deepEqual(Object.keys(log), [
      'id',
      'actor_id',
      'actor_name',
      'actor_email',
      'action',
      'category',
      'target',
      'details_json',
      'ip_address',
      'created_at',
      'user_agent',
      'location',
    ]);
    assert.deepEqual(
      [log.actor_name, log.actor_email, log.action, log.category, log.target],
      ['n'.repeat(512), 'e'.repeat(512), 'a'.repeat(512), 'c'.repeat(512), 't'.repeat(512)]
    );

    const [, line] = ((await get('format=csv')).data as string).split('\r\n');
    assert.equal(line, ['2026-12-01 00:00:00', ...['c', 'n', 'e', 'a', 't'].map((c) => c.repeat(512)), '127.0.0.1', '', ''].join(','));
  });

  it('go into a CSV export up to the newest 50,000 that match', async () => {
    const { sqlite, get } = await harness();
    sqlite.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50001)
      INSERT INTO audit_logs (actor_name, action, category, target, created_at)
      SELECT 'admin', 'ログイン', 'auth', 'row-' || i, datetime('2026-01-01', '+' || i || ' seconds') FROM n`);

    const lines = ((await get('format=csv')).data as string).split('\r\n');
    assert.equal(lines.length, 1 + 50_000);
    assert.equal(lines[1].split(',')[5], 'row-50001');
    assert.equal(lines.at(-1)!.split(',')[5], 'row-2');
  });
});
