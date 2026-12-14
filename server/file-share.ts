import { and, count, desc, eq, sql } from 'drizzle-orm';
import { sha256Hex } from './auth.ts';
import { error, parseCookies } from './http.ts';
import { orm } from './orm.ts';
import { featureDisabled, isGuestRole } from './projects.ts';
import type { ProjectGuard } from './projects.ts';
import { clientRateKey, consumeRateLimit, isRateLimited, rateLimitError } from './rate-limit.ts';
import { attachments, fileShareLinkItems, fileShareLinks, projects, users } from './schema.ts';
import { decodeShareToken } from './share.ts';
import { constantTimeEqual } from './totp.ts';
import type { FileShareLinkRow } from './types.ts';

const UNLOCK_COOKIE = 'tasklog_fshare';
const UNLOCK_MAX_AGE_SEC = 12 * 60 * 60;
const MISS_LIMIT = 30;

export interface OpenFileShare {
  token: string;
  link: Pick<FileShareLinkRow, 'id' | 'project_id' | 'password_hash'>;
}

export const linkFiles = (link: OpenFileShare['link'], fileId?: number) =>
  and(
    eq(fileShareLinkItems.link_id, link.id),
    eq(attachments.project_id, link.project_id),
    eq(attachments.is_shared_file, 1),
    eq(attachments.is_folder, 0),
    fileId === undefined ? undefined : eq(attachments.id, fileId)
  );

export function shareManagersOnly(guard: ProjectGuard): ProjectGuard {
  if (guard.denied) return guard;
  const refused =
    featureDisabled(guard.project, 'files') ??
    (isGuestRole(guard.user, guard.role) ? error('ゲストユーザーはファイルの共有リンクを管理できません', 403, 'FORBIDDEN') : null);
  return refused ? { denied: refused, user: null, project: null, role: null } : guard;
}

export async function listFileShares(db: D1Database, projectId: number, linkId: number | null = null) {
  const results = await orm(db)
    .select({
      id: fileShareLinks.id,
      has_password: sql<number>`${fileShareLinks.password_hash} IS NOT NULL`,
      file_count: count(attachments.id),
      filenames: sql<string>`json_group_array(${attachments.filename}) FILTER (WHERE ${attachments.id} IS NOT NULL)`,
      created_by_name: users.name,
      created_at: fileShareLinks.created_at,
    })
    .from(fileShareLinks)
    .leftJoin(users, eq(users.id, fileShareLinks.created_by))
    .leftJoin(fileShareLinkItems, eq(fileShareLinkItems.link_id, fileShareLinks.id))
    .leftJoin(attachments, eq(attachments.id, fileShareLinkItems.attachment_id))
    // D1 binds NaN and Infinity as NULL, so the null check stays in the statement rather than in JavaScript.
    .where(and(eq(fileShareLinks.project_id, projectId), sql`(${linkId} IS NULL OR ${fileShareLinks.id} = ${linkId})`))
    .groupBy(fileShareLinks.id)
    .orderBy(desc(fileShareLinks.id));
  return results.map((row) => ({ ...row, has_password: row.has_password === 1, filenames: JSON.parse(row.filenames) as string[] }));
}

/**
 * The link of a public request, behind the per-IP guards of the issue share page: a cap on tokens that open nothing
 * and a request budget. A project that stopped sharing files answers like a deleted link.
 */
export async function openFileShare(
  db: D1Database,
  request: Request,
  rawToken: string
): Promise<{ refused: Response; open: null } | { refused: null; open: OpenFileShare }> {
  const ip = clientRateKey(request);
  const missKey = `fshare:miss:${ip}`;
  const missed = await isRateLimited(db, missKey, MISS_LIMIT);
  if (!missed.allowed) return { refused: rateLimitError(missed.retryAfterSec), open: null };
  const read = await consumeRateLimit(db, { key: `fshare:read:${ip}`, limit: 120, windowSec: 60 });
  if (!read.allowed) return { refused: rateLimitError(read.retryAfterSec), open: null };

  const token = decodeShareToken(rawToken);
  const link = token
    ? await orm(db)
        .select({ id: fileShareLinks.id, project_id: fileShareLinks.project_id, password_hash: fileShareLinks.password_hash })
        .from(fileShareLinks)
        .innerJoin(projects, eq(projects.id, fileShareLinks.project_id))
        .where(and(eq(fileShareLinks.token_hash, await sha256Hex(token)), eq(projects.files_enabled, 1)))
        .get()
    : null;
  if (token && link) return { refused: null, open: { token, link } };
  const miss = await consumeRateLimit(db, { key: missKey, limit: MISS_LIMIT, windowSec: 900 });
  if (!miss.allowed) return { refused: rateLimitError(miss.retryAfterSec), open: null };
  return { refused: error('共有リンクが見つからないか、削除されています', 404, 'SHARE_NOT_FOUND'), open: null };
}

// Only the server knows the salted password hash, so no one else can compute the value. The issue time is part of it,
// so a copied cookie stops working when the browser would have dropped it.
const unlockHash = ({ token, link }: OpenFileShare, issuedSec: string) => sha256Hex(`${token}:${link.password_hash}:${issuedSec}`);

export async function isUnlocked(request: Request, open: OpenFileShare): Promise<boolean> {
  if (open.link.password_hash === null) return true;
  const [issuedSec = '', hash = ''] = (parseCookies(request)[UNLOCK_COOKIE] ?? '').split('.');
  const age = Date.now() / 1000 - Number(issuedSec);
  // The next request may reach a Worker whose clock runs a little behind the one that issued the cookie.
  return age > -60 && age < UNLOCK_MAX_AGE_SEC && constantTimeEqual(hash, await unlockHash(open, issuedSec));
}

export async function unlockCookie(open: OpenFileShare): Promise<string> {
  const issuedSec = String(Math.floor(Date.now() / 1000));
  return `${UNLOCK_COOKIE}=${issuedSec}.${await unlockHash(open, issuedSec)}; HttpOnly; SameSite=Strict; Path=/api/share/files/${open.token}; Max-Age=${UNLOCK_MAX_AGE_SEC}`;
}
