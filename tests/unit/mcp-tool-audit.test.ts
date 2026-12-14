import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { defineHandler } from 'void';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import { answerMcp } from '../../routes/api/mcp.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import type { Env } from '../../server/types.ts';
import { routePattern } from '../../spec/routes.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';
import type { RouteApp } from '../helpers/route-app.ts';

const ISSUE_ROUTES = {
  'api/projects/[key]/issues/index.ts': projectIssuesRoute,
  'api/issues/[key]/index.ts': issueRoute,
  'api/issues/[key]/comments/index.ts': commentsRoute,
};

/** The route files served both at their REST paths and to the tools of `/api/mcp`. */
async function seededApp(files: Record<string, object>) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const tools = Object.fromEntries(Object.entries(files).map(([file, module]) => [file, () => Promise.resolve(module)]));
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    ...Object.fromEntries(Object.entries(files).map(([file, module]) => [routePattern(file), module])),
    '/api/mcp': { POST: defineHandler((c) => answerMcp(c, c.get('currentUser')!, tools)) },
  });
  return { sqlite, app, apiKey: seededApiKey(sqlite, 'admin') };
}

async function callTool(app: RouteApp, headers: Record<string, string>, name: string, args: Record<string, unknown>) {
  const r = await app.request('/api/mcp', {
    method: 'POST',
    headers,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(r.status, 200);
  return { text: r.data.result.content[0].text as string, isError: r.data.result.isError === true };
}

interface AuditRow {
  id: number;
  category: string;
  action: string;
  target: string;
  actor_name: string;
  ip_address: string;
  user_agent: string;
  location: string;
}

/** Rows recorded since the previous call. */
function auditTail(sqlite: DatabaseSync): () => AuditRow[] {
  let lastId = 0;
  return () => {
    const rows = sqlite.prepare('SELECT * FROM audit_logs WHERE id > ? ORDER BY id').all(lastId) as unknown as AuditRow[];
    lastId = rows.at(-1)?.id ?? lastId;
    return rows;
  };
}

describe('MCP tool calls', () => {
  it('are audited as the route they reach, with the address and client of the caller', async () => {
    const { sqlite, app, apiKey } = await seededApp(ISSUE_ROUTES);
    const headers = { 'X-API-Key': apiKey, 'CF-Connecting-IP': '203.0.113.7', 'User-Agent': 'example-agent/1.0' };
    const newRows = auditTail(sqlite);
    newRows();

    const restIssue = (await app.request('/api/projects/TASK/issues', { method: 'POST', headers, body: { summary: 'REST' } })).data.issue;
    await app.request(`/api/issues/${restIssue.issue_key}/comments`, { method: 'POST', headers, body: { content: '確認しました' } });
    await app.request(`/api/issues/${restIssue.issue_key}`, { headers });
    const viaRest = newRows();

    const created = await callTool(app, headers, 'create_issue', { project: 'TASK', summary: 'MCP' });
    const key: string = JSON.parse(created.text).issue.issue_key;
    const commented = await callTool(app, headers, 'add_comment', { issue: key, body: '確認しました' });
    await callTool(app, headers, 'get_issue', { issue: key });
    await callTool(app, headers, 'list_issues', { project: 'TASK' });
    const viaMcp = newRows();

    const logged = ({ category, action, actor_name, ip_address, user_agent, location }: AuditRow) => ({
      category,
      action,
      actor_name,
      ip_address,
      user_agent,
      location,
    });
    assert.deepEqual(viaMcp.map(logged), viaRest.map(logged));
    assert.deepEqual(
      viaMcp.map((row) => [row.action, row.target, row.ip_address, row.user_agent]),
      [
        ['課題を追加', key, '203.0.113.7', 'example-agent/1.0'],
        ['コメントを追加', `${key} / コメント #${JSON.parse(commented.text).commentId}`, '203.0.113.7', 'example-agent/1.0'],
      ]
    );
  });

  it('answers an exception in the route with the fixed text of the REST API, and audits nothing', async () => {
    const failing = {
      POST: defineHandler(() => {
        throw new Error('D1_ERROR: no such table: comments');
      }),
    };
    const { sqlite, app, apiKey } = await seededApp({ ...ISSUE_ROUTES, 'api/issues/[key]/comments/index.ts': failing });
    const headers = { 'X-API-Key': apiKey };
    const newRows = auditTail(sqlite);
    newRows();

    const rest = await app.request('/api/issues/TASK-1/comments', { method: 'POST', headers, body: { content: '確認しました' } });
    assert.equal(rest.status, 500);
    const tool = await callTool(app, headers, 'add_comment', { issue: 'TASK-1', body: '確認しました' });
    assert.deepEqual(tool, { text: `エラー (500 INTERNAL_ERROR): ${rest.data.error.message}`, isError: true });
    assert.deepEqual(newRows(), []);
  });
});
