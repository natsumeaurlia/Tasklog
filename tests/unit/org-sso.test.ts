import { afterAll, beforeAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as inviteRoute from '../../routes/api/auth/invite.ts';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as ssoCallbackRoute from '../../routes/api/auth/sso/callback.ts';
import * as ssoLoginRoute from '../../routes/api/auth/sso/login.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as orgRoute from '../../routes/api/org/index.ts';
import { sessionCookieFor, seededEnv, startLocalServer, userIdOf } from '../helpers/org.ts';
import type { LocalServer } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';
import type { RouteApp, RouteResponse } from '../helpers/route-app.ts';

const CLIENT_ID = 'tasklog-test';
const CLIENT_SECRET = 'idp-secret';
const REDIRECT_URI = 'http://localhost:8787/api/auth/sso/callback';

/** Codes the fake identity provider issued, with the PKCE challenge and nonce of the authorization request. */
const issuedCodes = new Map<string, { challenge: string; claims: Record<string, unknown> }>();
let userinfo: Record<string, unknown> | null = null;
let idp: LocalServer;

function base64url(data: string | Buffer): string {
  return Buffer.from(data).toString('base64url');
}

function unsignedJwt(claims: Record<string, unknown>): string {
  return `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify(claims))}.c2lnbmF0dXJl`;
}

beforeAll(async () => {
  idp = await startLocalServer((req) => {
    if (req.path === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(req.body);
      const issued = issuedCodes.get(form.get('code') ?? '');
      const verifierHash = base64url(
        crypto
          .createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest()
      );
      const valid =
        issued &&
        form.get('grant_type') === 'authorization_code' &&
        form.get('client_id') === CLIENT_ID &&
        form.get('client_secret') === CLIENT_SECRET &&
        form.get('redirect_uri') === REDIRECT_URI &&
        verifierHash === issued.challenge;
      if (!valid) return { status: 400, body: { error: 'invalid_grant' } };
      issuedCodes.delete(form.get('code')!);
      return { status: 200, body: { access_token: 'idp-access-token', token_type: 'Bearer', id_token: unsignedJwt(issued.claims) } };
    }
    if (req.path === '/userinfo' && req.headers.authorization === 'Bearer idp-access-token' && userinfo) {
      return { status: 200, body: userinfo };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
});

afterAll(() => idp.close());

async function ssoApp() {
  const { env, sqlite } = await seededEnv();
  const app = createRouteApp(env, {
    '/api/org': orgRoute,
    '/api/bootstrap': bootstrapRoute,
    '/api/auth/login': loginRoute,
    '/api/auth/invite': inviteRoute,
    '/api/auth/sso/login': ssoLoginRoute,
    '/api/auth/sso/callback': ssoCallbackRoute,
  });
  const asAdmin = { Cookie: sessionCookieFor(sqlite, userIdOf(sqlite, 'admin')) };
  const configure = (settings: Record<string, unknown>) => app.request('/api/org', { method: 'PATCH', headers: asAdmin, body: settings });
  return { app, sqlite, asAdmin, configure };
}

const IDP_SETTINGS = () => ({
  sso_enabled: true,
  sso_provider_name: 'Test IdP',
  sso_issuer: idp.url,
  sso_login_url: `${idp.url}/authorize`,
  sso_token_url: `${idp.url}/token`,
  sso_client_id: CLIENT_ID,
  sso_client_secret: CLIENT_SECRET,
});

interface SignInOptions {
  /** Claims to change in the ID token the identity provider returns. */
  claims?: Record<string, unknown>;
  /** The state the browser comes back with, instead of the one Tasklog sent. */
  state?: string;
  /** Whether the browser still has the cookie the login redirect set. */
  keepCookie?: boolean;
  /** The PKCE challenge the identity provider recorded, instead of the one Tasklog sent. */
  challenge?: string;
  /** Query the identity provider redirects back with instead of a code. */
  idpError?: string;
}

/** Walks a browser through Tasklog's login redirect, the fake identity provider and back to the callback. */
async function signIn(app: RouteApp, options: SignInOptions = {}): Promise<RouteResponse> {
  const start = await app.request('/api/auth/sso/login');
  assert.equal(start.status, 302);
  const authorize = new URL(start.headers.get('Location')!);
  assert.equal(authorize.origin + authorize.pathname, `${idp.url}/authorize`);
  assert.equal(authorize.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(authorize.searchParams.get('redirect_uri'), REDIRECT_URI);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  const flowCookie = start.headers
    .getSetCookie()
    .find((c) => c.startsWith('tasklog_sso_state='))!
    .split(';')[0];

  const code = crypto.randomBytes(8).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  issuedCodes.set(code, {
    challenge: options.challenge ?? authorize.searchParams.get('code_challenge')!,
    claims: {
      iss: idp.url,
      aud: CLIENT_ID,
      sub: 'idp-user-1',
      email: 'Sato@Tasklog.example',
      email_verified: true,
      iat: now,
      exp: now + 300,
      nonce: authorize.searchParams.get('nonce'),
      ...options.claims,
    },
  });
  const back = new URLSearchParams(options.idpError ? { error: options.idpError } : { code });
  back.set('state', options.state ?? authorize.searchParams.get('state')!);
  const headers: Record<string, string> = options.keepCookie === false ? {} : { Cookie: flowCookie };
  return app.request(`/api/auth/sso/callback?${back.toString()}`, { headers });
}

function sessionOf(res: RouteResponse): string | undefined {
  return res.headers
    .getSetCookie()
    .find((c) => c.startsWith('tasklog_session='))
    ?.split(';')[0];
}

describe('OpenID Connect sign-in', () => {
  it('signs in the active account whose verified email the identity provider returns', async () => {
    const { app, sqlite, configure } = await ssoApp();
    assert.equal((await configure(IDP_SETTINGS())).status, 200);

    const boot = await app.request('/api/bootstrap');
    assert.equal(boot.data.ssoEnabled, true);
    assert.equal(boot.data.ssoProviderName, 'Test IdP');

    const res = await signIn(app);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('Location'), '/');
    const session = sessionOf(res);
    assert.ok(session);
    assert.ok(res.headers.getSetCookie().some((c) => c.startsWith('tasklog_sso_state=;') && c.includes('Max-Age=0')));

    const me = await app.request('/api/bootstrap', { headers: { Cookie: session } });
    assert.equal(me.data.user.email, 'sato@tasklog.example');
    const audit = sqlite.prepare("SELECT actor_email, target FROM audit_logs WHERE action = 'SSOでログイン'").get() as Record<
      string,
      string
    >;
    assert.deepEqual({ ...audit }, { actor_email: 'sato@tasklog.example', target: 'Test IdP' });
  });

  it('reads the email from UserInfo when the ID token has none, only for the same subject', async () => {
    const { app, configure } = await ssoApp();
    await configure({ ...IDP_SETTINGS(), sso_userinfo_url: `${idp.url}/userinfo` });

    userinfo = { sub: 'idp-user-1', email: 'suzuki@tasklog.example', email_verified: true };
    const ok = await signIn(app, { claims: { email: undefined } });
    assert.equal(ok.headers.get('Location'), '/');
    const me = await app.request('/api/bootstrap', { headers: { Cookie: sessionOf(ok)! } });
    assert.equal(me.data.user.email, 'suzuki@tasklog.example');

    userinfo = { sub: 'someone-else', email: 'suzuki@tasklog.example' };
    const mismatch = await signIn(app, { claims: { email: undefined } });
    assert.equal(mismatch.headers.get('Location'), '/?sso_error=id_token');
    userinfo = null;
  });

  it('refuses a callback whose state, cookie, ID token, PKCE verifier or account does not check out', async () => {
    const { app, sqlite, configure } = await ssoApp();
    await configure(IDP_SETTINGS());
    sqlite.prepare("UPDATE users SET status = 'pending' WHERE user_id = 'tanaka'").run();
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status, import_staging) VALUES ('staged', 'staged@tasklog.example', 'Staged', '', 'member', 'invited', 1)"
      )
      .run();

    const cases: [string, SignInOptions][] = [
      ['state', { state: 'f'.repeat(32) }],
      ['state', { keepCookie: false }],
      ['denied', { idpError: 'access_denied' }],
      ['token', { challenge: 'not-the-challenge' }],
      ['id_token', { claims: { nonce: 'replayed-nonce' } }],
      ['id_token', { claims: { iss: 'https://evil.example.com' } }],
      ['id_token', { claims: { aud: 'another-client' } }],
      ['id_token', { claims: { aud: [CLIENT_ID, 'another-client'], azp: 'another-client' } }],
      ['id_token', { claims: { exp: Math.floor(Date.now() / 1000) - 3600 } }],
      ['email', { claims: { email_verified: false } }],
      ['account', { claims: { email: 'nobody@tasklog.example' } }],
      ['account', { claims: { email: 'tanaka@tasklog.example' } }],
      ['account', { claims: { email: 'staged@tasklog.example' } }],
    ];
    for (const [code, options] of cases) {
      const res = await signIn(app, options);
      assert.equal(res.status, 302, JSON.stringify(options));
      assert.equal(res.headers.get('Location'), `/?sso_error=${code}`, JSON.stringify(options));
      assert.equal(sessionOf(res), undefined);
    }
    const stagedUser = sqlite.prepare("SELECT status, import_staging FROM users WHERE user_id = 'staged'").get() as {
      status: string;
      import_staging: number;
    };
    assert.deepEqual({ ...stagedUser }, { status: 'invited', import_staging: 1 });
    const sessions = sqlite.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number };
    assert.equal(sessions.c, 1);
  });

  it('stops at the login redirect and the callback once SSO is switched off', async () => {
    const { app, configure } = await ssoApp();
    await configure(IDP_SETTINGS());
    const start = await app.request('/api/auth/sso/login');
    const flowCookie = start.headers.getSetCookie()[0].split(';')[0];
    const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;

    assert.equal((await configure({ sso_enabled: false })).status, 200);
    const login = await app.request('/api/auth/sso/login');
    assert.equal(login.status, 503);
    assert.equal(login.data.error.code, 'SSO_NOT_CONFIGURED');
    const callback = await app.request(`/api/auth/sso/callback?code=abc&state=${state}`, { headers: { Cookie: flowCookie } });
    assert.equal(callback.headers.get('Location'), '/?sso_error=config');
    assert.equal((await app.request('/api/bootstrap')).data.ssoEnabled, false);
  });

  it('refuses SSO settings that are incomplete or send tokens over plain HTTP', async () => {
    const { configure } = await ssoApp();
    const incomplete = await configure({ ...IDP_SETTINGS(), sso_issuer: '' });
    assert.equal(incomplete.status, 400);
    assert.equal(incomplete.data.error.code, 'SSO_INCOMPLETE');
    const plainHttp = await configure({ ...IDP_SETTINGS(), sso_token_url: 'http://idp.example.com/token' });
    assert.equal(plainHttp.status, 400);
    assert.equal(plainHttp.data.error.code, 'INVALID_SETTING');
  });

  it('stores the SSO enforcement flag and clears it when SSO is switched off', async () => {
    const { app, asAdmin, configure } = await ssoApp();
    assert.equal((await configure({ ...IDP_SETTINGS(), sso_enforce: true })).data.org.sso_enforce, 1);
    assert.equal((await app.request('/api/org', { headers: asAdmin })).data.org.sso_enforce, 1);
    // Enforcement without SSO would leave members no way in.
    assert.equal((await configure({ sso_enabled: false })).data.org.sso_enforce, 0);
  });

  it('accepts an invite when the invited address signs in through SSO', async () => {
    const { app, sqlite, configure } = await ssoApp();
    assert.equal((await configure(IDP_SETTINGS())).status, 200);
    sqlite
      .prepare(
        "UPDATE users SET status = 'invited', invite_token_hash = 'pending-invite', invite_expires_at = '2999-01-01 00:00:00' WHERE email = 'sato@tasklog.example'"
      )
      .run();

    const res = await signIn(app);
    assert.equal(res.headers.get('Location'), '/');
    assert.ok(sessionOf(res));
    const row = sqlite.prepare("SELECT status, invite_token_hash FROM users WHERE email = 'sato@tasklog.example'").get() as Record<
      string,
      unknown
    >;
    assert.deepEqual({ ...row }, { status: 'active', invite_token_hash: null });
  });

  it('enforces SSO only while it is complete, and then turns an invite into an SSO sign-in', async () => {
    const { app, sqlite, configure } = await ssoApp();
    const password = ['tasklog', '123'].join('');
    const passwordLogin = (email: string) => app.request('/api/auth/login', { method: 'POST', body: { email, password } });
    assert.equal((await configure({ ...IDP_SETTINGS(), sso_enforce: true })).status, 200);
    assert.equal((await app.request('/api/bootstrap')).data.ssoEnforced, true);
    assert.equal((await passwordLogin('suzuki@tasklog.example')).data.error.code, 'SSO_REQUIRED');
    assert.equal((await passwordLogin('admin@tasklog.example')).status, 200);

    // A space whose SSO cannot sign anyone in shows no SSO button, so it must not refuse passwords either.
    sqlite.exec("UPDATE org_settings SET sso_token_url = '' WHERE id = 1");
    const incomplete = await app.request('/api/bootstrap');
    assert.deepEqual([incomplete.data.ssoEnabled, incomplete.data.ssoEnforced], [false, false]);
    assert.equal((await passwordLogin('suzuki@tasklog.example')).status, 200);
    assert.equal((await configure({ sso_token_url: `${idp.url}/token` })).status, 200);

    const inviteToken = 'invite-token-for-sato';
    sqlite
      .prepare(
        "UPDATE users SET status = 'invited', invite_token_hash = ?, invite_expires_at = '2999-01-01 00:00:00' WHERE email = 'sato@tasklog.example'"
      )
      .run(crypto.createHash('sha256').update(inviteToken).digest('hex'));
    const byPassword = await app.request('/api/auth/invite', { method: 'POST', body: { token: inviteToken, password: 'chosen-password' } });
    assert.equal(byPassword.status, 403);
    assert.equal(byPassword.data.error.code, 'SSO_REQUIRED');
    assert.equal(sessionOf(byPassword), undefined);
    const viaSso = await signIn(app);
    assert.ok(sessionOf(viaSso));
    assert.equal(
      (sqlite.prepare("SELECT status FROM users WHERE email = 'sato@tasklog.example'").get() as { status: string }).status,
      'active'
    );
  });

  it('starts an SSO session, which the MFA requirement does not apply to', async () => {
    const { app, sqlite, configure } = await ssoApp();
    assert.equal((await configure({ ...IDP_SETTINGS(), require_mfa: true, session_timeout_days: 7 })).status, 200);
    const res = await signIn(app);
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('tasklog_session='))!;
    assert.match(cookie, /Max-Age=604800/);
    const row = sqlite.prepare('SELECT auth_method FROM sessions ORDER BY id DESC LIMIT 1').get() as { auth_method: string };
    assert.equal(row.auth_method, 'sso');
    const me = await app.request('/api/bootstrap', { headers: { Cookie: sessionOf(res)! } });
    assert.equal(me.data.user.email, 'sato@tasklog.example');
    assert.equal(me.data.mfaSetupRequired, false);
  });
});
