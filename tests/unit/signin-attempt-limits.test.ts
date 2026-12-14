import { describe, it, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as mfaLoginRoute from '../../routes/api/auth/mfa.ts';
import { hashPassword, verifyPassword } from '../../server/auth.ts';
import { rateLimitSubject } from '../../server/ip-guard.ts';
import { clearMfa, consumeMfaChallenge, reserveMfaAttempt } from '../../server/mfa.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const PASSWORD = ['tasklog', '123'].join('');
const SATO = 'sato@tasklog.example';

async function harness() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, { '/api/auth/login': loginRoute, '/api/auth/mfa': mfaLoginRoute });
  const login = (email: string, password: string, ip = '203.0.113.7') =>
    app.request('/api/auth/login', { method: 'POST', body: { email, password }, headers: { 'CF-Connecting-IP': ip } });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  return { app, DB, sqlite, login, idOf };
}

describe('rate-limit buckets', () => {
  it('cover an IPv6 client’s whole /64 and an IPv4 client’s address, however it is written', () => {
    assert.equal(rateLimitSubject('2001:db8:1:2:3:4:5:6'), rateLimitSubject('2001:0db8:0001:0002:ffff::1'));
    assert.notEqual(rateLimitSubject('2001:db8:1:2::1'), rateLimitSubject('2001:db8:1:3::1'));
    assert.equal(rateLimitSubject('203.0.113.7'), '203.0.113.7');
    assert.equal(rateLimitSubject('::ffff:203.0.113.7'), '203.0.113.7');
  });

  it('count sign-in failures from anywhere in an IPv6 client’s /64 together', async () => {
    const h = await harness();
    for (let i = 1; i <= 10; i++) assert.equal((await h.login(SATO, 'wrong-guess', `2001:db8:1:2::${i}`)).status, 401);
    assert.equal((await h.login(SATO, 'wrong-guess', '2001:db8:1:2:ffff::1')).status, 429);
  });
});

describe('password sign-in limits', () => {
  it('stops guesses at one account from every address once it has taken 100 failures in an hour', async () => {
    const h = await harness();
    h.sqlite
      .prepare("INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES (?, 100, datetime('now', '+1 hour'))")
      .run(`login:acct-all:${SATO}`);
    const fresh = await h.login(SATO, 'wrong-guess', '2001:db8:aaaa:bbbb::1');
    assert.equal(fresh.status, 429);
    assert.ok(Number(fresh.headers.get('Retry-After')) > 0);
  });

  it('lets no more than the per-account limit of parallel guesses reach the password check', async () => {
    const h = await harness();
    const results = await Promise.all(Array.from({ length: 15 }, (_, i) => h.login(SATO, `wrong-${i}`)));
    assert.equal(results.filter((r) => r.status === 401).length, 10);
    assert.equal(results.filter((r) => r.status === 429).length, 5);
  });

  it('does not count a successful sign-in against the address', async () => {
    const h = await harness();
    for (let i = 0; i < 35; i++) assert.equal((await h.login(SATO, PASSWORD)).status, 200);
  });

  it('refuses a login name longer than an email address before storing or counting it', async () => {
    const h = await harness();
    const res = await h.login(`${'a'.repeat(300)}@tasklog.example`, 'x');
    assert.equal(res.status, 401);
    const stored = h.sqlite.prepare('SELECT COUNT(*) AS n FROM audit_logs WHERE length(target) > 300').get() as { n: number };
    assert.equal(stored.n, 0);
    const bucket = h.sqlite.prepare('SELECT COUNT(*) AS n FROM rate_limits WHERE length(bucket_key) > 300').get() as { n: number };
    assert.equal(bucket.n, 0);
  });

  it('checks an unknown or password-less account against a throwaway hash and fails it', async () => {
    assert.equal(await verifyPassword('anything', null), false);
    assert.equal(await verifyPassword('anything', ''), false);
    assert.equal(await verifyPassword('secret-pass', await hashPassword('secret-pass')), true);
  });

  it('hashes the guess for an unknown or password-less account as for a wrong password', async () => {
    const h = await harness();
    h.sqlite.prepare("UPDATE users SET password_hash = '' WHERE user_id = 'suzuki'").run();
    const hashing = spyOn(crypto.subtle, 'deriveBits');
    const hashesFor = async (login: string) => {
      hashing.mockClear();
      assert.equal((await h.login(login, 'a-guess')).status, 401);
      return hashing.mock.calls.length;
    };
    try {
      const wrongPassword = await hashesFor(SATO);
      assert.ok(wrongPassword > 0);
      assert.equal(await hashesFor('nobody@example.com'), wrongPassword);
      assert.equal(await hashesFor('suzuki'), wrongPassword);
    } finally {
      hashing.mockRestore();
    }
  });
});

describe('two-step verification at sign-in', () => {
  async function harnessWithMfa() {
    const h = await harness();
    const enrol = () =>
      h.sqlite
        .prepare("UPDATE users SET mfa_secret = 'JBSWY3DPEHPK3PXP', mfa_enabled_at = datetime('now'), mfa_recovery_json = ? WHERE id = ?")
        .run(JSON.stringify([createHash('sha256').update('abcde12345').digest('hex')]), h.idOf('sato'));
    enrol();
    return { ...h, enrol };
  }

  it('pauses sign-in for a day once a user has entered 30 wrong codes, whatever happened to the challenges', async () => {
    const h = await harnessWithMfa();
    h.sqlite
      .prepare("INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES (?, 29, datetime('now', '+1 day'))")
      .run(`mfa:fail-day:${h.idOf('sato')}`);
    const submit = async (code: string) => {
      const mfa_token: string = (await h.login(SATO, PASSWORD)).data.mfa_token;
      return h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token, code } });
    };

    assert.equal((await submit('abcde-12345')).status, 200);
    assert.equal((await submit('not-a-code')).data.error.code, 'MFA_CODE_INVALID');
    const res = await h.login(SATO, PASSWORD);
    assert.equal(res.status, 429);
    assert.equal(res.data.error.code, 'MFA_LOCKED');
  });

  it('never counts a valid code as wrong, even one that came second to the same challenge', async () => {
    const h = await harnessWithMfa();
    const token: string = (await h.login(SATO, PASSWORD)).data.mfa_token;
    const first = await reserveMfaAttempt(h.DB, token);
    const second = await reserveMfaAttempt(h.DB, token);
    assert.ok(first.ok && second.ok);
    assert.equal(await consumeMfaChallenge(h.DB, first.challenge), true);
    assert.equal(await consumeMfaChallenge(h.DB, second.challenge), false);
    const day = h.sqlite.prepare('SELECT count FROM rate_limits WHERE bucket_key = ?').get(`mfa:fail-day:${h.idOf('sato')}`) as {
      count: number;
    };
    assert.equal(day.count, 0);
  });

  it('forgets the wrong codes when two-step verification is reset, so a new enrolment can sign in', async () => {
    const h = await harnessWithMfa();
    h.sqlite
      .prepare("INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES (?, 30, datetime('now', '+1 day'))")
      .run(`mfa:fail-day:${h.idOf('sato')}`);
    await clearMfa(h.DB, h.idOf('sato'));
    h.enrol();
    const res = await h.login(SATO, PASSWORD);
    assert.equal(res.status, 200);
    assert.equal(res.data.mfa_required, true);
  });
});
