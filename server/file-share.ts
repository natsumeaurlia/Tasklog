import { hashPassword, randomHex, sha256Hex, sqlTime, verifyPassword } from './auth.ts';
import { attachmentContentType, isShownInline, joinFolder, serveAttachment } from './files.ts';
import { error, json, nowSql, parseCookies, parseIsoInstant } from './http.ts';
import { featureDisabled, isGuestRole, parseBoolFlag } from './projects.ts';
import type { ProjectGuard } from './projects.ts';
import {
  clientRateKey,
  consumeRateLimit,
  evaluateRateLimitCheck,
  evaluateRateLimitConsume,
  prepareRateLimitCheck,
  prepareRateLimitConsume,
  rateLimitError,
} from './rate-limit.ts';
import type { RateLimitRow, RateLimitRule } from './rate-limit.ts';
import { decodeShareToken } from './share.ts';
import { constantTimeEqual } from './totp.ts';
import type { AttachmentRow, AuthUser, Env, FileShareLinkRow, RequestBody } from './types.ts';

const MAX_SELECTED = 50;
const MAX_FILES = 200;
const LABEL_MAX = 100;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const DEFAULT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

export type FileShareStatus = 'active' | 'disabled' | 'expired';

/** A share link as the management API shows it. Neither the token nor the password hash ever leaves the server. */
export interface FileShareLink {
  id: number;
  label: string;
  token_prefix: string;
  status: FileShareStatus;
  enabled: boolean;
  expires_at: string | null;
  has_password: boolean;
  allow_download: boolean;
  file_count: number;
  access_count: number;
  last_accessed_at: string | null;
  created_by: number | null;
  created_by_name: string;
  created_at: string;
  updated_at: string;
}

/** A link row with what the management list adds to it. */
export type FileShareLinkRecord = FileShareLinkRow & { created_by_name: string | null; file_count: number };

const LINK_SELECT = `SELECT l.*, u.name AS created_by_name,
        (SELECT COUNT(*) FROM file_share_link_items it WHERE it.link_id = l.id) AS file_count
   FROM file_share_links l
   LEFT JOIN users u ON u.id = l.created_by`;

/** A request the caller has to correct. The handler answers it with 400. */
class InvalidInput extends Error {}

/** Whether a parsed JSON body is one object. `parseBody` passes on whatever JSON came, `null` and arrays too. */
function isBodyObject(body: unknown): body is RequestBody {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

function bodyObject(body: unknown): RequestBody {
  if (!isBodyObject(body)) throw new InvalidInput('リクエスト本文は JSON オブジェクトで送ってください');
  return body;
}

function present(row: FileShareLinkRecord, now: string): FileShareLink {
  const expired = row.expires_at !== null && row.expires_at <= now;
  return {
    id: row.id,
    label: row.label,
    token_prefix: row.token_prefix,
    status: row.enabled !== 1 ? 'disabled' : expired ? 'expired' : 'active',
    enabled: row.enabled === 1,
    expires_at: row.expires_at,
    has_password: row.password_hash !== null,
    allow_download: row.allow_download === 1,
    file_count: row.file_count,
    access_count: row.access_count,
    last_accessed_at: row.last_accessed_at,
    created_by: row.created_by,
    created_by_name: row.created_by_name ?? '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** `requireProject`, narrowed to those who manage file share links: the project shares files and the caller is not a guest. */
export function shareManagersOnly(guard: ProjectGuard): ProjectGuard {
  if (guard.denied) return guard;
  const refused =
    featureDisabled(guard.project, 'files') ??
    (isGuestRole(guard.user, guard.role) ? error('ゲストユーザーはファイルの共有リンクを管理できません', 403, 'FORBIDDEN') : null);
  return refused ? { denied: refused, user: null, project: null, role: null } : guard;
}

function parseLabel(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new InvalidInput('ラベルは文字列で入力してください');
  const label = raw.trim();
  if (label.length > LABEL_MAX) throw new InvalidInput(`ラベルは${LABEL_MAX}文字以内で入力してください`);
  return label;
}

/** An expiry as stored: null for none, otherwise a future instant in UTC. */
function parseExpiry(raw: unknown): string | null {
  if (raw === null) return null;
  const ms = typeof raw === 'string' ? parseIsoInstant(raw) : null;
  if (ms === null) {
    throw new InvalidInput('有効期限はタイムゾーン付きのISO 8601形式の日時で指定してください（例: 2027-03-31T23:59:59+09:00）');
  }
  // Stored to the second, and in force while that second is after the current one, as the public routes compare it.
  if (Math.floor(ms / 1000) <= Math.floor(Date.now() / 1000)) throw new InvalidInput('有効期限には現在より後の日時を指定してください');
  return sqlTime(ms);
}

async function hashLinkPassword(raw: unknown): Promise<string> {
  if (typeof raw !== 'string' || raw.length < PASSWORD_MIN || raw.length > PASSWORD_MAX) {
    throw new InvalidInput(`パスワードは${PASSWORD_MIN}〜${PASSWORD_MAX}文字で入力してください`);
  }
  return hashPassword(raw);
}

/** The selected IDs without repeats, in the order given. */
function parseAttachmentIds(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new InvalidInput('共有するファイルを選択してください');
  if (raw.length > MAX_SELECTED) throw new InvalidInput(`一度に選択できるのは${MAX_SELECTED}件までです`);
  if (!raw.every((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) {
    throw new InvalidInput('attachment_ids にはファイルの ID を整数で指定してください');
  }
  return [...new Set(raw)];
}

interface ShareItem {
  attachment_id: number;
  filename: string;
  display_dir: string;
}

type PickedRow = Pick<AttachmentRow, 'id' | 'filename' | 'folder_path' | 'is_folder'>;
/** A file below the folder path at index `slot` of the paths asked for. */
type FolderFileRow = Pick<AttachmentRow, 'id' | 'filename'> & { slot: number; folder_path: string };

const READ_PICKED = `SELECT id, filename, folder_path, is_folder FROM attachments
  WHERE project_id = ? AND is_shared_file = 1 AND id IN (SELECT value FROM json_each(?))`;

/**
 * The files in and below each folder path of a JSON array, `slot` being the path's index. Each path reads at most
 * `?` files from the folder itself and as many from below it, both straight off `idx_attachments_shared_files`,
 * so a large folder, or one holding many folders, costs no more than the limit. The read names the index and states
 * its `folder_path IS NOT NULL`. No other query of attachments states all three of its terms, so no other plan
 * picks the index up.
 * `CROSS JOIN` keeps SQLite from reading every attachment against each path. Only the rows the limits let through
 * are sorted, in the database's byte order, as the link's list sorts them.
 */
const READ_FOLDER_FILES = `SELECT j.key AS slot, c.id, c.filename, c.folder_path
  FROM json_each(?) j
  CROSS JOIN attachments c ON c.id IN (
    SELECT id FROM (SELECT id FROM attachments INDEXED BY idx_attachments_shared_files
                     WHERE project_id = ? AND is_shared_file = 1 AND is_folder = 0 AND folder_path IS NOT NULL
                       AND folder_path = j.value LIMIT ?)
    UNION ALL
    SELECT id FROM (SELECT id FROM attachments INDEXED BY idx_attachments_shared_files
                     WHERE project_id = ? AND is_shared_file = 1 AND is_folder = 0 AND folder_path IS NOT NULL
                       AND folder_path >= j.value || '/' AND folder_path < j.value || '0' LIMIT ?))
  ORDER BY slot, c.folder_path, c.filename, c.id`;

const EXPAND_ATTEMPTS = 3;

/** Whether the selection read again holds the same folders, each where it was. A selected file may have changed. */
function sameFolders(folders: PickedRow[], now: PickedRow[]): boolean {
  const byId = new Map(now.map((row) => [row.id, row]));
  return (
    now.filter((row) => row.is_folder).length === folders.length &&
    folders.every((row) => {
      const again = byId.get(row.id);
      return again?.is_folder === row.is_folder && again.filename === row.filename && again.folder_path === row.folder_path;
    })
  );
}

/**
 * The files the selection shares. A folder brings every file below it as it is now, each with its path
 * below the folder's parent, so the public page never shows where the folder itself lives.
 * A file selected twice keeps the first place it appears.
 *
 * A folder's path is worked out with `joinFolder`, as the file screen does, so a parent saved as `/親/` or no path
 * at all still finds the files shown in it. The files are read in one batch with the selected rows read again, and
 * a selected folder renamed or moved since the first read starts the reading over, so a folder can never bring the
 * files of another that took its place. A selected file is taken as read again. Null when the folders keep changing.
 */
async function expandSelection(db: D1Database, projectId: number, ids: number[]): Promise<ShareItem[] | null> {
  const selection = JSON.stringify(ids);
  const readPicked = () => db.prepare(READ_PICKED).bind(projectId, selection);
  let picked = (await readPicked().all<PickedRow>()).results;
  if (picked.length !== ids.length) throw new InvalidInput('共有できないファイルが含まれています');

  for (let attempt = 0; attempt < EXPAND_ATTEMPTS; attempt++) {
    const folders = picked.filter((row) => row.is_folder);
    if (folders.length === 0) return shareItems(ids, picked, new Map());
    const paths = folders.map((row) => joinFolder(row.folder_path, row.filename));
    const [again, contents] = await db.batch([
      readPicked(),
      db.prepare(READ_FOLDER_FILES).bind(JSON.stringify(paths), projectId, MAX_FILES + 1, projectId, MAX_FILES + 1),
    ]);
    const now = again.results as PickedRow[];
    if (now.length !== ids.length) throw new InvalidInput('共有できないファイルが含まれています');
    if (!sameFolders(folders, now)) {
      picked = now;
      continue;
    }
    const files = new Map(folders.map((row, slot) => [row.id, { path: paths[slot], files: [] as FolderFileRow[] }]));
    const slots = [...files.values()];
    for (const file of contents.results as FolderFileRow[]) slots[file.slot].files.push(file);
    return shareItems(ids, now, files);
  }
  return null;
}

function shareItems(ids: number[], picked: PickedRow[], folders: Map<number, { path: string; files: FolderFileRow[] }>): ShareItem[] {
  const byId = new Map(picked.map((row) => [row.id, row]));
  const items = new Map<number, ShareItem>();
  const addItem = (item: ShareItem) => {
    if (items.has(item.attachment_id)) return;
    if (items.size >= MAX_FILES) throw new InvalidInput(`共有できるファイルは${MAX_FILES}件までです`);
    items.set(item.attachment_id, item);
  };
  for (const id of ids) {
    const row = byId.get(id)!;
    const folder = folders.get(id);
    if (!folder) {
      addItem({ attachment_id: row.id, filename: row.filename, display_dir: '' });
      continue;
    }
    for (const file of folder.files) {
      addItem({
        attachment_id: file.id,
        filename: file.filename,
        display_dir: `${row.filename}${file.folder_path.slice(folder.path.length)}`,
      });
    }
  }
  return [...items.values()];
}

function defaultLabel(items: ShareItem[]): string {
  const first = items[0].filename;
  return (items.length > 1 ? `${first} ほか ${items.length - 1} 件` : first).slice(0, LABEL_MAX);
}

function shareLocation(origin: string, token: string) {
  const sharePath = `#/share/files/${token}`;
  return { token, share_path: sharePath, share_url: `${origin}/${sharePath}` };
}

async function newToken(): Promise<{ token: string; tokenHash: string; tokenPrefix: string }> {
  const token = randomHex(24);
  return { token, tokenHash: await sha256Hex(token), tokenPrefix: token.slice(0, 6) };
}

/** Runs `work`, answering 400 with the message of an `InvalidInput` it throws. */
async function answeringInvalidInput(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof InvalidInput) return error(err.message, 400, 'INVALID_INPUT');
    throw err;
  }
}

const LINK_NOT_FOUND_MESSAGE = '共有リンクが見つかりません';

function linkNotFound(): Response {
  return error(LINK_NOT_FOUND_MESSAGE, 404, 'NOT_FOUND');
}

/** The project's share links, newest first. */
export async function listFileShareLinks(db: D1Database, projectId: number): Promise<Response> {
  const { results } = await db
    .prepare(`${LINK_SELECT} WHERE l.project_id = ? ORDER BY l.created_at DESC, l.id DESC`)
    .bind(projectId)
    .all<FileShareLinkRecord>();
  const now = nowSql();
  return json({ links: results.map((row) => present(row, now)) });
}

/** Issues a link to the selected files and folders, with the folders expanded to the files they hold now. */
export function createFileShareLink(
  db: D1Database,
  projectId: number,
  user: Pick<AuthUser, 'id' | 'name'>,
  rawBody: unknown,
  origin: string
): Promise<Response> {
  return answeringInvalidInput(async () => {
    const body = bodyObject(rawBody);
    const ids = parseAttachmentIds(body.attachment_ids);
    const label = parseLabel(body.label);
    const expiresAt = body.expires_at === undefined ? sqlTime(Date.now() + DEFAULT_LIFETIME_MS) : parseExpiry(body.expires_at);
    const passwordHash =
      body.password === undefined || body.password === null || body.password === '' ? null : await hashLinkPassword(body.password);
    const allowDownload = body.allow_download === undefined || parseBoolFlag(body.allow_download) ? 1 : 0;

    const items = await expandSelection(db, projectId, ids);
    if (!items)
      return error(
        '選択したフォルダの移動や名前の変更が続いているため、共有リンクを作成できませんでした。もう一度お試しください。',
        409,
        'CONFLICT'
      );
    if (items.length === 0) throw new InvalidInput('共有できるファイルがありません');

    const { token, tokenHash, tokenPrefix } = await newToken();
    const resolvedLabel = label || defaultLabel(items);
    const now = nowSql();
    const [inserted] = await db.batch<{ id: number }>([
      db
        .prepare(
          `INSERT INTO file_share_links
             (project_id, token_hash, token_prefix, label, password_hash, allow_download, enabled, expires_at, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
           RETURNING id`
        )
        .bind(projectId, tokenHash, tokenPrefix, resolvedLabel, passwordHash, allowDownload, expiresAt, user.id, now, now),
      db
        .prepare(
          `INSERT INTO file_share_link_items (link_id, attachment_id, display_dir)
           SELECT (SELECT id FROM file_share_links WHERE token_hash = ?), json_extract(value, '$.attachment_id'), json_extract(value, '$.display_dir')
             FROM json_each(?)`
        )
        .bind(tokenHash, JSON.stringify(items.map(({ attachment_id, display_dir }) => ({ attachment_id, display_dir })))),
    ]);
    const record: FileShareLinkRecord = {
      id: inserted.results[0].id,
      project_id: projectId,
      token_hash: tokenHash,
      token_prefix: tokenPrefix,
      label: resolvedLabel,
      password_hash: passwordHash,
      allow_download: allowDownload,
      enabled: 1,
      expires_at: expiresAt,
      access_count: 0,
      last_accessed_at: null,
      created_by: user.id,
      created_by_name: user.name,
      file_count: items.length,
      created_at: now,
      updated_at: now,
    };
    return json({ link: present(record, now), ...shareLocation(origin, token) }, 201);
  });
}

type LinkWithCreator = FileShareLinkRow & { created_by_name: string | null };

/** One link with the files it shares, those deleted since it was issued left out. */
export async function getFileShareLinkDetail(db: D1Database, projectId: number, id: number): Promise<Response> {
  const [linkRes, filesRes] = await db.batch([
    db
      .prepare(
        `SELECT l.*, u.name AS created_by_name
           FROM file_share_links l
           LEFT JOIN users u ON u.id = l.created_by
          WHERE l.id = ? AND l.project_id = ?`
      )
      .bind(id, projectId),
    db
      .prepare(
        `SELECT a.id, a.filename, a.size_bytes, a.content_type, it.display_dir
           FROM file_share_link_items it
           JOIN attachments a ON a.id = it.attachment_id
          WHERE it.link_id = ? AND a.project_id = ?
          ORDER BY it.display_dir, a.filename, a.id`
      )
      .bind(id, projectId),
  ]);
  const link = linkRes.results[0] as LinkWithCreator | undefined;
  if (!link) return linkNotFound();
  const files = filesRes.results;
  return json({ link: present({ ...link, file_count: files.length }, nowSql()), files });
}

/** The columns a PATCH may change, each with the value it stores. */
type LinkChange =
  | ['label', string]
  | ['expires_at', string | null]
  | ['password_hash', string | null]
  | ['allow_download' | 'enabled', 0 | 1]
  | ['token_hash' | 'token_prefix' | 'updated_at', string];

/**
 * Changes the settings given in the body and nothing else, so concurrent changes to other settings all stay.
 * A new password, or none, signs out every browser that unlocked the link; `regenerate` replaces the token,
 * so the old URL stops working. The set of files stays as it was issued.
 */
/** Changes a link. A change the caller has to correct is answered 400 only for a link that is there, 404 otherwise. */
export async function updateFileShareLink(
  db: D1Database,
  projectId: number,
  id: number,
  rawBody: unknown,
  origin: string
): Promise<Response> {
  const answer = await changeLink(db, projectId, id, rawBody, origin);
  if (answer.status !== 400) return answer;
  const there = await db.prepare('SELECT 1 FROM file_share_links WHERE id = ? AND project_id = ?').bind(id, projectId).first();
  return there ? answer : linkNotFound();
}

function changeLink(db: D1Database, projectId: number, id: number, rawBody: unknown, origin: string): Promise<Response> {
  return answeringInvalidInput(async () => {
    const body = bodyObject(rawBody);
    const changes: LinkChange[] = [];
    if (body.label !== undefined) changes.push(['label', parseLabel(body.label)]);
    if (body.expires_at !== undefined) changes.push(['expires_at', parseExpiry(body.expires_at)]);
    if (body.password !== undefined) {
      changes.push(['password_hash', body.password === null ? null : await hashLinkPassword(body.password)]);
    }
    if (body.allow_download !== undefined) changes.push(['allow_download', parseBoolFlag(body.allow_download) ? 1 : 0]);
    if (body.enabled !== undefined) changes.push(['enabled', parseBoolFlag(body.enabled) ? 1 : 0]);
    const fresh = parseBoolFlag(body.regenerate) ? await newToken() : null;
    if (fresh) changes.push(['token_hash', fresh.tokenHash], ['token_prefix', fresh.tokenPrefix]);
    const now = nowSql();
    changes.push(['updated_at', now]);

    const [, read] = await db.batch<FileShareLinkRecord>([
      db
        .prepare(`UPDATE file_share_links SET ${changes.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ? AND project_id = ?`)
        .bind(...changes.map(([, value]) => value), id, projectId),
      db.prepare(`${LINK_SELECT} WHERE l.id = ? AND l.project_id = ?`).bind(id, projectId),
    ]);
    const link = read.results[0] as FileShareLinkRecord | undefined;
    if (!link) return linkNotFound();
    return json({ link: present(link, now), ...(fresh ? shareLocation(origin, fresh.token) : {}) });
  });
}

export async function deleteFileShareLink(db: D1Database, projectId: number, id: number): Promise<Response> {
  const res = await db.prepare('DELETE FROM file_share_links WHERE id = ? AND project_id = ?').bind(id, projectId).run();
  if (res.meta.changes === 0) return linkNotFound();
  return json({ ok: true });
}

const UNLOCK_COOKIE = 'tasklog_fshare';
const UNLOCK_MAX_AGE_SEC = 12 * 60 * 60;
const MISS_LIMIT = 30;
const MISS_WINDOW_SEC = 900;
const PASSWORD_IP_LIMIT = 10;
const PASSWORD_LINK_LIMIT = 100;
const PASSWORD_WINDOW_MS = 900_000;

type OpenLinkRow = Pick<FileShareLinkRow, 'id' | 'project_id' | 'label' | 'password_hash' | 'allow_download' | 'expires_at'>;

/** A usable link and the token it was opened with. */
interface OpenLink {
  token: string;
  link: OpenLinkRow;
}

interface PublicFileRow {
  id: number;
  filename: string;
  size_bytes: number;
  content_type: string | null;
  display_dir: string;
  created_at: string;
}

const missKey = (ip: string) => `fshare:miss:${ip}`;

function shareNotFound(): Response {
  return error('共有リンクが見つからないか、無効・期限切れになっています', 404, 'SHARE_NOT_FOUND');
}

type OpenLinkWithItemRow = OpenLinkRow & {
  att_id: number | null;
  filename: string | null;
  content_type: string | null;
  size_bytes: number | null;
  r2_key: string | null;
};

const ACTIVE_LINK_WHERE = 'WHERE l.token_hash = ? AND l.enabled = 1 AND (l.expires_at IS NULL OR l.expires_at > ?) AND p.files_enabled = 1';

/**
 * Checks the per-IP miss guard, optional route rate limit and link lookup in one D1 `batch()`.
 * Refuses with 429 once a limit is exhausted, or 404 (recorded as a miss) when no usable link matches the token.
 */
async function openLinkWith<Row extends OpenLinkRow>(
  db: D1Database,
  ip: string,
  rawToken: string,
  {
    bucket,
    buildLookup,
    nowMs,
  }: {
    bucket: RateLimitRule | null;
    buildLookup: (tokenHash: string, nowStr: string) => D1PreparedStatement;
    nowMs: number;
  }
): Promise<{ refused: Response; open: null } | { refused: null; open: { token: string; link: Row } }> {
  const missBucketKey = missKey(ip);
  const nowStr = sqlTime(nowMs);
  const token = decodeShareToken(rawToken);
  const tokenHash = token ? await sha256Hex(token) : null;

  const stmts: D1PreparedStatement[] = [prepareRateLimitCheck(db, missBucketKey, nowMs)];
  const bucketIdx = bucket ? stmts.push(prepareRateLimitConsume(db, bucket, nowMs, { key: missBucketKey, limit: MISS_LIMIT })) - 1 : -1;
  const linkIdx = tokenHash ? stmts.push(buildLookup(tokenHash, nowStr)) - 1 : -1;

  const results = await db.batch(stmts);
  const missed = evaluateRateLimitCheck(results[0].results[0] as RateLimitRow | undefined, MISS_LIMIT, nowMs);
  if (!missed.allowed) return { refused: rateLimitError(missed.retryAfterSec), open: null };
  if (bucket && bucketIdx !== -1) {
    const used = evaluateRateLimitConsume(results[bucketIdx].results[0] as RateLimitRow | undefined, bucket, nowMs);
    if (!used.allowed) return { refused: rateLimitError(used.retryAfterSec), open: null };
  }
  const link = linkIdx !== -1 ? (results[linkIdx].results[0] as Row | undefined) : undefined;
  if (!token || !link) {
    await consumeRateLimit(db, { key: missBucketKey, limit: MISS_LIMIT, windowSec: MISS_WINDOW_SEC }, nowMs);
    return { refused: shareNotFound(), open: null };
  }
  return { refused: null, open: { token, link } };
}

/**
 * The value of the cookie that unlocks a link with a password. Only the server knows the salted password hash,
 * so no one else can compute it, and a new password, a removed one or a new token makes every issued cookie stale.
 */
function unlockValue({ token, link }: OpenLink): Promise<string> {
  return sha256Hex(`${token}:${link.password_hash}`);
}

async function isUnlocked(request: Request, open: OpenLink): Promise<boolean> {
  if (open.link.password_hash === null) return true;
  const presented = parseCookies(request)[UNLOCK_COOKIE] ?? '';
  return constantTimeEqual(presented, await unlockValue(open));
}

/** GET /api/share/files/:token: the shared files, or only `{ locked: true }` until the password is given. */
export async function handlePublicFileShareGet(
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  request: Request,
  rawToken: string
): Promise<Response> {
  const ip = clientRateKey(request);
  const nowMs = Date.now();
  const { refused, open } = await openLinkWith<OpenLinkRow>(env.DB, ip, rawToken, {
    bucket: { key: `fshare:read:${ip}`, limit: 120, windowSec: 60 },
    buildLookup: (tokenHash, nowStr) =>
      env.DB.prepare(
        `SELECT l.id, l.project_id, l.label, l.password_hash, l.allow_download, l.expires_at
             FROM file_share_links l
             JOIN projects p ON p.id = l.project_id
            ${ACTIVE_LINK_WHERE}`
      ).bind(tokenHash, nowStr),
    nowMs,
  });
  if (refused) return refused;
  if (!(await isUnlocked(request, open))) return json({ locked: true });

  const { results } = await env.DB.prepare(
    `SELECT a.id, a.filename, a.size_bytes, a.content_type, a.created_at, it.display_dir
         FROM file_share_link_items it
         JOIN attachments a ON a.id = it.attachment_id
        WHERE it.link_id = ? AND a.project_id = ? AND a.is_shared_file = 1 AND a.is_folder = 0
        ORDER BY it.display_dir, a.filename, a.id`
  )
    .bind(open.link.id, open.link.project_id)
    .all<PublicFileRow>();
  const files = results.map((file) => {
    const contentType = attachmentContentType(file.content_type, file.filename);
    return {
      id: file.id,
      filename: file.filename,
      size_bytes: file.size_bytes,
      content_type: contentType,
      display_dir: file.display_dir,
      previewable: isShownInline(contentType),
      created_at: file.created_at,
    };
  });
  ctx.waitUntil(
    env.DB.prepare('UPDATE file_share_links SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?')
      .bind(sqlTime(nowMs), open.link.id)
      .run()
      .catch((err: unknown) => console.error('File share access count update failed:', err))
  );
  return json({
    share: {
      label: open.link.label,
      allow_download: open.link.allow_download === 1,
      expires_at: open.link.expires_at,
      file_count: files.length,
      total_bytes: files.reduce((sum, file) => sum + file.size_bytes, 0),
    },
    files,
  });
}

function prepareAttemptPrune(db: D1Database, nowMs: number): D1PreparedStatement {
  return db.prepare('DELETE FROM file_share_unlock_attempts WHERE created_ms <= ?').bind(nowMs - PASSWORD_WINDOW_MS);
}

/** Removes the password attempts that no longer count. Called from the hourly cron, so they go when no one unlocks too. */
export async function pruneExpiredUnlockAttempts(db: D1Database, nowMs = Date.now()): Promise<number> {
  return (await prepareAttemptPrune(db, nowMs).run()).meta.changes;
}

/** 429 for an attempt the limits refused, to retry once the oldest attempt that fills a full count is 15 minutes old. */
async function refuseUnlock(db: D1Database, ip: string, linkId: number, nowMs: number): Promise<Response> {
  const counts = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM file_share_unlock_attempts WHERE ip = ? AND ip_forgiven = 0) AS ip_count,
              (SELECT MIN(created_ms) FROM file_share_unlock_attempts WHERE ip = ? AND ip_forgiven = 0) AS ip_oldest,
              (SELECT COUNT(*) FROM file_share_unlock_attempts WHERE link_id = ?) AS link_count,
              (SELECT MIN(created_ms) FROM file_share_unlock_attempts WHERE link_id = ?) AS link_oldest`
    )
    .bind(ip, ip, linkId, linkId)
    .first<{ ip_count: number; ip_oldest: number | null; link_count: number; link_oldest: number | null }>();
  const waitFor = (count: number, limit: number, oldest: number | null) =>
    count >= limit && oldest !== null ? oldest + PASSWORD_WINDOW_MS - nowMs : 0;
  const waitMs = counts
    ? Math.max(
        waitFor(counts.ip_count, PASSWORD_IP_LIMIT, counts.ip_oldest),
        waitFor(counts.link_count, PASSWORD_LINK_LIMIT, counts.link_oldest)
      )
    : 0;
  return rateLimitError(Math.ceil(waitMs / 1000), 'パスワードの試行が多すぎます。しばらく待ってから再試行してください。');
}

/**
 * POST /api/share/files/:token/unlock: checks `{ password }` and sets the cookie that opens the link for 12 hours.
 * Failures are counted per address and per link over the last 15 minutes, as for sign-in. An attempt is recorded
 * before the password is checked, only while both counts have room, so attempts arriving at once cannot all pass
 * the last place. A wrong password keeps its record. A right one deletes its own and forgives, for the address
 * only, every attempt of the address recorded before it, so a success never forgives a later attempt.
 */
export async function handlePublicFileShareUnlock(env: Env, request: Request, rawToken: string, body: unknown): Promise<Response> {
  const ip = clientRateKey(request);
  const nowMs = Date.now();
  const { refused, open } = await openLinkWith<OpenLinkRow>(env.DB, ip, rawToken, {
    bucket: null,
    buildLookup: (tokenHash, nowStr) =>
      env.DB.prepare(
        `SELECT l.id, l.project_id, l.label, l.password_hash, l.allow_download, l.expires_at
             FROM file_share_links l
             JOIN projects p ON p.id = l.project_id
            ${ACTIVE_LINK_WHERE}`
      ).bind(tokenHash, nowStr),
    nowMs,
  });
  if (refused) return refused;
  if (open.link.password_hash === null) return json({ ok: true });

  // Recorded only for a link still open with this token: one deleted or disabled meanwhile is answered 404.
  const tokenHash = await sha256Hex(open.token);
  const nowStr = sqlTime(nowMs);
  const [, recorded, live] = await env.DB.batch([
    prepareAttemptPrune(env.DB, nowMs),
    env.DB.prepare(
      `INSERT INTO file_share_unlock_attempts (link_id, ip, created_ms)
       SELECT l.id, ?, ?
         FROM file_share_links l
         JOIN projects p ON p.id = l.project_id
        ${ACTIVE_LINK_WHERE}
          AND (SELECT COUNT(*) FROM file_share_unlock_attempts WHERE ip = ? AND ip_forgiven = 0) < ?
          AND (SELECT COUNT(*) FROM file_share_unlock_attempts WHERE link_id = l.id) < ?
       RETURNING id`
    ).bind(ip, nowMs, tokenHash, nowStr, ip, PASSWORD_IP_LIMIT, PASSWORD_LINK_LIMIT),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM file_share_links l JOIN projects p ON p.id = l.project_id ${ACTIVE_LINK_WHERE}`).bind(
      tokenHash,
      nowStr
    ),
  ]);
  const attempt = recorded.results[0] as { id: number } | undefined;
  if (!attempt) return (live.results[0] as { n: number }).n === 0 ? shareNotFound() : refuseUnlock(env.DB, ip, open.link.id, nowMs);

  const candidate = isBodyObject(body) && typeof body.password === 'string' ? body.password : '';
  const matched = candidate.length > 0 && candidate.length <= PASSWORD_MAX && (await verifyPassword(candidate, open.link.password_hash));
  if (!matched) return error('パスワードが正しくありません', 401, 'INVALID_PASSWORD');
  await env.DB.batch([
    env.DB.prepare('UPDATE file_share_unlock_attempts SET ip_forgiven = 1 WHERE ip = ? AND id < ?').bind(ip, attempt.id),
    env.DB.prepare('DELETE FROM file_share_unlock_attempts WHERE id = ?').bind(attempt.id),
  ]);
  const cookie = `${UNLOCK_COOKIE}=${await unlockValue(open)}; Path=/api/share/files/${open.token}; HttpOnly; SameSite=Strict; Max-Age=${UNLOCK_MAX_AGE_SEC}`;
  return json({ ok: true }, 200, { 'Set-Cookie': cookie });
}

/**
 * GET /api/share/files/:token/items/:id: one file of the link, with `Range` answered by 206.
 * A link without downloads serves only what a browser shows inline, and always inline.
 */
export async function handlePublicFileShareItem(env: Env, request: Request, url: URL, rawToken: string, rawId: string): Promise<Response> {
  const ip = clientRateKey(request);
  const nowMs = Date.now();
  const attachmentId = /^\d+$/.test(rawId) ? Number(rawId) : null;
  const { refused, open } = await openLinkWith<OpenLinkWithItemRow>(env.DB, ip, rawToken, {
    bucket: { key: `fshare:item:${ip}`, limit: 600, windowSec: 60 },
    buildLookup: (tokenHash, nowStr) =>
      env.DB.prepare(
        `SELECT l.id, l.project_id, l.label, l.password_hash, l.allow_download, l.expires_at,
                  a.id AS att_id, a.filename, a.content_type, a.size_bytes, a.r2_key
             FROM file_share_links l
             JOIN projects p ON p.id = l.project_id
             LEFT JOIN file_share_link_items it ON it.link_id = l.id AND it.attachment_id = ?
             LEFT JOIN attachments a
               ON a.id = it.attachment_id AND a.project_id = l.project_id AND a.is_shared_file = 1 AND a.is_folder = 0
            ${ACTIVE_LINK_WHERE}`
      ).bind(attachmentId, tokenHash, nowStr),
    nowMs,
  });
  if (refused) return refused;
  if (!(await isUnlocked(request, open))) return error('パスワードを入力してください', 401, 'PASSWORD_REQUIRED');

  if (open.link.att_id === null || open.link.filename === null || open.link.size_bytes === null) return shareNotFound();
  const download = url.searchParams.get('download') === '1';
  const previewOnly = open.link.allow_download !== 1;
  if (download && previewOnly) return error('この共有リンクではダウンロードが許可されていません', 403, 'DOWNLOAD_DISABLED');
  return serveAttachment(
    env,
    {
      filename: open.link.filename,
      content_type: open.link.content_type,
      size_bytes: open.link.size_bytes,
      r2_key: open.link.r2_key,
    },
    request,
    { forceDownload: download, inlineOnly: previewOnly }
  );
}
