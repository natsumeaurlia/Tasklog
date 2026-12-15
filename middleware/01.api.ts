import { defineMiddleware } from 'void';
import { captureAuditBody, recordApiAudit } from '#server/audit-registry.ts';
import { resolveRequestGate } from '#server/auth.ts';
import { metadata } from '#server/connector/oauth.ts';
import { apiNotFound } from '#server/context.ts';
import { error } from '#server/http.ts';
import { linkAnswer, linkGuest } from '#server/project-share.ts';
import { applyEdgeSecurity } from '#server/security.ts';

/** Over https every cookie the API sets is Secure, so a browser never sends a session or sign-in state over plain http. */
function withSecureCookies(url: URL, response: Response): Response {
  const cookies = response.headers.getSetCookie();
  if (url.protocol !== 'https:' || cookies.length === 0) return response;
  const headers = new Headers(response.headers);
  headers.delete('Set-Cookie');
  for (const cookie of cookies) headers.append('Set-Cookie', /;\s*secure\b/i.test(cookie) ? cookie : `${cookie}; Secure`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const MFA_SETUP_ALLOWED = /^\/api\/(auth\/|bootstrap$|share\/|users\/me\/mfa(\/|$))/;

function internalError(err: unknown): Response {
  console.error('Tasklog API error:', err);
  return error('サーバー内部でエラーが発生しました', 500, 'INTERNAL_ERROR');
}

export default defineMiddleware(async (c, next) => {
  return applyEdgeSecurity(c, async () => {
    const request = c.req.raw;
    const url = new URL(request.url);
    // The router matches the decoded path, so `/%61pi/...` is an API route too and must pass this gate.
    const path = c.req.path;
    if (request.method === 'GET' && path.startsWith('/.well-known/')) {
      const discovery = metadata(c.env, url);
      if (discovery) return discovery;
    }
    if (!path.startsWith('/api/')) return next();
    const auditBody = captureAuditBody(c);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    if (path !== '/api/health') {
      try {
        // Enforce Organization IP Access Restriction (exempting GitHub inbound webhooks), auth, and forced-MFA gate in 1 D1 call.
        const gate = await resolveRequestGate(request, c.env, { checkIp: path !== '/api/webhooks/github' });
        if (!gate.ipCheck.allowed) {
          return error(`接続元IPアドレス (${gate.ipCheck.clientIp}) は組織のアクセス制限により許可されていません`, 403, 'IP_NOT_ALLOWED');
        }
        const user = gate.user ?? (await linkGuest(c));
        if (user instanceof Response) return user;
        c.set('currentUser', user);
        c.set('mfaSetupRequired', gate.mfaSetupRequired);
        // A password session without the two-step verification the organization requires reaches only sign-in and enrolment.
        if (gate.user && !MFA_SETUP_ALLOWED.test(path) && gate.mfaSetupRequired) {
          return error('組織の設定により、2段階認証の設定が必要です。', 403, 'MFA_SETUP_REQUIRED');
        }
      } catch (err) {
        return internalError(err);
      }

      // The router answers HEAD from GET handlers and serves the SPA for a bare `/api/`;
      // the API itself defines neither, so both get the same 404 as any unknown endpoint.
      if (request.method === 'HEAD' || path === '/api/') {
        return apiNotFound(c);
      }
    }

    await next();

    await recordApiAudit(c, auditBody);

    // A handler that throws surfaces here as `c.error` with a plain-text 500 already in `c.res`.
    const response = c.error ? internalError(c.error) : c.res;
    c.res = undefined;
    c.res = withSecureCookies(url, await linkAnswer(c, response));
  });
});
