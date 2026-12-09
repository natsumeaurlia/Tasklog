import type { CloudContext } from 'void';
import { requireAuth } from './auth.ts';
import { parseByteRange } from './byte-range.ts';
import { apiContext, apiNotFound, digitsParam } from './context.ts';
import { error } from './http.ts';
import { featureDisabled, isGuestRole, projectRole } from './projects.ts';
import type { AttachmentRow, Env, ProjectRow } from './types.ts';

/**
 * SQL for the shared files of a project inside folder `path`, at any depth.
 * Pair with `inFolderBinds(projectId, path)` so SQLite uses `idx_attachments_project` on `folder_path`.
 */
export const IN_FOLDER = `project_id = ? AND is_shared_file = 1 AND (folder_path = ? OR (folder_path >= ? AND folder_path < ?))`;

/** Bound parameters for `IN_FOLDER`. `'0'` (0x30) is the byte immediately after `'/'` (0x2F) in UTF-8/BINARY order. */
export function inFolderBinds(projectId: number, path: string): [number, string, string, string] {
  return [projectId, path, `${path}/`, `${path}0`];
}

/** The attachment named by `:id`, when the signed-in user belongs to its project and, for a shared file, the project shares files. */
export async function requireAttachment(c: CloudContext): Promise<{ denied: Response; att: null } | { denied: null; att: AttachmentRow }> {
  const id = digitsParam(c, 'id');
  if (id === null) return { denied: apiNotFound(c), att: null };
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return { denied, att: null };
  const att = await env.DB.prepare('SELECT * FROM attachments WHERE id = ?').bind(Number(id)).first<AttachmentRow>();
  const role = att ? await projectRole(env.DB, user, att.project_id) : null;
  if (!att || !role) return { denied: error('ファイルが見つかりません', 404), att: null };
  if (att.wiki_id && isGuestRole(user, role)) {
    const wiki = await env.DB.prepare('SELECT is_internal FROM wikis WHERE id = ?').bind(att.wiki_id).first<{ is_internal: number }>();
    if (wiki?.is_internal === 1) return { denied: error('ファイルが見つかりません', 404), att: null };
  }
  if (att.is_shared_file) {
    const project = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(att.project_id).first<ProjectRow>();
    const off = featureDisabled(project!, 'files');
    if (off) return { denied: off, att: null };
  }
  return { denied: null, att };
}

/** Removes `keys` from the bucket. R2 deletes at most 1000 keys per call. */
export async function deleteStorageKeys(env: Pick<Env, 'STORAGE'>, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) await env.STORAGE.delete(keys.slice(i, i + 1000));
}

export function normalizeFolder(p: unknown): string {
  let s = String(p || '/').trim();
  if (!s.startsWith('/')) s = '/' + s;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s.replace(/\/+/g, '/');
}

/**
 * Attaches the images and files pasted into a new issue or wiki page before it existed: those the same user
 * uploaded to the project as inline attachments, belonging to nothing yet, and linked from `text`.
 */
export async function claimInlineAttachments(
  db: D1Database,
  {
    projectId,
    userId,
    text,
    issueId = null,
    wikiId = null,
  }: { projectId: number; userId: number; text: string; issueId?: number | null; wikiId?: number | null }
): Promise<void> {
  const ids = [...new Set([...text.matchAll(/\/api\/attachments\/(\d+)\/download/g)].map((m) => Number(m[1])))];
  if (ids.length === 0) return;
  await db
    .prepare(
      `UPDATE attachments SET issue_id = ?, wiki_id = ?
       WHERE project_id = ? AND uploaded_by = ? AND is_shared_file = 0 AND issue_id IS NULL AND wiki_id IS NULL
         AND id IN (SELECT value FROM json_each(?))`
    )
    .bind(issueId, wikiId, projectId, userId, JSON.stringify(ids))
    .run();
}

/** The path of the folder named `name` inside `parent`. */
export function joinFolder(parent: string | null, name: string): string {
  return normalizeFolder(`${normalizeFolder(parent)}/${name}`);
}

/**
 * Removes from the bucket the stored files of the attachments the condition selects, before the rows go
 * with the project, issue or wiki page they belong to. `where` is SQL over `attachments` with `?` for `params`.
 */
export async function deleteStoredFiles(env: Pick<Env, 'DB' | 'STORAGE'>, where: string, params: (string | number)[]): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT r2_key FROM attachments WHERE ${where} AND r2_key != ''`)
    .bind(...params)
    .all<{ r2_key: string }>();
  await deleteStorageKeys(
    env,
    results.map((r) => r.r2_key)
  );
}

const VIDEO_TYPES = new Map([
  ['mp4', 'video/mp4'],
  ['m4v', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  ['ogv', 'video/ogg'],
]);

/**
 * The type an attachment is served as. A stored type other than the generic
 * `application/octet-stream` wins; without one, a video extension names the type so
 * browsers play the file inline.
 */
export function attachmentContentType(stored: string | null | undefined, filename: string): string {
  const declared = (stored ?? '').trim();
  if (declared && declared.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') return declared;
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? '';
  return VIDEO_TYPES.get(ext) ?? (declared || 'application/octet-stream');
}

/** Types a browser shows from the app's own origin without running anything the uploader wrote. */
const SHOWN_INLINE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/plain|(audio|video)\/[\w.+-]+)$/;

export function isShownInline(contentType: string): boolean {
  return SHOWN_INLINE.test(contentType.split(';')[0].trim().toLowerCase());
}

export interface ServeOptions {
  /** Always `Content-Disposition: attachment`. */
  forceDownload: boolean;
  /** Serves only the types a browser shows inline, always inline; any other type answers 403 `PREVIEW_UNAVAILABLE`. */
  inlineOnly: boolean;
}

const MISSING_IN_STORAGE = 'ストレージ上にファイルが見つかりません';

function partialResponse(body: BodyInit, start: number, end: number, totalSize: number, headers: Headers): Response {
  headers.set('Content-Range', `bytes ${start}-${end}/${totalSize}`);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(body, { status: 206, headers });
}

/** The stored bytes of a file attachment. A `Range` header is answered with 206 so video players can seek. */
export async function serveAttachment(
  env: Pick<Env, 'STORAGE'>,
  att: Pick<AttachmentRow, 'filename' | 'content_type' | 'size_bytes' | 'r2_key'>,
  request: Request,
  { forceDownload, inlineOnly }: ServeOptions
): Promise<Response> {
  const contentType = attachmentContentType(att.content_type, att.filename);
  const shownInline = isShownInline(contentType);
  if (inlineOnly && !shownInline) {
    return error('このファイルはプレビューできません', 403, 'PREVIEW_UNAVAILABLE');
  }
  const key = att.r2_key;
  if (!key) return error(MISSING_IN_STORAGE, 404);

  const inline = !forceDownload && shownInline;
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`);
  // The uploader chooses the type. HTML or SVG opened as a page of this origin would run its scripts with the reader's session.
  if (!inline) headers.set('Content-Security-Policy', "sandbox; default-src 'none'");

  const rangeHeader = request.headers.get('Range');
  if (rangeHeader === null) {
    const obj = await env.STORAGE.get(key);
    if (!obj) return error(MISSING_IN_STORAGE, 404);
    headers.set('Content-Length', String(obj.size));
    return new Response(obj.body, { headers });
  }

  // Answer from one R2 `get` of the range worked out from the recorded size. When the stored object is another size,
  // that range can fall outside it and storage refuses it, so a failed `get` asks `head` for the size: a size that
  // differs explains the failure and the range is worked out again, and the same size leaves it a storage failure.
  let actualSize: number | null = null;
  if (att.size_bytes > 0) {
    const guessed = parseByteRange(rangeHeader, att.size_bytes);
    if (guessed) {
      const length = guessed.end - guessed.start + 1;
      try {
        const obj = await env.STORAGE.get(key, { range: { offset: guessed.start, length } });
        if (!obj) return error(MISSING_IN_STORAGE, 404);
        if (obj.size === att.size_bytes) return partialResponse(obj.body, guessed.start, guessed.end, obj.size, headers);
        actualSize = obj.size;
        if (obj.body instanceof ReadableStream) await obj.body.cancel();
      } catch (err) {
        const head = await env.STORAGE.head(key);
        if (!head) return error(MISSING_IN_STORAGE, 404);
        if (head.size === att.size_bytes) throw err;
        actualSize = head.size;
      }
    }
  }

  if (actualSize === null) {
    const head = await env.STORAGE.head(key);
    if (!head) return error(MISSING_IN_STORAGE, 404);
    actualSize = head.size;
  }
  const range = parseByteRange(rangeHeader, actualSize);
  if (!range) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${actualSize}`, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  const length = range.end - range.start + 1;
  const obj = await env.STORAGE.get(key, { range: { offset: range.start, length } });
  if (!obj) return error(MISSING_IN_STORAGE, 404);
  return partialResponse(obj.body, range.start, range.end, actualSize, headers);
}
