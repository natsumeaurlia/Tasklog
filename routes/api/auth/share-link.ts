import { defineHandler } from 'void';
import { sha256Hex } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { linkCookie } from '#server/project-share.ts';
import { projectRole } from '#server/projects.ts';
import { clientRateKey, consumeRateLimit, isRateLimited, rateLimitError } from '#server/rate-limit.ts';
import { hasAuthHeaderWithoutSession } from '#server/security.ts';
import { decodeShareToken, sharePasswordRefusal } from '#server/share.ts';
import type { ProjectShareLinkRow } from '#server/types.ts';

const MISS_LIMIT = 30;

// The token travels in the body, so it reaches no URL, access log or Referer.
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  // A key lifts the CSRF check, and opening a link needs none, so a keyed request could plant a link session.
  if (hasAuthHeaderWithoutSession(request) || c.req.query('apiKey'))
    return error('共有リンクはAPIキーを付けずに開いてください', 400, 'INVALID_INPUT');
  const missKey = `pshare:miss:${clientRateKey(request)}`;
  const missed = await isRateLimited(env.DB, missKey, MISS_LIMIT);
  if (!missed.allowed) return rateLimitError(missed.retryAfterSec);
  const { token: rawToken, password } = { ...(await parseBody(request)) };
  const token = decodeShareToken(String(rawToken ?? ''));
  const link = token
    ? await env.DB.prepare(
        `SELECT l.id, l.project_id, l.password_hash, p.project_key FROM project_share_links l
           JOIN projects p ON p.id = l.project_id WHERE l.token_hash = ?`
      )
        .bind(await sha256Hex(token))
        .first<Pick<ProjectShareLinkRow, 'id' | 'project_id' | 'password_hash'> & { project_key: string }>()
    : null;
  if (!token || !link) {
    const miss = await consumeRateLimit(env.DB, { key: missKey, limit: MISS_LIMIT, windowSec: 900 });
    if (!miss.allowed) return rateLimitError(miss.retryAfterSec);
    return error('共有リンクが見つからないか、削除されています', 404, 'SHARE_NOT_FOUND');
  }
  // A session answers every request before the link cookie, so a signed-in visitor opens the project as themselves or not at all.
  const user = c.get('currentUser');
  if (user) {
    if (await projectRole(env.DB, user, link.project_id)) return json({ project_key: link.project_key });
    const message = 'ログイン中のアカウントはこのプロジェクトに参加していません。ログアウトすると、共有リンクとして開けます。';
    return error(message, 409, 'SIGNED_IN');
  }
  if (link.password_hash !== null) {
    if (password === undefined) return error('パスワードを入力してください', 401, 'PASSWORD_REQUIRED');
    const refused = await sharePasswordRefusal(env.DB, request, `pshare:pw:${link.id}`, link.password_hash, password);
    if (refused) return refused;
  }
  return json({ project_key: link.project_key }, 200, { 'Set-Cookie': await linkCookie(token, link.password_hash) });
});
