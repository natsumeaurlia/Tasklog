import { type TokensList, lexer, walkTokens } from 'marked';
import type { CloudContext } from 'void';
import { sha256Hex } from './auth.ts';
import { parseCookies, safeJsonParse } from './http.ts';
import { visibleCommentsSql } from './issues.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from './rate-limit.ts';
import { SHARE_COOKIE_MAX_AGE_SEC, decodeShareToken, issueShareProof, verifyShareProof } from './share.ts';
import type { AttachmentRow, AuthUser, ProjectShareLinkRow } from './types.ts';

const COOKIE = 'tasklog_pshare';

// Unlisted routes treat a link cookie as anonymous; project-share.test.ts sweeps every route to enforce this.
export const LINK_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/bootstrap',
  'GET /api/projects/:key',
  'GET /api/projects/:key/home',
  'GET /api/projects/:key/issues',
  'GET /api/issues/:key',
  'GET /api/gantt',
  'GET /api/projects/:key/wikis',
  'GET /api/projects/:key/wikis/:wiki{.+}',
  'GET /api/projects/:key/documents',
  'GET /api/projects/:key/documents/:id',
  'GET /api/projects/:key/files',
  'GET /api/attachments/:id/download',
  'GET /api/share/project/diagram-crops/:cropId',
]);

export const CLEAR_LINK_COOKIE = `${COOKIE}=; Path=/api; Max-Age=0`;

export async function linkCookie(token: string, passwordHash: string | null): Promise<string> {
  return `${COOKIE}=${token}.${await issueShareProof(token, passwordHash)}; HttpOnly; SameSite=Lax; Path=/api; Max-Age=${SHARE_COOKIE_MAX_AGE_SEC}`;
}

export async function linkGuest(c: CloudContext): Promise<AuthUser | Response | null> {
  const request = c.req.raw;
  const route = c.req.matchedRoutes.find((r) => r.method === request.method);
  if (!LINK_ROUTES.has(`${request.method} ${route?.path}`)) return null;
  // A request that names a key is answered by that key or by nobody, not by a link cookie sent with it.
  if (request.headers.has('X-API-Key') || request.headers.has('Authorization') || c.req.query('apiKey')) return null;
  const [rawToken = '', issuedSec = '', hash = ''] = (parseCookies(request)[COOKIE] ?? '').split('.');
  const token = decodeShareToken(rawToken);
  if (!token) return null;
  const row = await c.env.DB.prepare(
    `SELECT l.id, l.project_id, l.password_hash, l.created_at, p.project_key
       FROM project_share_links l JOIN projects p ON p.id = l.project_id WHERE l.token_hash = ?`
  )
    .bind(await sha256Hex(token))
    .first<Omit<ProjectShareLinkRow, 'token_hash' | 'created_by'> & { project_key: string }>();
  if (!row || !(await verifyShareProof(token, row.password_hash, issuedSec, hash))) return null;
  const used = await consumeRateLimit(c.env.DB, { key: `pshare:read:${clientRateKey(request)}`, limit: 600, windowSec: 60 });
  if (!used.allowed) return rateLimitError(used.retryAfterSec);
  const { id, project_id, project_key, created_at } = row;
  // Id 0 is no user, so whatever is looked up by the reader's id finds nothing.
  const reader = { id: 0, user_id: '', email: '', name: '共有リンク', avatar_color: '#495057', avatar_url: null, created_at };
  return { ...reader, role: 'guest', link: { id, project_id, project_key } };
}

/**
 * Ids of the files that a link or picture in the Markdown of `texts` addresses on this site, `origin`. The same path
 * on another host, in a query, in code or in plain text is not one, and neither is an address written as HTML.
 */
export function citedFiles(origin: string, ...texts: (string | null | undefined)[]): Set<number> {
  const ids = new Set<number>();
  for (const text of texts) {
    // Few texts hold the path, and reading the Markdown of the others would cost the most.
    if (!text?.includes('/api/attachments/')) continue;
    let tokens: TokensList;
    try {
      tokens = lexer(text);
    } catch (err) {
      // Quotes nested deeper than the lexer can follow overflow its stack. Such a text cites nothing.
      if (!(err instanceof RangeError)) throw err;
      continue;
    }
    // The callback is not async, so the list of what it returned holds nothing to wait for.
    void walkTokens(tokens, (token) => {
      if (token.type !== 'link' && token.type !== 'image') return;
      const url = URL.canParse(token.href, origin) ? new URL(token.href, origin) : null;
      const id = url?.origin === origin && /^\/api\/attachments\/([1-9]\d*)\/download$/.exec(url.pathname)?.[1];
      if (id) ids.add(Number(id));
    });
  }
  return ids;
}

const siteOf = (c: CloudContext) => new URL(c.req.url).origin;

// The line inbound mail puts ahead of the text it files (`server/inbound-email.ts`) holds its sender's address,
// and a copy of that text that was cut short can end inside the address.
const MAIL_SENDER = /(送信元: |メール返信 \()[^\s@]+(?:@\S*|(?![\s\S]))/g;

function withoutSender(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  // A column of stored JSON is answered as text as well, where a line break is an escape and would not end the address.
  const stored: unknown = key.endsWith('_json') ? safeJsonParse(value, undefined) : undefined;
  if (stored !== undefined) return JSON.stringify(stored, withoutSender);
  return value.replace(MAIL_SENDER, (_line, lead: string) => (lead === '送信元: ' ? '' : 'メール返信:'));
}

/** The answer for a link: the same one, without the address of whoever mailed an issue or a comment in. */
export async function linkAnswer(c: CloudContext, response: Response): Promise<Response> {
  if (!c.get('currentUser')?.link || !response.headers.get('Content-Type')?.startsWith('application/json')) return response;
  return new Response(JSON.stringify(JSON.parse(await response.text(), withoutSender)), response);
}

/**
 * The files of a page as the reader is listed them. Nothing stored tells a file added with an internal note
 * from the rest, so a link is listed those that `texts`, the text it is shown on the page, cite.
 */
export function listedFiles<T extends { id: number }>(c: CloudContext, files: T[], ...texts: (string | null | undefined)[]): T[] {
  if (!c.get('currentUser')?.link) return files;
  const cited = citedFiles(siteOf(c), ...texts);
  return files.filter((file) => cited.has(file.id));
}

/** Whether the reader is served the file. A link is served a shared file, and one its own issue, wiki page or, belonging to neither, a document cites. */
export async function servesFile(c: CloudContext, att: AttachmentRow): Promise<boolean> {
  const user = c.get('currentUser');
  if (!user?.link || att.is_shared_file) return true;
  const [shown, owner] = att.issue_id
    ? [
        `SELECT description AS text FROM issues WHERE id = ?1
         UNION ALL SELECT cm.content FROM issue_comments cm WHERE cm.issue_id = ?1 ${visibleCommentsSql(user, 'guest')}`,
        att.issue_id,
      ]
    : att.wiki_id
      ? [
          `SELECT w.content AS text FROM wikis w JOIN projects p ON p.id = w.project_id
            WHERE w.id = ?1 AND w.is_internal = 0 AND p.wiki_enabled = 1`,
          att.wiki_id,
        ]
      : ['SELECT content AS text FROM documents WHERE project_id = ?1', att.project_id];
  const { results } = await c.env.DB.prepare(`SELECT text FROM (${shown}) WHERE text LIKE ?2`)
    .bind(owner, `%/api/attachments/${att.id}/download%`)
    .all<{ text: string }>();
  return citedFiles(siteOf(c), ...results.map((row) => row.text)).has(att.id);
}
