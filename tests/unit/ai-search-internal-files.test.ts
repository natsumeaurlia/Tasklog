import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as chatRoute from '../../routes/api/ai/chat.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

describe('AI chat with AI Search', () => {
  it('leaves the text of an internal wiki page’s file out of the prompt of someone who cannot download it', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    let prompt = '';
    const env = {
      DB,
      AI: {
        async run(_model: string, input: { messages: { content: string }[] }) {
          prompt = input.messages[1].content;
          return { response: 'ok' };
        },
      },
      AI_SEARCH: {
        async search() {
          return {
            chunks: [
              { filename: 'TASK/1-aaaa-internal.txt', text: 'INTERNAL_WIKI_FILE' },
              { filename: 'TASK/2-bbbb-public.txt', text: 'PUBLIC_WIKI_FILE' },
              { filename: 'TASK/3-cccc-issue.txt', text: 'ISSUE_FILE' },
            ],
          };
        },
      },
    } as unknown as Env;
    const id = (sql: string) => (sqlite.prepare(sql).get() as { id: number }).id;
    const projectId = id("SELECT id FROM projects WHERE project_key = 'TASK'");
    const wiki = (name: string, internal: number) =>
      id(`INSERT INTO wikis (project_id, name, content, is_internal) VALUES (${projectId}, '${name}', '', ${internal}) RETURNING id`);
    const attach = (key: string, column: 'wiki_id' | 'issue_id', owner: number) =>
      sqlite
        .prepare(
          `INSERT INTO attachments (project_id, ${column}, filename, content_type, size_bytes, r2_key) VALUES (?, ?, ?, 'text/plain', 1, ?)`
        )
        .run(projectId, owner, key, key);
    attach('TASK/1-aaaa-internal.txt', 'wiki_id', wiki('社内手順', 1));
    attach('TASK/2-bbbb-public.txt', 'wiki_id', wiki('公開手順', 0));
    attach('TASK/3-cccc-issue.txt', 'issue_id', id("SELECT id FROM issues WHERE issue_key = 'TASK-1'"));
    sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'tanaka'").run();
    sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = (SELECT id FROM users WHERE user_id = 'suzuki')").run();
    const app = createRouteApp(env, { '/api/ai/chat': chatRoute });
    const ask = async (handle: string, projectKey?: string) => {
      const res = await app.request('/api/ai/chat', {
        method: 'POST',
        headers: { 'X-API-Key': seededApiKey(sqlite, handle) },
        body: { projectKey, message: '手順の資料は？' },
      });
      assert.equal(res.status, 200);
      return ['INTERNAL_WIKI_FILE', 'PUBLIC_WIKI_FILE', 'ISSUE_FILE'].filter((text) => prompt.includes(text));
    };

    assert.deepEqual(await ask('tanaka', 'TASK'), ['PUBLIC_WIKI_FILE', 'ISSUE_FILE']);
    assert.deepEqual(await ask('tanaka'), ['PUBLIC_WIKI_FILE', 'ISSUE_FILE']);
    assert.deepEqual(await ask('suzuki', 'TASK'), ['PUBLIC_WIKI_FILE', 'ISSUE_FILE']);
    assert.deepEqual(await ask('sato', 'TASK'), ['INTERNAL_WIKI_FILE', 'PUBLIC_WIKI_FILE', 'ISSUE_FILE']);
    assert.deepEqual(await ask('sato'), ['INTERNAL_WIKI_FILE', 'PUBLIC_WIKI_FILE', 'ISSUE_FILE']);
    assert.deepEqual(await ask('admin', 'TASK'), ['INTERNAL_WIKI_FILE', 'PUBLIC_WIKI_FILE', 'ISSUE_FILE']);
  });
});
