import { eq } from 'drizzle-orm';
import { decodeBase64Url, encodeBase64Url } from 'hono/utils/encode';
import { orm } from './orm.ts';
import { orgSettings } from './schema.ts';
import type { OrgSettingsRow } from './types.ts';

export type SsoSettings = Pick<
  OrgSettingsRow,
  | 'sso_enabled'
  | 'sso_provider_name'
  | 'sso_issuer'
  | 'sso_login_url'
  | 'sso_token_url'
  | 'sso_userinfo_url'
  | 'sso_client_id'
  | 'sso_client_secret'
>;

type SsoReadiness = Pick<OrgSettingsRow, 'sso_enabled' | 'sso_issuer' | 'sso_login_url' | 'sso_token_url' | 'sso_client_id'>;
type CompleteSso = { sso_issuer: string; sso_login_url: string; sso_token_url: string; sso_client_id: string };

/** Settings with everything OpenID Connect sign-in needs. */
export type ReadySso = SsoSettings & CompleteSso;

/**
 * Whether SSO is switched on and has everything sign-in needs. The login button, the callback and the
 * enforcement of SSO all use this one rule, so a space never refuses passwords while offering no SSO button.
 */
export function ssoReady<T extends SsoReadiness>(org: T | null | undefined): org is T & CompleteSso {
  return !!org?.sso_enabled && !!org.sso_issuer && !!org.sso_login_url && !!org.sso_token_url && !!org.sso_client_id;
}

/** The SSO settings when SSO is switched on and complete, otherwise null. */
export async function loadReadySso(db: D1Database): Promise<ReadySso | null> {
  const org = await orm(db)
    .select({
      sso_enabled: orgSettings.sso_enabled,
      sso_provider_name: orgSettings.sso_provider_name,
      sso_issuer: orgSettings.sso_issuer,
      sso_login_url: orgSettings.sso_login_url,
      sso_token_url: orgSettings.sso_token_url,
      sso_userinfo_url: orgSettings.sso_userinfo_url,
      sso_client_id: orgSettings.sso_client_id,
      sso_client_secret: orgSettings.sso_client_secret,
    })
    .from(orgSettings)
    .where(eq(orgSettings.id, 1))
    .get();
  return ssoReady(org) ? org : null;
}

/** The state, nonce and PKCE verifier one sign-in carries from the login redirect to the callback. */
export interface SsoFlow {
  state: string;
  nonce: string;
  verifier: string;
}

export const SSO_COOKIE = 'tasklog_sso_state';
const COOKIE_ATTRIBUTES = 'Path=/api/auth/sso; HttpOnly; SameSite=Lax';

export function ssoFlowCookie(flow: SsoFlow): string {
  return `${SSO_COOKIE}=${flow.state}.${flow.nonce}.${flow.verifier}; ${COOKIE_ATTRIBUTES}; Max-Age=600`;
}

export const CLEAR_SSO_COOKIE = `${SSO_COOKIE}=; ${COOKIE_ATTRIBUTES}; Max-Age=0`;

export function parseSsoFlow(cookie: string | undefined): SsoFlow | null {
  const [state, nonce, verifier, ...rest] = (cookie || '').split('.');
  if (rest.length > 0 || ![state, nonce, verifier].every((part) => /^[0-9a-f]{32,}$/.test(part))) return null;
  return { state, nonce, verifier };
}

/** RFC 7636 S256 code challenge for a PKCE verifier. */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return encodeBase64Url(digest).replace(/=+$/, '');
}

/** The claims of a JWT, read without checking its signature. */
export function jwtClaims(jwt: unknown): Record<string, unknown> | null {
  const payload = typeof jwt === 'string' ? jwt.split('.')[1] : undefined;
  if (!payload) return null;
  try {
    const claims: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload)));
    return claims !== null && typeof claims === 'object' ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const CLOCK_SKEW_SECONDS = 60;

/**
 * Validates an ID token received straight from the token endpoint (OpenID Connect Core 3.1.3.7).
 * That response comes over the back channel the client authenticated, so, as 3.1.3.7 item 6 allows,
 * TLS stands in for the signature check; issuer, audience, expiry and nonce are checked here.
 */
export function validIdTokenClaims(
  claims: Record<string, unknown> | null,
  sso: ReadySso,
  nonce: string
): claims is Record<string, unknown> {
  if (!claims) return false;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const now = Date.now() / 1000;
  return (
    claims.iss === sso.sso_issuer &&
    audiences.includes(sso.sso_client_id) &&
    (claims.azp === undefined || claims.azp === sso.sso_client_id) &&
    typeof claims.exp === 'number' &&
    claims.exp + CLOCK_SKEW_SECONDS > now &&
    typeof claims.sub === 'string' &&
    claims.sub !== '' &&
    claims.nonce === nonce
  );
}
