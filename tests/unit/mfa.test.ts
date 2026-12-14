import { afterEach, beforeEach, describe, it, setSystemTime } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createEmailTestHarness, type EmailTestHarness } from 'void/email/testing';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as inviteRoute from '../../routes/api/auth/invite.ts';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as logoutRoute from '../../routes/api/auth/logout.ts';
import * as authMeRoute from '../../routes/api/auth/me.ts';
import * as mfaLoginRoute from '../../routes/api/auth/mfa.ts';
import * as resetConfirmRoute from '../../routes/api/auth/password-reset/confirm.ts';
import * as resetRoute from '../../routes/api/auth/password-reset/index.ts';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as orgRoute from '../../routes/api/org/index.ts';
import * as orgUserMfaRoute from '../../routes/api/org/users/[id]/mfa.ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as usersRoute from '../../routes/api/users/index.ts';
import * as meRoute from '../../routes/api/users/me.ts';
import * as loginHistoryRoute from '../../routes/api/users/me/login-history.ts';
import * as mfaDisableRoute from '../../routes/api/users/me/mfa/disable.ts';
import * as mfaEnableRoute from '../../routes/api/users/me/mfa/enable.ts';
import * as mfaStatusRoute from '../../routes/api/users/me/mfa/index.ts';
import * as mfaRecoveryRoute from '../../routes/api/users/me/mfa/recovery-codes.ts';
import * as mfaSetupRoute from '../../routes/api/users/me/mfa/setup.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';
import { createRouteApp, type RouteApp, type RouteResponse } from '../helpers/route-app.ts';

const PASSWORD = ['tasklog', '123'].join('');
const SATO = 'sato@tasklog.example';
// The middle of a 30-second step close to the real time: SQLite compares session expiry with its own clock.
const T0 = Math.floor(Date.now() / 30_000) * 30_000 + 15_000;

const ROUTES = {
  '/api/auth/login': loginRoute,
  '/api/auth/mfa': mfaLoginRoute,
  '/api/auth/me': authMeRoute,
  '/api/auth/logout': logoutRoute,
  '/api/auth/register': registerRoute,
  '/api/auth/invite': inviteRoute,
  '/api/auth/password-reset': resetRoute,
  '/api/auth/password-reset/confirm': resetConfirmRoute,
  '/api/bootstrap': bootstrapRoute,
  '/api/org': orgRoute,
  '/api/org/users/:id/mfa': orgUserMfaRoute,
  '/api/projects': projectsRoute,
  '/api/users': usersRoute,
  '/api/users/me': meRoute,
  '/api/users/me/login-history': loginHistoryRoute,
  '/api/users/me/mfa': mfaStatusRoute,
  '/api/users/me/mfa/setup': mfaSetupRoute,
  '/api/users/me/mfa/enable': mfaEnableRoute,
  '/api/users/me/mfa/disable': mfaDisableRoute,
  '/api/users/me/mfa/recovery-codes': mfaRecoveryRoute,
};

/** RFC 4648 base32, decoded bit by bit: independent of server/totp.ts. */
function base32Bytes(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = secret
    .split('')
    .map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0'))
    .join('');
  return Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
}

/** The RFC 6238 code of a 30-second step, computed with node:crypto. */
function totp(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', base32Bytes(secret)).update(counter).digest();
  const binary = mac.readUInt32BE(mac[mac.length - 1] & 0x0f) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, '0');
}

function stepAt(ms: number): number {
  return Math.floor(ms / 30_000);
}

/** A six-digit code that is none of the valid ones around `step`. */
function wrongCode(secret: string, step: number): string {
  const valid = new Set([step - 1, step, step + 1].map((s) => totp(secret, s)));
  let n = 0;
  while (valid.has(String(n).padStart(6, '0'))) n++;
  return String(n).padStart(6, '0');
}

function sessionCookie(res: RouteResponse): string {
  const cookie = res.headers.getSetCookie().find((value) => value.startsWith('tasklog_session='));
  assert.ok(cookie, `Expected a tasklog_session cookie, got status ${res.status}: ${JSON.stringify(res.data)}`);
  return cookie.split(';')[0];
}

function sqlTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

interface Harness {
  app: RouteApp;
  db: D1Database;
  sqlite: DatabaseSync;
  sent: EmailTestHarness['messages'];
  /** The latest mail to an address, which has a text body. */
  mailTo(email: string): EmailTestHarness['messages'][number] & { text: string };
  apiKeyOf(userId: string): string;
  login(email: string, password?: string): Promise<RouteResponse>;
  /** Signs in with the password alone and returns the session cookie. */
  signIn(email: string, password?: string): Promise<string>;
  as(cookie: string, path: string, method?: string, body?: unknown): Promise<RouteResponse>;
  auditActions(email: string): string[];
}

let inbox: EmailTestHarness | undefined;

async function harness(): Promise<Harness> {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  inbox?.dispose();
  const mail = createEmailTestHarness();
  inbox = mail;
  const env = { DB } as unknown as Env;
  const app = createRouteApp(env, ROUTES);
  const login = (email: string, password = PASSWORD) => app.request('/api/auth/login', { method: 'POST', body: { email, password } });
  return {
    app,
    db: DB,
    sqlite,
    get sent() {
      return mail.messages;
    },
    mailTo(email) {
      const message = mail.messages.findLast((m) => m.to[0]?.email === email);
      assert.ok(message?.text, `No text mail was sent to ${email}`);
      return { ...message, text: message.text };
    },
    apiKeyOf: (userId) =>
      (
        sqlite.prepare('SELECT k.api_key FROM users u JOIN api_keys k ON k.user_id = u.id WHERE u.user_id = ?').get(userId) as {
          api_key: string;
        }
      ).api_key,
    login,
    signIn: async (email, password) => sessionCookie(await login(email, password)),
    as: (cookie, path, method = 'GET', body) => app.request(path, { method, body, headers: { Cookie: cookie } }),
    auditActions: (email) =>
      (sqlite.prepare('SELECT action FROM audit_logs WHERE target = ? ORDER BY id').all(email) as { action: string }[]).map(
        (r) => r.action
      ),
  };
}

/** Turns two-step verification on for `email` through the API and returns the secret and recovery codes. */
async function enrol(h: Harness, cookie: string): Promise<{ secret: string; recoveryCodes: string[] }> {
  const setup = await h.as(cookie, '/api/users/me/mfa/setup', 'POST');
  assert.equal(setup.status, 200);
  const secret: string = setup.data.secret;
  const enabled = await h.as(cookie, '/api/users/me/mfa/enable', 'POST', { code: totp(secret, stepAt(Date.now())) });
  assert.equal(enabled.status, 200);
  return { secret, recoveryCodes: enabled.data.recovery_codes };
}

beforeEach(() => setSystemTime(new Date(T0)));
afterEach(() => {
  setSystemTime();
  inbox?.dispose();
  inbox = undefined;
});

describe('two-step sign-in', () => {
  it('asks for a code after the password, accepts each code once and recovery codes once', async () => {
    const h = await harness();
    const { secret, recoveryCodes } = await enrol(h, await h.signIn(SATO));
    assert.equal(recoveryCodes.length, 10);
    assert.match(recoveryCodes[0], /^[0-9a-f]{5}-[0-9a-f]{5}$/);
    const step = stepAt(T0);

    const passwordStep = await h.login(SATO);
    assert.equal(passwordStep.status, 200);
    assert.equal(passwordStep.data.mfa_required, true);
    assert.equal(passwordStep.data.user, undefined);
    assert.deepEqual(passwordStep.headers.getSetCookie(), []);
    assert.equal((await h.app.request('/api/auth/me')).data.user, null);
    const token: string = passwordStep.data.mfa_token;

    const wrong = await h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token: token, code: wrongCode(secret, step) } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.error.code, 'MFA_CODE_INVALID');

    // The step enrolment used is spent, so the next one (still inside the drift window) signs in.
    const nextCode = totp(secret, step + 1);
    assert.equal(
      (await h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token: token, code: totp(secret, step) } })).status,
      401
    );
    const signedIn = await h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token: token, code: nextCode } });
    assert.equal(signedIn.status, 200);
    assert.equal(signedIn.data.user.email, SATO);
    assert.equal(signedIn.data.user.mfa_secret, undefined);
    const me = await h.as(sessionCookie(signedIn), '/api/auth/me');
    assert.equal(me.data.user.email, SATO);
    const usedUp = await h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token: token, code: nextCode } });
    assert.equal(usedUp.data.error.code, 'MFA_CHALLENGE_INVALID');

    const replay = await h.app.request('/api/auth/mfa', {
      method: 'POST',
      body: { mfa_token: (await h.login(SATO)).data.mfa_token, code: nextCode },
    });
    assert.equal(replay.status, 401);
    assert.equal(replay.data.error.code, 'MFA_CODE_INVALID');

    const recovery = recoveryCodes[3].toUpperCase();
    const byRecovery = await h.app.request('/api/auth/mfa', {
      method: 'POST',
      body: { mfa_token: (await h.login(SATO)).data.mfa_token, code: recovery },
    });
    assert.equal(byRecovery.status, 200);
    const recoveryAgain = await h.app.request('/api/auth/mfa', {
      method: 'POST',
      body: { mfa_token: (await h.login(SATO)).data.mfa_token, code: recovery },
    });
    assert.equal(recoveryAgain.status, 401);
    const status = await h.as(sessionCookie(byRecovery), '/api/users/me/mfa');
    assert.deepEqual(status.data, { enabled: true, enabled_at: sqlTime(T0), recovery_codes_remaining: 9, required: false });

    const methods = h.sqlite.prepare("SELECT details_json FROM audit_logs WHERE action = 'ログイン成功' ORDER BY id").all() as {
      details_json: string;
    }[];
    assert.deepEqual(
      methods.map((row) => JSON.parse(row.details_json).method),
      ['password', 'totp', 'recovery_code']
    );
    assert.deepEqual(
      h.auditActions(SATO).filter((action) => action.startsWith('2段階認証')),
      ['2段階認証を有効化', '2段階認証に失敗', '2段階認証に失敗', '2段階認証に失敗', '2段階認証に失敗']
    );
  });

  it('kills a challenge after 5 wrong codes and pauses sign-in after 10 wrong codes in 15 minutes', async () => {
    const h = await harness();
    const { secret } = await enrol(h, await h.signIn(SATO));
    setSystemTime(new Date(T0 + 30_000));
    const step = stepAt(T0 + 30_000);
    const submit = (mfa_token: string, code: string) => h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token, code } });

    const token: string = (await h.login(SATO)).data.mfa_token;
    const answers: string[] = [];
    for (let i = 0; i < 5; i++) answers.push((await submit(token, wrongCode(secret, step))).data.error.code);
    assert.deepEqual(answers, ['MFA_CODE_INVALID', 'MFA_CODE_INVALID', 'MFA_CODE_INVALID', 'MFA_CODE_INVALID', 'MFA_CHALLENGE_INVALID']);
    const rightCode = totp(secret, step);
    const dead = await submit(token, rightCode);
    assert.equal(dead.status, 401);
    assert.equal(dead.data.error.code, 'MFA_CHALLENGE_INVALID');

    const second: string = (await h.login(SATO)).data.mfa_token;
    for (let i = 0; i < 5; i++) await submit(second, wrongCode(secret, step));
    const paused = await h.login(SATO);
    assert.equal(paused.status, 429);
    assert.equal(paused.data.error.code, 'MFA_LOCKED');

    setSystemTime(new Date(T0 + 30_000 + 16 * 60_000));
    const later = stepAt(T0 + 30_000 + 16 * 60_000);
    const resumed = await submit((await h.login(SATO)).data.mfa_token, totp(secret, later));
    assert.equal(resumed.status, 200);
  });

  it('counts wrong codes across challenges opened in advance', async () => {
    const h = await harness();
    const { secret } = await enrol(h, await h.signIn(SATO));
    setSystemTime(new Date(T0 + 30_000));
    const step = stepAt(T0 + 30_000);
    const tokens: string[] = [];
    for (let i = 0; i < 3; i++) tokens.push((await h.login(SATO)).data.mfa_token);
    for (const token of tokens.slice(0, 2)) {
      for (let i = 0; i < 5; i++) {
        await h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token: token, code: wrongCode(secret, step) } });
      }
    }
    const third = await h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token: tokens[2], code: totp(secret, step) } });
    assert.equal(third.status, 429);
    assert.equal(third.data.error.code, 'MFA_LOCKED');
    assert.deepEqual(third.headers.getSetCookie(), []);
  });

  it('expires an unanswered challenge after 5 minutes', async () => {
    const h = await harness();
    const { secret } = await enrol(h, await h.signIn(SATO));
    const token: string = (await h.login(SATO)).data.mfa_token;
    const late = T0 + 5 * 60_000 + 1000;
    setSystemTime(new Date(late));
    const res = await h.app.request('/api/auth/mfa', { method: 'POST', body: { mfa_token: token, code: totp(secret, stepAt(late)) } });
    assert.equal(res.status, 401);
    assert.equal(res.data.error.code, 'MFA_CHALLENGE_INVALID');
  });
});

describe('organization requires two-step verification', () => {
  it('holds a password session at enrolment until MFA is on, and leaves API keys and SSO sessions alone', async () => {
    const h = await harness();
    const satoKey = h.apiKeyOf('sato');
    const turnedOn = await h.app.request('/api/org', {
      method: 'PATCH',
      headers: { 'X-API-Key': h.apiKeyOf('admin') },
      body: { require_mfa: true },
    });
    assert.equal(turnedOn.status, 200);

    const cookie = await h.signIn(SATO);
    const held = await h.as(cookie, '/api/projects');
    assert.equal(held.status, 403);
    assert.equal(held.data.error.code, 'MFA_SETUP_REQUIRED');
    const viaBearer = await h.app.request('/api/projects', { headers: { Authorization: `Bearer ${cookie.split('=')[1]}` } });
    assert.equal(viaBearer.data.error.code, 'MFA_SETUP_REQUIRED');
    const boot = await h.as(cookie, '/api/bootstrap');
    assert.equal(boot.data.mfaSetupRequired, true);
    assert.equal(boot.data.user.email, SATO);
    assert.equal((await h.app.request('/api/projects', { headers: { 'X-API-Key': satoKey } })).status, 200);

    const setupByKey = await h.app.request('/api/users/me/mfa/setup', { method: 'POST', headers: { 'X-API-Key': satoKey } });
    assert.equal(setupByKey.data.error.code, 'SESSION_REQUIRED');

    await enrol(h, cookie);
    assert.equal((await h.as(cookie, '/api/projects')).status, 200);
    assert.equal((await h.as(cookie, '/api/bootstrap')).data.mfaSetupRequired, false);
    const disable = await h.as(cookie, '/api/users/me/mfa/disable', 'POST', { password: PASSWORD });
    assert.equal(disable.status, 403);
    assert.equal(disable.data.error.code, 'MFA_REQUIRED_BY_ORG');

    const ssoToken = randomBytes(32).toString('hex');
    h.sqlite
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, expires_at, auth_method) VALUES (?, (SELECT id FROM users WHERE user_id = 'suzuki'), ?, 'sso')"
      )
      .run(createHash('sha256').update(ssoToken).digest('hex'), sqlTime(T0 + 86_400_000));
    assert.equal((await h.as(`tasklog_session=${ssoToken}`, '/api/projects')).status, 200);
    assert.equal((await h.as(await h.signIn('suzuki@tasklog.example'), '/api/projects')).status, 403);
  });

  it('turns two-step verification off with the password once the organization stops requiring it', async () => {
    const h = await harness();
    const cookie = await h.signIn(SATO);
    await enrol(h, cookie);
    const wrongPassword = await h.as(cookie, '/api/users/me/mfa/disable', 'POST', { password: 'not-the-password' });
    assert.equal(wrongPassword.data.error.code, 'INVALID_PASSWORD');
    const regenerated = await h.as(cookie, '/api/users/me/mfa/recovery-codes', 'POST', { password: PASSWORD });
    assert.equal(regenerated.data.recovery_codes.length, 10);
    assert.equal((await h.as(cookie, '/api/users/me/mfa/setup', 'POST')).data.error.code, 'MFA_ALREADY_ENABLED');
    const off = await h.as(cookie, '/api/users/me/mfa/disable', 'POST', { password: PASSWORD });
    assert.deepEqual(off.data, { enabled: false });
    const passwordOnly = await h.login(SATO);
    assert.equal(passwordOnly.data.user.email, SATO);
    assert.deepEqual(
      h.auditActions(SATO).filter((action) => action !== 'ログイン成功'),
      ['2段階認証を有効化', 'リカバリーコードを再発行', '2段階認証を無効化']
    );
  });
});

describe('administrator resets two-step verification', () => {
  it('lets a locked-out user sign in with the password again, from an admin browser session only', async () => {
    const h = await harness();
    const satoCookie = await h.signIn(SATO);
    await enrol(h, satoCookie);
    const sato = (h.sqlite.prepare('SELECT id FROM users WHERE email = ?').get(SATO) as { id: number }).id;
    const adminCookie = await h.signIn('admin@tasklog.example');
    const twoStepOf = (res: RouteResponse) =>
      (res.data.users as { email: string; two_step?: boolean }[]).find((u) => u.email === SATO)?.two_step;
    assert.equal(twoStepOf(await h.as(adminCookie, '/api/users')), true);
    assert.equal(twoStepOf(await h.as(satoCookie, '/api/users')), undefined);

    const byMember = await h.as(satoCookie, `/api/org/users/${sato}/mfa`, 'DELETE');
    assert.equal(byMember.status, 403);
    const byApiKey = await h.app.request(`/api/org/users/${sato}/mfa`, { method: 'DELETE', headers: { 'X-API-Key': h.apiKeyOf('admin') } });
    assert.equal(byApiKey.data.error.code, 'SESSION_REQUIRED');
    assert.equal((await h.login(SATO)).data.mfa_required, true);

    const reset = await h.as(adminCookie, `/api/org/users/${sato}/mfa`, 'DELETE');
    assert.deepEqual([reset.status, reset.data], [200, { ok: true }]);
    assert.equal((await h.login(SATO)).data.user.email, SATO);
    assert.equal(twoStepOf(await h.as(adminCookie, '/api/users')), false);
    assert.deepEqual(h.auditActions(SATO).slice(-2), ['2段階認証をリセット', 'ログイン成功']);

    const again = await h.as(adminCookie, `/api/org/users/${sato}/mfa`, 'DELETE');
    assert.deepEqual([again.status, again.data.error.code], [409, 'MFA_NOT_SET']);
    const admin = (h.sqlite.prepare("SELECT id FROM users WHERE email = 'admin@tasklog.example'").get() as { id: number }).id;
    const self = await h.as(adminCookie, `/api/org/users/${admin}/mfa`, 'DELETE');
    assert.deepEqual([self.status, self.data.error.code], [400, 'USE_ACCOUNT_SETTINGS']);
  });
});

describe('password policy and sessions', () => {
  it('refuses a password shorter than the organization minimum at every place a password is set', async () => {
    const h = await harness();
    h.sqlite.exec('UPDATE org_settings SET password_min_length = 12 WHERE id = 1');
    const tenChars = 'abcdefghij';
    const twelveChars = 'abcdefghijkl';
    const refused = (res: RouteResponse) => {
      assert.equal(res.status, 400);
      assert.equal(res.data.error.code, 'PASSWORD_TOO_SHORT');
      assert.equal(res.data.error.message, 'パスワードは12文字以上で入力してください');
    };

    assert.equal((await h.app.request('/api/bootstrap')).data.passwordMinLength, 12);
    const signup = { email: 'new@tasklog.example', name: '新規 花子', user_id: 'newbie' };
    refused(await h.app.request('/api/auth/register', { method: 'POST', body: { ...signup, password: tenChars } }));
    assert.equal((await h.app.request('/api/auth/register', { method: 'POST', body: { ...signup, password: twelveChars } })).status, 202);

    const cookie = await h.signIn(SATO);
    refused(await h.as(cookie, '/api/users/me', 'PATCH', { current_password: PASSWORD, password: tenChars }));

    const asAdmin = { 'X-API-Key': h.apiKeyOf('admin') };
    const member = { email: 'added@tasklog.example', name: '追加 次郎' };
    refused(await h.app.request('/api/users', { method: 'POST', headers: asAdmin, body: { ...member, password: tenChars } }));
    refused(await h.app.request('/api/users', { method: 'POST', headers: asAdmin, body: member }));

    const inviteToken = 'invite-token-for-tanaka';
    h.sqlite
      .prepare("UPDATE users SET status = 'invited', invite_token_hash = ?, invite_expires_at = ? WHERE user_id = 'tanaka'")
      .run(createHash('sha256').update(inviteToken).digest('hex'), sqlTime(T0 + 86_400_000));
    refused(await h.app.request('/api/auth/invite', { method: 'POST', body: { token: inviteToken, password: tenChars } }));
    assert.equal(
      (await h.app.request('/api/auth/invite', { method: 'POST', body: { token: inviteToken, password: twelveChars } })).status,
      200
    );

    await h.app.request('/api/auth/password-reset', { method: 'POST', body: { email: SATO } });
    const resetToken = new URL(h.mailTo(SATO).text.match(/http\S+/)![0]).searchParams.get('token');
    refused(await h.app.request('/api/auth/password-reset/confirm', { method: 'POST', body: { token: resetToken, password: tenChars } }));
    const reset = await h.app.request('/api/auth/password-reset/confirm', {
      method: 'POST',
      body: { token: resetToken, password: twelveChars },
    });
    assert.equal(reset.status, 200);
  });

  it('makes sessions and their cookie last the organization session timeout', async () => {
    const h = await harness();
    h.sqlite.exec('UPDATE org_settings SET session_timeout_days = 1 WHERE id = 1');
    const res = await h.login(SATO);
    assert.match(res.headers.getSetCookie()[0], /; Max-Age=86400$/);
    const session = h.sqlite.prepare('SELECT expires_at, auth_method FROM sessions ORDER BY id DESC LIMIT 1').get();
    assert.deepEqual({ ...(session as object) }, { expires_at: sqlTime(T0 + 86_400_000), auth_method: 'password' });
  });

  it('marks its cookies Secure when it is served over https, and only then', async () => {
    const h = await harness();
    const overHttps = createRouteApp({ DB: h.db } as unknown as Env, ROUTES, { origin: 'https://tasklog.example' });
    const body = { email: SATO, password: PASSWORD };
    const secure = await overHttps.request('/api/auth/login', { method: 'POST', body });
    assert.match(secure.headers.getSetCookie()[0], /^tasklog_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    const loggedOut = await overHttps.request('/api/auth/logout', { method: 'POST', headers: { Cookie: sessionCookie(secure) } });
    assert.deepEqual(loggedOut.headers.getSetCookie(), [
      'tasklog_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure',
      'tasklog_pshare=; Path=/api; Max-Age=0; Secure',
    ]);
    const plain = await h.login(SATO);
    assert.match(plain.headers.getSetCookie()[0], /; Max-Age=\d+$/);
  });

  it('changes the password only with the current one and ends the other sessions', async () => {
    const h = await harness();
    const other = await h.signIn(SATO);
    const cookie = await h.signIn(SATO);
    const change = (body: Record<string, string>) => h.as(cookie, '/api/users/me', 'PATCH', body);

    assert.equal((await change({ password: 'brand-new-pass' })).data.error.code, 'CURRENT_PASSWORD_REQUIRED');
    assert.equal((await change({ current_password: 'wrong-pass', password: 'brand-new-pass' })).data.error.code, 'INVALID_PASSWORD');
    assert.equal((await change({ current_password: PASSWORD, password: 'brand-new-pass' })).status, 200);

    assert.equal((await h.as(cookie, '/api/projects')).status, 200);
    assert.equal((await h.as(other, '/api/projects')).status, 401);
    assert.equal((await h.login(SATO)).status, 401);
    assert.equal((await h.login(SATO, 'brand-new-pass')).status, 200);
    assert.ok(h.auditActions(SATO).includes('パスワードを変更'));
  });

  it('records profile and password changes as separate audit events, and nothing when nothing changes', async () => {
    const h = await harness();
    const cookie = await h.signIn(SATO);
    const patch = (body: Record<string, unknown>) => h.as(cookie, '/api/users/me', 'PATCH', body);
    const events = () =>
      h.sqlite
        .prepare("SELECT action, category, target FROM audit_logs WHERE action IN ('プロフィールを更新', 'パスワードを変更') ORDER BY id")
        .all()
        .map((row) => ({ ...(row as object) }));

    assert.equal((await patch({ name: '佐藤 美咲 (営業)', email_notifications: false })).status, 200);
    assert.equal((await patch({})).status, 200);
    assert.equal((await patch({ name: '佐藤 美咲 (営業)', email_notifications: false })).status, 200);
    assert.equal((await patch({ current_password: PASSWORD, password: 'brand-new-pass', avatar_color: '#123456' })).status, 200);
    assert.deepEqual(events(), [
      { action: 'プロフィールを更新', category: 'user', target: 'name, email_notifications' },
      { action: 'パスワードを変更', category: 'security', target: SATO },
      { action: 'プロフィールを更新', category: 'user', target: 'avatar_color' },
    ]);
  });
});

describe('SSO enforcement', () => {
  it('refuses password sign-in and reset for non-admins while SSO is enforced, and keeps admins as the break-glass path', async () => {
    const h = await harness();
    // SSO counts as enforced only when it is complete enough to sign in with (server/sso.ts ssoReady).
    const sso = (enforce: number) =>
      h.sqlite.exec(
        `UPDATE org_settings SET sso_enabled = 1, sso_enforce = ${enforce}, sso_issuer = 'https://idp.example',
           sso_login_url = 'https://idp.example/authorize', sso_token_url = 'https://idp.example/token', sso_client_id = 'tasklog'
         WHERE id = 1`
      );
    const requestReset = (email: string) => h.app.request('/api/auth/password-reset', { method: 'POST', body: { email } });
    sso(0);
    assert.equal((await h.login(SATO)).status, 200);
    await requestReset(SATO);
    const satoToken = new URL(h.mailTo(SATO).text.match(/http\S+/)![0]).searchParams.get('token');

    sso(1);
    assert.equal((await h.app.request('/api/bootstrap')).data.ssoEnforced, true);
    assert.equal((await h.login(SATO, 'wrong-pass')).status, 401);
    const refused = await h.login(SATO);
    assert.equal(refused.status, 403);
    assert.equal(refused.data.error.code, 'SSO_REQUIRED');
    assert.deepEqual(refused.headers.getSetCookie(), []);
    const admin = await h.login('admin@tasklog.example');
    assert.equal(admin.status, 200);
    assert.equal(admin.data.user.role, 'admin');
    const signup = await h.app.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'walk-in@tasklog.example', name: '飛込 三郎', password: 'walk-in-pass-1' },
    });
    assert.equal(signup.status, 403);
    assert.equal(signup.data.error.code, 'SSO_REQUIRED');

    setSystemTime(new Date(T0 + 120_000));
    assert.equal((await requestReset(SATO)).status, 200);
    assert.equal(h.sent.length, 1);
    await requestReset('admin@tasklog.example');
    assert.equal(h.sent.at(-1)?.to[0].email, 'admin@tasklog.example');
    const confirm = await h.app.request('/api/auth/password-reset/confirm', {
      method: 'POST',
      body: { token: satoToken, password: 'sso-user-pass' },
    });
    assert.equal(confirm.status, 403);
    assert.equal(confirm.data.error.code, 'SSO_REQUIRED');

    const failures = h.sqlite
      .prepare("SELECT details_json FROM audit_logs WHERE action = 'ログイン失敗' AND target = ? ORDER BY id")
      .all(SATO) as { details_json: string }[];
    assert.deepEqual(
      failures.map((row) => JSON.parse(row.details_json).reason ?? null),
      [null, 'sso_required']
    );
  });
});

describe('password reset by mail', () => {
  it('mails a single-use link, ends every session, and answers the same for an unknown address', async () => {
    const h = await harness();
    const before = await h.signIn(SATO);

    const unknown = await h.app.request('/api/auth/password-reset', { method: 'POST', body: { email: 'nobody@tasklog.example' } });
    const known = await h.app.request('/api/auth/password-reset', { method: 'POST', body: { email: 'Sato@Tasklog.example' } });
    assert.deepEqual(unknown.data, known.data);
    assert.equal(known.status, 200);
    assert.equal(h.sent.length, 1);
    assert.equal(h.mailTo(SATO).to[0].email, SATO);
    assert.equal(h.mailTo(SATO).subject, '[Tasklog] パスワードの再設定');
    const link = new URL(h.mailTo(SATO).text.match(/http\S+/)![0]);
    assert.equal(`${link.origin}${link.pathname}`, 'http://localhost:8787/reset-password');
    const token = link.searchParams.get('token');

    await h.app.request('/api/auth/password-reset', { method: 'POST', body: { email: SATO } });
    assert.equal(h.sent.length, 1, 'a second request within a minute sends no second mail');

    const confirm = (password: string) => h.app.request('/api/auth/password-reset/confirm', { method: 'POST', body: { token, password } });
    const done = await confirm('reset-pass-123');
    assert.equal(done.status, 200);
    assert.deepEqual(done.headers.getSetCookie(), []);
    assert.equal((await h.as(before, '/api/projects')).status, 401);
    assert.equal((await confirm('another-pass-1')).data.error.code, 'RESET_TOKEN_INVALID');
    assert.equal((await h.login(SATO, 'reset-pass-123')).status, 200);
    assert.deepEqual(
      h.auditActions(SATO).filter((action) => action.startsWith('パスワード')),
      ['パスワード再設定を要求', 'パスワードを再設定']
    );
  });

  it('offers and accepts a reset only while the deployment can send mail', async () => {
    const h = await harness();
    assert.equal((await h.app.request('/api/bootstrap')).data.passwordResetByMail, true);

    inbox?.dispose();
    inbox = undefined;
    assert.equal((await h.app.request('/api/bootstrap')).data.passwordResetByMail, false);
    const refused = await h.app.request('/api/auth/password-reset', { method: 'POST', body: { email: SATO } });
    assert.equal(refused.status, 503);
    assert.equal(refused.data.error.code, 'EMAIL_NOT_CONFIGURED');
    assert.deepEqual(h.sqlite.prepare('SELECT id FROM password_reset_tokens').all(), []);
  });

  it('refuses a link older than one hour', async () => {
    const h = await harness();
    await h.app.request('/api/auth/password-reset', { method: 'POST', body: { email: SATO } });
    const token = new URL(h.mailTo(SATO).text.match(/http\S+/)![0]).searchParams.get('token');
    setSystemTime(new Date(T0 + 61 * 60_000));
    const res = await h.app.request('/api/auth/password-reset/confirm', { method: 'POST', body: { token, password: 'late-pass-123' } });
    assert.equal(res.status, 400);
    assert.equal(res.data.error.code, 'RESET_TOKEN_INVALID');
  });
});

describe('login history', () => {
  it("lists the caller's sign-in events of the last 30 days and records failed sign-ins for unknown ids without a user", async () => {
    const h = await harness();
    h.sqlite.exec(
      "INSERT INTO audit_logs (actor_id, action, category, created_at) VALUES ((SELECT id FROM users WHERE user_id = 'sato'), 'ログイン成功', 'auth', '2000-01-01 00:00:00')"
    );
    assert.equal((await h.login(SATO, 'wrong-pass')).status, 401);
    assert.equal((await h.login('ghost', 'wrong-pass')).status, 401);
    await h.as(await h.signIn(SATO), '/api/auth/logout', 'POST');
    const cookie = await h.signIn('sato');

    const history = await h.as(cookie, '/api/users/me/login-history');
    assert.deepEqual(
      history.data.events.map((e: { action: string }) => e.action),
      ['ログイン成功', 'ログアウト', 'ログイン成功', 'ログイン失敗']
    );
    assert.equal(history.data.events[0].ip_address, '127.0.0.1');
    assert.equal(history.data.events[0].created_at, sqlTime(T0));
    const ghost = h.sqlite.prepare("SELECT actor_id, category FROM audit_logs WHERE target = 'ghost'").get();
    assert.deepEqual({ ...(ghost as object) }, { actor_id: null, category: 'auth' });
  });
});
