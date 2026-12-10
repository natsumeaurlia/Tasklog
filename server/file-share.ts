import { sha256Hex } from './auth.ts';
import { error, parseCookies } from './http.ts';
import { featureDisabled, isGuestRole } from './projects.ts';
import type { ProjectGuard } from './projects.ts';
import { clientRateKey, consumeRateLimit, isRateLimited, rateLimitError } from './rate-limit.ts';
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

/** The files of a link that are still shared files of its project, bound as `(linkId, projectId)`. */
export const LINK_FILES = `FROM file_share_link_items it
  JOIN attachments a ON a.id = it.attachment_id
  WHERE it.link_id = ? AND a.project_id = ? AND a.is_shared_file = 1 AND a.is_folder = 0`;

export function shareManagersOnly(guard: ProjectGuard): ProjectGuard {
  if (guard.denied) return guard;
  const refused =
    featureDisabled(guard.project, 'files') ??
    (isGuestRole(guard.user, guard.role) ? error('ゲストユーザーはファイルの共有リンクを管理できません', 403, 'FORBIDDEN') : null);
  return refused ? { denied: refused, user: null, project: null, role: null } : guard;
}

export async function listFileShares(db: D1Database, projectId: number, linkId: number | null = null) {
  const { results } = await db
    .prepare(
      `SELECT l.id, l.password_hash IS NOT NULL AS has_password, COUNT(a.id) AS file_count,
              json_group_array(a.filename) FILTER (WHERE a.id IS NOT NULL) AS filenames, u.name AS created_by_name, l.created_at
         FROM file_share_links l
         LEFT JOIN users u ON u.id = l.created_by
         LEFT JOIN file_share_link_items it ON it.link_id = l.id
         LEFT JOIN attachments a ON a.id = it.attachment_id
        WHERE l.project_id = ? AND (? IS NULL OR l.id = ?)
        GROUP BY l.id
        ORDER BY l.id DESC`
    )
    .bind(projectId, linkId, linkId)
    .all<{ id: number; has_password: number; file_count: number; filenames: string; created_by_name: string | null; created_at: string }>();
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
    ? await db
        .prepare(
          `SELECT l.id, l.project_id, l.password_hash FROM file_share_links l
             JOIN projects p ON p.id = l.project_id
            WHERE l.token_hash = ? AND p.files_enabled = 1`
        )
        .bind(await sha256Hex(token))
        .first<OpenFileShare['link']>()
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
