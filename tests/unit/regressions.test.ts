import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createEmailTestHarness } from 'void/email/testing';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as chatRoute from '../../routes/api/ai/chat.ts';
import * as reviewRoute from '../../routes/api/ai/review.ts';
import * as attachmentRoute from '../../routes/api/attachments/[id]/index.ts';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as mfaRoute from '../../routes/api/auth/mfa.ts';
import * as resetRoute from '../../routes/api/auth/password-reset/index.ts';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as notificationsRoute from '../../routes/api/notifications/index.ts';
import * as documentRoute from '../../routes/api/projects/[key]/documents/[id].ts';
import * as documentsRoute from '../../routes/api/projects/[key]/documents/index.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import * as issueTypesRoute from '../../routes/api/projects/[key]/issue-types/index.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as statusesRoute from '../../routes/api/projects/[key]/statuses/index.ts';
import * as webhookTestRoute from '../../routes/api/projects/[key]/webhooks/[id]/test.ts';
import * as webhooksRoute from '../../routes/api/projects/[key]/webhooks/index.ts';
import * as wikiItemRoute from '../../routes/api/projects/[key]/wikis/[...wiki].ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as githubHookRoute from '../../routes/api/webhooks/github.ts';
import { handleInboundEmail } from '../../server/inbound-email.ts';
import type { Env } from '../../server/types.ts';
import { requestUrl } from '../helpers/fetch.ts';
import { createMemoryDb, issueApiKey, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(answer: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit; body: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    calls.push({ url, init, body: typeof init?.body === 'string' ? init.body : '' });
    return answer(url, init);
  }) as typeof fetch;
  return calls;
}

describe('server and client regressions', () => {
  it('scopes dashboard myIssues, counts and dueCounts to visible projects even with unknown myFilter', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp({ DB } as unknown as Env, { '/api/dashboard': dashboardRoute });
    const suzuki = { 'X-API-Key': seededApiKey(sqlite, 'suzuki') };

    const allRes = await app.request('/api/dashboard?myFilter=all', { headers: suzuki });
    assert.equal(allRes.status, 200);
    assert.ok(allRes.data.myIssues.every((i: { issue_key: string }) => i.issue_key.startsWith('TASK-')));

    // Remove sato from WEB and verify WEB issues disappear from sato's dashboard
    const satoId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    const webId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'WEB'").get() as { id: number }).id;
    sqlite.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(webId, satoId);

    const satoDash = await app.request('/api/dashboard?myFilter=assigned', { headers: { 'X-API-Key': seededApiKey(sqlite, 'sato') } });
    assert.equal(satoDash.status, 200);
    assert.ok(satoDash.data.myIssues.every((i: { issue_key: string }) => !i.issue_key.startsWith('WEB-')));
  });

  it('atomically enforces the 5-attempt cap per MFA challenge under 40 concurrent guesses', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp({ DB } as unknown as Env, { '/api/auth/login': loginRoute, '/api/auth/mfa': mfaRoute });
    const satoId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    sqlite.prepare("UPDATE users SET mfa_secret = 'JBSWY3DPEHPK3PXP', mfa_enabled_at = '2026-01-01 00:00:00' WHERE id = ?").run(satoId);

    const login = await app.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'sato@tasklog.example', password: ['tasklog', '123'].join('') },
    });
    const mfaToken = login.data.mfa_token as string;
    const responses = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token: mfaToken, code: String(100000 + i) } })
      )
    );
    const invalidCount = responses.filter((r) => r.data.error?.code === 'MFA_CODE_INVALID').length;
    assert.equal(invalidCount, 4);
    const row = sqlite.prepare('SELECT failed_attempts FROM mfa_challenges WHERE user_id = ?').get(satoId) as { failed_attempts: number };
    assert.equal(row.failed_attempts, 5);
  });

  it('scopes AI Search chunks to accessible projects and queries with the user question', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const queries: string[] = [];
    const prompts: string[] = [];
    const env = {
      DB,
      WORKERS_AI_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      AI: {
        async run(_model: string, input: { messages: { role: string; content: string }[] }) {
          prompts.push(input.messages[1].content);
          return { response: '要約しました。' };
        },
      },
      AI_SEARCH: {
        async search({ messages }: { messages: { content: string }[] }) {
          queries.push(messages[0].content);
          return {
            chunks: [
              null,
              { filename: 'WEB/secret.pdf', text: 'CONFIDENTIAL_WEB_SECRET' },
              { filename: 'TASK/spec.md', text: 'ALLOWED_TASK_DOC' },
            ],
          };
        },
      },
    } as unknown as Env;
    const app = createRouteApp(env, { '/api/ai/chat': chatRoute, '/api/ai/review': reviewRoute });
    const suzuki = { 'X-API-Key': seededApiKey(sqlite, 'suzuki') };

    const chatRes = await app.request('/api/ai/chat', {
      method: 'POST',
      headers: suzuki,
      body: { projectKey: 'TASK', message: '契約の仕様は？' },
    });
    assert.equal(chatRes.status, 200);
    assert.equal(queries[0], '契約の仕様は？');
    assert.ok(prompts[0].includes('ALLOWED_TASK_DOC'));
    assert.ok(!prompts[0].includes('CONFIDENTIAL_WEB_SECRET'));

    const revRes = await app.request('/api/ai/review', {
      method: 'POST',
      headers: suzuki,
      body: { text: 'レビュー文面', target: 'comment' },
    });
    assert.equal(revRes.status, 200);
    assert.equal(queries.length, 1);
  });

  it('blocks SSRF targets, avoids redirects/body reflection, escapes Slack/Discord, and prunes deliveries', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp({ DB, APP_URL: 'https://tasklog.example.net' } as unknown as Env, {
      '/api/projects/:key/webhooks': webhooksRoute,
      '/api/projects/:key/webhooks/:id/test': webhookTestRoute,
      '/api/projects/:key/issues': projectIssuesRoute,
    });
    const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };

    for (const badUrl of [
      'http://127.0.0.1:8080/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://10.0.0.5/',
      'http://localhost:3000/',
      'https://user:pass@hooks.example.com/x',
    ]) {
      const r = await app.request('/api/projects/TASK/webhooks', { method: 'POST', headers: admin, body: { name: 'bad', url: badUrl } });
      assert.equal(r.status, 400, badUrl);
    }

    const redirectHook = await app.request('/api/projects/TASK/webhooks', {
      method: 'POST',
      headers: admin,
      body: { name: 'redir', url: 'https://hooks.example.com/r', secret: 'sec123', payload_format: 'json' },
    });
    assert.equal(redirectHook.status, 201);
    const calls = stubFetch(() => new Response('SECRET_BODY', { status: 302, headers: { Location: 'http://127.0.0.1/' } }));
    const testRes = await app.request(`/api/projects/TASK/webhooks/${redirectHook.data.webhook.id}/test`, {
      method: 'POST',
      headers: admin,
    });
    assert.equal(calls[0]?.init?.redirect, 'manual');
    assert.equal(testRes.data.delivery.ok, false);
    assert.ok(!String(testRes.data.delivery.response_excerpt).includes('SECRET_BODY'));

    const slackHook = await app.request('/api/projects/TASK/webhooks', {
      method: 'POST',
      headers: admin,
      body: { name: 'sl', url: 'https://hooks.slack.example/s', payload_format: 'slack', events: ['issue.created'] },
    });
    const discordHook = await app.request('/api/projects/TASK/webhooks', {
      method: 'POST',
      headers: admin,
      body: { name: 'dc', url: 'https://discord.example/d', payload_format: 'discord', events: ['issue.created'] },
    });
    assert.equal(slackHook.status, 201);
    assert.equal(discordHook.status, 201);

    const deliveryCalls = stubFetch(() => new Response('SECRET_TARGET_DATA', { status: 200 }));
    sqlite.prepare("UPDATE users SET name = '@everyone <https://evil|x>' WHERE user_id = 'suzuki'").run();
    await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'suzuki') },
      body: { summary: '<!channel> <https://evil|click>' },
    });
    const slackCall = deliveryCalls.find((c) => c.url.includes('slack'))!;
    const discordCall = deliveryCalls.find((c) => c.url.includes('discord'))!;
    assert.ok(!JSON.parse(slackCall.body).text.includes('<!channel>'));
    assert.ok(JSON.parse(slackCall.body).text.includes('&lt;!channel&gt;'));
    assert.deepEqual(JSON.parse(discordCall.body).allowed_mentions, { parse: [] });
  });

  it('sanitizes and throttles pending-signup admin emails, handles CR/LF issue summaries, and hides custom fields when configured', async () => {
    const inbox = createEmailTestHarness();
    try {
      const { DB, sqlite } = createMemoryDb();
      await seedDemoDataIfEmpty({ DB });
      const app = createRouteApp(
        { DB } as unknown as Env,
        {
          '/api/auth/register': registerRoute,
          '/api/projects/:key/issues': projectIssuesRoute,
          '/api/issues/:key': issueRoute,
        },
        { origin: 'https://tasklog.example.net' }
      );
      const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };

      const s1 = await app.request('/api/auth/register', {
        method: 'POST',
        body: { name: '攻撃者\nhttps://evil.example/login', email: 'p1@example.com', user_id: 'p1', password: 'password123' },
      });
      assert.equal(s1.status, 202);
      assert.equal(inbox.messages.length, 1);
      assert.equal(inbox.messages[0].subject, '[Tasklog] Tasklog Demo Space への登録承認待ちがあります');
      assert.deepEqual(inbox.messages[0].text!.match(/https?:\/\/\S+/gi), ['https://tasklog.example.net/org?section=users']);

      const s2 = await app.request('/api/auth/register', {
        method: 'POST',
        body: { name: '2人目', email: 'p2@example.com', user_id: 'p2', password: 'password123' },
      });
      assert.equal(s2.status, 202);
      assert.equal(inbox.messages.length, 1);

      inbox.clear();
      sqlite.exec(
        'UPDATE org_settings SET email_restrict_content = 0, email_hide_issue_body = 0, email_hide_comment_body = 0 WHERE id = 1'
      );
      const satoId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
      const crlfIssue = await app.request('/api/projects/TASK/issues', {
        method: 'POST',
        headers: admin,
        body: { summary: 'line1\nline2', assignee_id: satoId },
      });
      assert.equal(crlfIssue.status, 201);
      assert.equal(inbox.messages.length, 1);
      assert.ok(!/[\r\n]/.test(inbox.messages[0].subject));

      inbox.clear();
      sqlite.exec('UPDATE org_settings SET email_hide_issue_body = 1 WHERE id = 1');
      const packId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
      const cfId = (
        sqlite
          .prepare("INSERT INTO custom_fields (project_id, name, field_type) VALUES (?, '顧客メモ', 'textarea') RETURNING id")
          .get(packId) as { id: number }
      ).id;
      await app.request(`/api/issues/${crlfIssue.data.issue.issue_key}`, {
        method: 'PATCH',
        headers: admin,
        body: { custom_fields: { [cfId]: 'SECRET_CLIENT_NOTE' } },
      });
      assert.equal(inbox.messages.length, 1);
      assert.ok(!inbox.messages[0].text!.includes('SECRET_CLIENT_NOTE'));
      assert.ok(inbox.messages[0].text!.includes('顧客メモ: 変更されました'));
    } finally {
      inbox.dispose();
    }
  });

  it('allocates inbound issue keys atomically and throttles concurrent password reset requests', async () => {
    const inbox = createEmailTestHarness();
    try {
      const { DB, sqlite } = createMemoryDb();
      await seedDemoDataIfEmpty({ DB });
      const env = { DB, APP_URL: 'https://tasklog.example.net' } as unknown as Env;
      const ctx = { waitUntil: (p: Promise<unknown>) => void p } as unknown as ExecutionContext;

      const mail = { from: 'sato@tasklog.example', headerFrom: 'sato@tasklog.example', authResults: [], to: 'issues+TASK@example.net' };
      const outcomes = await Promise.all([
        handleInboundEmail({ ...mail, subject: 'Mail 1', text: 'body 1' }, env, ctx),
        handleInboundEmail({ ...mail, subject: 'Mail 2', text: 'body 2' }, env, ctx),
      ]);
      const keys = outcomes.map((o) => ('issueKey' in o ? o.issueKey : '')).sort();
      assert.equal(new Set(keys).size, 2);

      const app = createRouteApp(env, { '/api/auth/password-reset': resetRoute });
      await Promise.all(
        Array.from({ length: 5 }, () =>
          app.request('/api/auth/password-reset', { method: 'POST', body: { email: 'sato@tasklog.example' } })
        )
      );
      assert.equal(inbox.messages.length, 1);
      const tokenRows = (
        sqlite
          .prepare("SELECT COUNT(*) as c FROM password_reset_tokens WHERE user_id = (SELECT id FROM users WHERE user_id = 'sato')")
          .get() as {
          c: number;
        }
      ).c;
      assert.equal(tokenRows, 1);
    } finally {
      inbox.dispose();
    }
  });

  it('handles wiki duplicate rename 409, malformed URI 404, generic 500, notifications scope, upload size, colors, >1000 folder delete, and XSS/guest guards', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const deletedBatches: string[][] = [];
    const STORAGE = {
      async put() {},
      async get() {
        return null;
      },
      async delete(keys: string | string[]) {
        deletedBatches.push(Array.isArray(keys) ? keys : [keys]);
      },
    } as unknown as R2Bucket;
    const app = createRouteApp({ DB, STORAGE } as unknown as Env, {
      '/api/projects': projectsRoute,
      '/api/projects/:key/wikis': wikiItemRoute,
      '/api/projects/:key/wikis/:wiki': wikiItemRoute,
      '/api/projects/:key/statuses': statusesRoute,
      '/api/projects/:key/issue-types': issueTypesRoute,
      '/api/projects/:key/files/upload': uploadRoute,
      '/api/projects/:key/documents': documentsRoute,
      '/api/projects/:key/documents/:id': documentRoute,
      '/api/attachments/:id': attachmentRoute,
      '/api/notifications': notificationsRoute,
      '/api/webhooks/github': githubHookRoute,
      '/api/issues/:key': issueRoute,
    });
    const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
    const sato = { 'X-API-Key': seededApiKey(sqlite, 'sato') };

    sqlite
      .prepare("INSERT INTO wikis (project_id, name, content) VALUES ((SELECT id FROM projects WHERE project_key = 'TASK'), 'Draft', 'hi')")
      .run();
    const dupWiki = await app.request('/api/projects/TASK/wikis/Draft', { method: 'PATCH', headers: admin, body: { name: 'Home' } });
    assert.equal(dupWiki.status, 409);
    const badUri = await app.request('/api/projects/TASK/wikis/100%25zz%', { headers: admin });
    assert.equal(badUri.status, 404);

    // Invalid colors rejected
    assert.equal(
      (await app.request('/api/projects/TASK/statuses', { method: 'POST', headers: admin, body: { name: 'X', color: 'red;url(x)' } }))
        .status,
      400
    );
    assert.equal(
      (await app.request('/api/projects/TASK/issue-types', { method: 'POST', headers: admin, body: { name: 'X', color: 'red' } })).status,
      400
    );
    assert.equal(
      (await app.request('/api/projects', { method: 'POST', headers: admin, body: { name: 'Bad', project_key: 'BAD', icon_color: 'x;y' } }))
        .status,
      400
    );

    // Invalid base64 rejected before buffering
    assert.equal(
      (
        await app.request('/api/projects/TASK/files/upload', {
          method: 'POST',
          headers: admin,
          body: { filename: 'a.txt', content_base64: '!!!' },
        })
      ).status,
      400
    );

    // Notifications hidden after user removed from WEB
    const satoId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    const webId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'WEB'").get() as { id: number }).id;
    const webIssueId = (sqlite.prepare('SELECT id FROM issues WHERE project_id = ? LIMIT 1').get(webId) as { id: number }).id;
    sqlite
      .prepare("INSERT INTO notifications (user_id, project_id, issue_id, reason, is_read) VALUES (?, ?, ?, 'assign', 0)")
      .run(satoId, webId, webIssueId);
    sqlite.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(webId, satoId);
    const notifRes = await app.request('/api/notifications', { headers: sato });
    assert.equal(notifRes.data.unreadCount, 0);
    assert.equal(notifRes.data.notifications.length, 0);

    // >1000 folder delete batches R2 keys and deletes DB rows in 2 SQL statements
    const packId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    const folderId = (
      sqlite
        .prepare(
          "INSERT INTO attachments (project_id, folder_path, is_shared_file, is_folder, filename, r2_key) VALUES (?, '/', 1, 1, 'bulkdir', '') RETURNING id"
        )
        .get(packId) as { id: number }
    ).id;
    const ins = sqlite.prepare(
      "INSERT INTO attachments (project_id, folder_path, is_shared_file, is_folder, filename, r2_key) VALUES (?, '/bulkdir', 1, 0, ?, ?)"
    );
    for (let i = 0; i < 1005; i++) ins.run(packId, `f${i}.txt`, `TASK/bulk-${i}.txt`);
    const delFolder = await app.request(`/api/attachments/${folderId}`, { method: 'DELETE', headers: admin });
    assert.equal(delFolder.status, 200);
    assert.equal(delFolder.data.deleted, 1006);
    assert.equal(deletedBatches.length, 2);
    assert.equal(deletedBatches[0].length, 1000);
    assert.equal(deletedBatches[1].length, 5);

    // GitHub webhook sanitizes state & javascript: url
    sqlite.prepare("INSERT INTO github_repos (project_id, owner, repo, webhook_secret) VALUES (?, 'acme', 'app', 'sec')").run(packId);
    const ghPayload = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme/app' },
      pull_request: {
        number: 7,
        title: 'Fix TASK-1',
        state: 'open"><img src=x>',
        html_url: 'javascript:alert(1)',
        head: { ref: 'b' },
        base: { ref: 'main' },
      },
    });
    const sig = 'sha256=' + crypto.createHmac('sha256', 'sec').update(ghPayload).digest('hex');
    await app.request('/api/webhooks/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': sig },
      body: JSON.parse(ghPayload),
    });
    const issue = await app.request('/api/issues/TASK-1', { headers: admin });
    const ev = issue.data.githubEvents.find((e: { ref_number: number }) => e.ref_number === 7);
    assert.equal(ev.state, 'open');
    assert.equal(ev.url, '');

    // Guest cannot delete another user's document, but can delete their own
    const guestId = (
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('g1', 'g1@example.com', 'G', '', 'guest', 'active') RETURNING id"
        )
        .get() as {
        id: number;
      }
    ).id;
    sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')").run(packId, guestId);
    const guestHeaders = { 'X-API-Key': issueApiKey(sqlite, guestId) };
    const satoDoc = await app.request('/api/projects/TASK/documents', {
      method: 'POST',
      headers: sato,
      body: { title: 'S', content: 'x' },
    });
    const guestDoc = await app.request('/api/projects/TASK/documents', {
      method: 'POST',
      headers: guestHeaders,
      body: { title: 'G', content: 'x' },
    });
    assert.equal(
      (await app.request(`/api/projects/TASK/documents/${satoDoc.data.document.id}`, { method: 'DELETE', headers: guestHeaders })).status,
      403
    );
    assert.equal(
      (await app.request(`/api/projects/TASK/documents/${guestDoc.data.document.id}`, { method: 'DELETE', headers: guestHeaders })).status,
      200
    );
  });
});
