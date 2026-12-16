import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import scheduledDeliveries, { cron } from '../../crons/mcp-events.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import { dispatchReplyWebhooks } from '../../server/comment-reply-webhooks.ts';
import { DEFAULT_EVENTS } from '../../server/project-webhooks.ts';
import { deleteUserRow } from '../../server/users.ts';
import { deliverSingleWebhook } from '../../server/webhooks.ts';
import type { Env, ProjectWebhookRow } from '../../server/types.ts';
import * as webhookRoute from '../../routes/api/projects/[key]/webhooks/[id]/index.ts';
import { createRouteApp } from '../helpers/route-app.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';

async function queuedReply() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const reply = sqlite
    .prepare(
      `SELECT c.id, c.created_by, i.project_id FROM issue_comments c JOIN issues i ON c.issue_id = i.id
    WHERE c.is_internal = 0 AND c.created_by IS NOT NULL LIMIT 1`
    )
    .get() as { id: number; created_by: number; project_id: number };
  const hook = sqlite
    .prepare(
      `INSERT INTO project_webhooks (project_id, name, url, secret)
    VALUES (?, 'demo', 'https://hooks.example.net/receiver', 'test') RETURNING *`
    )
    .get(reply.project_id) as unknown as ProjectWebhookRow;
  sqlite
    .prepare("INSERT INTO pending_reply_webhooks (reply_id, webhook_id, delivery_id) VALUES (?, ?, 'delivery-1')")
    .run(reply.id, hook.id);
  const env = { DB } as Env;
  return {
    sqlite,
    env,
    reply,
    hook,
    run: () => dispatchReplyWebhooks(env, null),
    pending: () => sqlite.prepare('SELECT * FROM pending_reply_webhooks').all(),
    deliveries: () => sqlite.prepare('SELECT status_code, response_excerpt, delivery_id FROM webhook_deliveries').all(),
    status: () => sqlite.prepare('SELECT last_status, last_error FROM project_webhooks WHERE id = ?').get(hook.id),
  };
}

describe('queued comment reply webhooks', () => {
  it('retires expired final attempts once, with an unknown outcome and a delivery ID', async () => {
    const { sqlite, run, pending, deliveries, status } = await queuedReply();
    sqlite.prepare('UPDATE pending_reply_webhooks SET attempts = 3, lease_until = ?').run(Date.now() + 60_000);
    await run();
    assert.equal(pending().length, 1);
    assert.equal(deliveries().length, 0);
    sqlite.exec('UPDATE pending_reply_webhooks SET lease_until = 0');
    await Promise.all([run(), run()]);
    assert.equal(pending().length, 0);
    assert.equal(deliveries().length, 1);
    assert.equal(deliveries()[0].delivery_id, 'delivery-1');
    assert.equal(deliveries()[0].status_code, 0);
    assert.match(String(deliveries()[0].response_excerpt), /結果不明/);
    assert.equal(status()?.last_error, deliveries()[0].response_excerpt);
  });

  it('waits for a claimed webhook to finish even if the scheduled mail lookup fails', async () => {
    const { env, deliveries } = await queuedReply();
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (query) => {
      if (query.includes('SELECT * FROM org_settings WHERE id = 1')) throw new Error('mail lookup interrupted');
      return prepare(query);
    };
    const actualFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string) => new Response(null, { status: 204 })) as typeof fetch;
    try {
      await assert.rejects(async () => scheduledDeliveries({ cron, scheduledTime: Date.now(), noRetry() {} }, env, {} as ExecutionContext));
      assert.equal(deliveries()[0]?.status_code, 204);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  it('preserves pending deliveries on event reordering but discards them on a changed subscription', async () => {
    const { sqlite, env, hook, pending, reply } = await queuedReply();
    const app = createRouteApp(env, { '/api/projects/:key/webhooks/:id': webhookRoute });
    const project = sqlite.prepare('SELECT project_key FROM projects WHERE id = ?').get(reply.project_id);
    assert.ok(project && typeof project.project_key === 'string');
    const path = `/api/projects/${project.project_key}/webhooks/${hook.id}`;
    const patch = (events: string[]) =>
      app.request(path, {
        method: 'PATCH',
        headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') },
        body: { events },
      });
    assert.equal((await patch(DEFAULT_EVENTS.toReversed())).status, 200);
    assert.equal(pending()[0]?.delivery_id, 'delivery-1');
    assert.equal((await patch(['issue.created', 'issue.commented'])).status, 200);
    assert.equal(pending().length, 0);
  });

  it('delivers a public reply with no actor after its author was removed', async () => {
    const { env, reply, run, pending, deliveries } = await queuedReply();
    await deleteUserRow(env.DB, reply.created_by);
    const actualFetch = globalThis.fetch;
    const sent: unknown[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (typeof init.body === 'string') sent.push(JSON.parse(init.body).createdUser);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      await run();
      assert.deepEqual(sent, [null]);
      assert.equal(pending().length, 0);
      assert.equal(deliveries()[0]?.status_code, 204);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  it('applies an explicit stop even when another admin re-enables a disabled subscription during PATCH', async () => {
    const { sqlite, env, hook, pending, reply } = await queuedReply();
    const app = createRouteApp(env, { '/api/projects/:key/webhooks/:id': webhookRoute });
    sqlite.prepare('UPDATE project_webhooks SET active=0 WHERE id=?').run(hook.id);
    const project = sqlite.prepare('SELECT project_key FROM projects WHERE id = ?').get(reply.project_id);
    assert.ok(project && typeof project.project_key === 'string');
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (query) => {
      if (query.startsWith('update "project_webhooks"')) {
        env.DB.prepare = prepare;
        sqlite.prepare('UPDATE project_webhooks SET active=1 WHERE id=?').run(hook.id);
        sqlite
          .prepare("INSERT INTO pending_reply_webhooks (reply_id, webhook_id, delivery_id) VALUES (?, ?, 'delivery-2')")
          .run(reply.id, hook.id);
      }
      return prepare(query);
    };
    const result = await app.request(`/api/projects/${project.project_key}/webhooks/${hook.id}`, {
      method: 'PATCH',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') },
      body: { name: 'disabled', active: false },
    });
    assert.equal(result.status, 200);
    assert.equal(sqlite.prepare('SELECT active FROM project_webhooks WHERE id=?').get(hook.id)?.active, 0);
    assert.equal(pending().length, 0);
  });

  it('preserves a concurrent subscription change and its queued deliveries on a rename', async () => {
    const { sqlite, env, hook, reply, pending } = await queuedReply();
    const app = createRouteApp(env, { '/api/projects/:key/webhooks/:id': webhookRoute });
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (query) => {
      if (query.startsWith('update "project_webhooks"')) {
        env.DB.prepare = prepare;
        sqlite.prepare("UPDATE project_webhooks SET secret = 'rotated' WHERE id = ?").run(hook.id);
        sqlite
          .prepare("INSERT INTO pending_reply_webhooks (reply_id, webhook_id, delivery_id) VALUES (?, ?, 'delivery-2')")
          .run(reply.id, hook.id);
      }
      return prepare(query);
    };
    const project = sqlite.prepare('SELECT project_key FROM projects WHERE id = ?').get(reply.project_id);
    assert.ok(project && typeof project.project_key === 'string');
    const result = await app.request(`/api/projects/${project.project_key}/webhooks/${hook.id}`, {
      method: 'PATCH',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') },
      body: { name: 'renamed' },
    });
    assert.equal(result.status, 200);
    assert.deepEqual(
      { ...sqlite.prepare('SELECT name, secret FROM project_webhooks WHERE id = ?').get(hook.id) },
      { name: 'renamed', secret: 'rotated' }
    );
    assert.deepEqual(
      pending().map((row) => row.delivery_id),
      ['delivery-2']
    );
  });

  it('does not start a POST if the remaining lease cannot cover its timeout', async () => {
    const { sqlite, env, hook, reply, pending, deliveries } = await queuedReply();
    const lease = Date.now() + 3000;
    sqlite.prepare('UPDATE pending_reply_webhooks SET lease_until = ?, attempts = 3').run(lease);
    const actualFetch = globalThis.fetch;
    let sends = 0;
    globalThis.fetch = (async (_url: string) => {
      sends++;
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      await deliverSingleWebhook(
        env,
        hook,
        { event: 'issue.commented', actor: null, project: null, payload: { comment_id: reply.id } },
        { id: 'delivery-1', replyId: reply.id, lease }
      );
      assert.equal(sends, 0);
      assert.equal(pending().length, 1);
      assert.equal(deliveries().length, 0);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  it('does not send to the old subscription when it changes during signing', async () => {
    const { sqlite, env, hook, reply, pending, deliveries, status } = await queuedReply();
    const lease = Date.now() + 60_000;
    sqlite.prepare('UPDATE pending_reply_webhooks SET lease_until = ?, attempts = 1').run(lease);
    const actualFetch = globalThis.fetch;
    let sends = 0;
    globalThis.fetch = (async (_url: string) => {
      sends++;
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      const work = deliverSingleWebhook(
        env,
        hook,
        {
          event: 'issue.commented',
          actor: null,
          project: null,
          payload: { comment_id: reply.id },
        },
        { id: 'delivery-1', replyId: reply.id, lease }
      );
      sqlite.exec("UPDATE project_webhooks SET url = 'https://hooks.example.net/new'");
      await work;
      assert.equal(pending().length, 0);
      assert.equal(sends, 0);
      assert.equal(deliveries().length, 0);
      assert.equal(status()?.last_status, null);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  it('accepts success after expiry while the original worker still owns the claim', async () => {
    const { run, pending, deliveries, status } = await queuedReply();
    const actualFetch = globalThis.fetch;
    const now = Date.now;
    globalThis.fetch = (async (_url: string) => {
      Date.now = () => now() + 61_000;
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      await run();
      assert.equal(status()?.last_status, 204);
      assert.equal(deliveries().length, 1);
      assert.equal(pending().length, 0);
    } finally {
      Date.now = now;
      globalThis.fetch = actualFetch;
    }
  });

  it('sends identical bytes for the same delivery after an edit and an interrupted result write', async () => {
    const { sqlite, run, reply, pending } = await queuedReply();
    const actualFetch = globalThis.fetch;
    const bodies: string[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (typeof init.body === 'string') bodies.push(init.body);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      sqlite.exec("CREATE TRIGGER stop_result BEFORE INSERT ON webhook_deliveries BEGIN SELECT RAISE(ABORT, 'interrupted'); END;");
      await run();
      sqlite.exec('DROP TRIGGER stop_result; UPDATE pending_reply_webhooks SET lease_until = 0');
      sqlite.prepare("UPDATE issue_comments SET content='編集後' WHERE id=?").run(reply.id);
      await run();
      assert.equal(bodies.length, 2);
      assert.equal(bodies[1], bodies[0]);
      assert.equal(pending().length, 0);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  it('keeps a successor’s successful delivery when the old sender finishes later', async () => {
    const { sqlite, run, pending, deliveries, status } = await queuedReply();
    const actualFetch = globalThis.fetch;
    let sends = 0;
    globalThis.fetch = (async (_url: string) => {
      if (++sends > 1) return new Response(null, { status: 204 });
      sqlite.exec('UPDATE pending_reply_webhooks SET lease_until = 0');
      await run();
      return new Response(null, { status: 503 });
    }) as typeof fetch;
    try {
      await run();
      assert.equal(sends, 2);
      assert.equal(pending().length, 0);
      assert.equal(status()?.last_status, 204);
      assert.deepEqual(
        deliveries().map((row) => row.status_code),
        [204]
      );
    } finally {
      globalThis.fetch = actualFetch;
    }
  });
});
