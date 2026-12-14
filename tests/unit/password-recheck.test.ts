import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as meRoute from '../../routes/api/users/me.ts';
import * as mfaDisableRoute from '../../routes/api/users/me/mfa/disable.ts';
import * as mfaRecoveryRoute from '../../routes/api/users/me/mfa/recovery-codes.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const PASSWORD = ['tasklog', '123'].join('');
const SATO = 'sato@tasklog.example';

async function harness() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/auth/login': loginRoute,
    '/api/users/me': meRoute,
    '/api/users/me/mfa/disable': mfaDisableRoute,
    '/api/users/me/mfa/recovery-codes': mfaRecoveryRoute,
  });
  const login = await app.request('/api/auth/login', { method: 'POST', body: { email: SATO, password: PASSWORD } });
  const cookie = login.headers.getSetCookie().find((value) => value.startsWith('tasklog_session='));
  assert.ok(cookie, `no session: ${login.status} ${JSON.stringify(login.data)}`);
  sqlite.prepare("UPDATE users SET mfa_secret = 'JBSWY3DPEHPK3PXP', mfa_enabled_at = datetime('now') WHERE user_id = 'sato'").run();
  const audits = (action: string) =>
    (sqlite.prepare('SELECT COUNT(*) AS n FROM audit_logs WHERE action = ?').get(action) as { n: number }).n;
  return { app, cookie: cookie.split(';')[0], audits };
}

describe('re-checking the password', () => {
  it('checks the new password’s policy first, so the answer says nothing about the current password', async () => {
    const h = await harness();
    for (const current of [PASSWORD, 'wrong-guess']) {
      const res = await h.app.request('/api/users/me', {
        method: 'PATCH',
        headers: { Cookie: h.cookie },
        body: { current_password: current, password: 'a' },
      });
      assert.equal(res.data.error.code, 'PASSWORD_TOO_SHORT');
    }
  });

  it('stops after ten wrong passwords and audits each one, on password change, MFA disable and recovery codes', async () => {
    for (const [path, body] of [
      ['/api/users/me', (guess: string) => ({ current_password: guess, password: 'brand-new-password' })],
      ['/api/users/me/mfa/disable', (guess: string) => ({ password: guess })],
      ['/api/users/me/mfa/recovery-codes', (guess: string) => ({ password: guess })],
    ] as const) {
      const h = await harness();
      const method = path === '/api/users/me' ? 'PATCH' : 'POST';
      for (let i = 0; i < 10; i++) {
        const res = await h.app.request(path, { method, headers: { Cookie: h.cookie }, body: body(`wrong-${i}`) });
        assert.equal(res.status, 400, path);
      }
      const blocked = await h.app.request(path, { method, headers: { Cookie: h.cookie }, body: body(PASSWORD) });
      assert.equal(blocked.status, 429, path);
      assert.equal(h.audits('パスワードの再確認に失敗'), 10, path);
    }
  });

  it('lets no more than ten guesses sent at once reach the password check', async () => {
    const h = await harness();
    const guesses = Array.from({ length: 20 }, (_, i) =>
      h.app.request('/api/users/me/mfa/disable', { method: 'POST', headers: { Cookie: h.cookie }, body: { password: `wrong-${i}` } })
    );
    const statuses = (await Promise.all(guesses)).map((res) => res.status);
    assert.deepEqual([statuses.filter((s) => s === 400).length, statuses.filter((s) => s === 429).length], [10, 10]);
    assert.equal(h.audits('パスワードの再確認に失敗'), 10);
  });

  it('does not count a right password, and keeps counting the wrong ones before it', async () => {
    const h = await harness();
    const recheck = async (password: string) => {
      const res = await h.app.request('/api/users/me/mfa/recovery-codes', {
        method: 'POST',
        headers: { Cookie: h.cookie },
        body: { password },
      });
      return res.status;
    };
    for (let i = 0; i < 9; i++) await recheck(`wrong-${i}`);
    assert.deepEqual([await recheck(PASSWORD), await recheck('wrong-9'), await recheck(PASSWORD)], [200, 400, 429]);
  });
});
