import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as membersRoute from '../../routes/api/projects/[key]/members/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

/** The demo space (admin; sato, suzuki and tanaka as members of TASK) with one pending signup, `applicant`. */
async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/members': membersRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  const pending = (
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('applicant', 'applicant@example.com', '応募者', '', 'member', 'pending') RETURNING id"
      )
      .get() as { id: number }
  ).id;
  return { app, sqlite, idOf, as, pending };
}

describe('accounts that are not active stay out of other people’s projects', () => {
  it('answers a project admin who adds a pending account with the same 404 as for an unknown id', async () => {
    const w = await workspace();
    w.sqlite
      .prepare(
        "UPDATE project_members SET role = 'admin' WHERE user_id = ? AND project_id = (SELECT id FROM projects WHERE project_key = 'TASK')"
      )
      .run(w.idOf('sato'));
    const res = await w.app.request('/api/projects/TASK/members', { method: 'POST', headers: w.as('sato'), body: { user_id: w.pending } });
    assert.equal(res.status, 404);
    assert.deepEqual(res.data.error, { code: 'NOT_FOUND', message: 'ユーザーが見つかりません' });
    const project = await w.app.request('/api/projects/TASK', { headers: w.as('sato') });
    assert.ok(!JSON.stringify(project.data.members).includes('applicant@example.com'));
  });

  it('still lets a space admin add a pending account to a project', async () => {
    const w = await workspace();
    const res = await w.app.request('/api/projects/TASK/members', { method: 'POST', headers: w.as('admin'), body: { user_id: w.pending } });
    assert.equal(res.status, 201);
  });
});
