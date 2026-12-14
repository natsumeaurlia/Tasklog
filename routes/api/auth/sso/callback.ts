import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { createSession } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { nowSql, parseCookies } from '#server/http.ts';
import { CLEAR_SSO_COOKIE, SSO_COOKIE, jwtClaims, loadReadySso, parseSsoFlow, validIdTokenClaims } from '#server/sso.ts';
import type { ReadySso, SsoFlow } from '#server/sso.ts';
import type { UserRow } from '#server/types.ts';

/** Why a sign-in failed; the login screen turns the code into a message. */
type SsoFailure = 'state' | 'denied' | 'config' | 'token' | 'id_token' | 'email' | 'account';

function failure(code: SsoFailure): Response {
  const headers = new Headers({ Location: `/?sso_error=${code}` });
  headers.append('Set-Cookie', CLEAR_SSO_COOKIE);
  return new Response(null, { status: 302, headers });
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A JSON object from the identity provider, or null when it refused or answered something else. */
async function idpJson(input: string, init: RequestInit): Promise<Record<string, unknown> | null> {
  let res: Response;
  try {
    res = await fetch(input, init);
  } catch (err) {
    console.error('The identity provider could not be reached:', input, err);
    return null;
  }
  return res.ok ? jsonObject(await res.text()) : null;
}

/** Redeems the code at the token endpoint and returns the email the identity provider vouches for. */
async function verifiedEmail(sso: ReadySso, code: string, flow: SsoFlow, redirectUri: string): Promise<{ email: string } | SsoFailure> {
  const tokens = await idpJson(sso.sso_token_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: sso.sso_client_id,
      client_secret: sso.sso_client_secret || '',
      code_verifier: flow.verifier,
    }),
  });
  if (!tokens) return 'token';
  const claims = jwtClaims(tokens.id_token);
  if (!validIdTokenClaims(claims, sso, flow.nonce)) return 'id_token';

  let profile = claims;
  if (typeof claims.email !== 'string' && sso.sso_userinfo_url && typeof tokens.access_token === 'string') {
    const info = await idpJson(sso.sso_userinfo_url, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    if (!info) return 'token';
    // OpenID Connect Core 5.3.2: UserInfo is about the ID token's subject only when `sub` matches.
    if (info.sub !== claims.sub) return 'id_token';
    profile = info;
  }
  const email = typeof profile.email === 'string' ? profile.email.trim().toLowerCase() : '';
  if (!email || profile.email_verified === false || profile.email_verified === 'false') return 'email';
  return { email };
}

// OpenID Connect callback: GET /api/auth/sso/callback signs in the active account whose email the identity provider verified.
export const GET = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const flow = parseSsoFlow(parseCookies(request)[SSO_COOKIE]);
  if (!flow || url.searchParams.get('state') !== flow.state) return failure('state');
  if (url.searchParams.has('error')) return failure('denied');
  const sso = await loadReadySso(env.DB);
  if (!sso) return failure('config');
  const code = url.searchParams.get('code');
  if (!code) return failure('token');

  const verified = await verifiedEmail(sso, code, flow, `${url.origin}/api/auth/sso/callback`);
  if (typeof verified === 'string') return failure(verified);
  const dbUser = await env.DB.prepare(
    "SELECT id, name, email, status FROM users WHERE LOWER(email) = ? AND status IN ('active', 'invited') AND import_staging = 0"
  )
    .bind(verified.email)
    .first<Pick<UserRow, 'id' | 'name' | 'email' | 'status'>>();
  if (!dbUser) return failure('account');
  if (dbUser.status === 'invited') {
    // An admin invited this address and the identity provider has verified it, so the first sign-in accepts the invite.
    await env.DB.prepare(
      "UPDATE users SET status = 'active', invite_token_hash = NULL, invite_expires_at = NULL, updated_at = ? WHERE id = ? AND status = 'invited' AND import_staging = 0"
    )
      .bind(nowSql(), dbUser.id)
      .run();
  }

  const session = await createSession(env.DB, dbUser.id, 'sso');
  await recordAuditLog(env.DB, {
    user: dbUser,
    action: 'SSOでログイン',
    category: 'auth',
    target: sso.sso_provider_name || 'SSO',
    request,
  });
  const headers = new Headers({ Location: '/' });
  headers.append('Set-Cookie', session.cookie);
  headers.append('Set-Cookie', CLEAR_SSO_COOKIE);
  return new Response(null, { status: 302, headers });
});
