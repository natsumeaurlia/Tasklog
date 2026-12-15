import { and, eq, exists, isNull, sql, type SQL } from 'drizzle-orm';
import type { CloudContext } from 'void';
import { requireAuth } from './auth.ts';
import { parseByteRange } from './byte-range.ts';
import { apiContext, apiNotFound, digitsParam } from './context.ts';
import { error } from './http.ts';
import { orm } from './orm.ts';
import { attachments, issues, pendingStorageDeletes, projects, wikis } from './schema.ts';
import { featureDisabled, isGuestRole, projectRole } from './projects.ts';
import type { AttachmentRow, Env, ProjectRow } from './types.ts';

/** The attachment named by `:id`, when the signed-in user belongs to its project and, for a shared file, the project shares files. */
export async function requireAttachment(c: CloudContext): Promise<{ denied: Response; att: null } | { denied: null; att: AttachmentRow }> {
  const id = digitsParam(c, 'id');
  if (id === null) return { denied: apiNotFound(c), att: null };
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return { denied, att: null };
  const att = await orm(env.DB)
    .select()
    .from(attachments)
    .where(eq(attachments.id, Number(id)))
    .get();
  const role = att ? await projectRole(env.DB, user, att.project_id) : null;
  if (!att || !role) return { denied: error('ファイルが見つかりません', 404), att: null };
  if (att.wiki_id && isGuestRole(user, role)) {
    // Qualified, so a DB without the column fails as before instead of SQLite reading the name as a string.
    const wiki = await orm(env.DB)
      .select({ is_internal: sql`${wikis}.${wikis.is_internal}`.mapWith(wikis.is_internal) })
      .from(wikis)
      .where(eq(wikis.id, att.wiki_id))
      .get();
    if (wiki?.is_internal === 1) return { denied: error('ファイルが見つかりません', 404), att: null };
  }
  if (att.is_shared_file) {
    // A project deleted in between still fails on null.
    const project: ProjectRow | null = (await orm(env.DB).select().from(projects).where(eq(projects.id, att.project_id)).get()) ?? null;
    const off = featureDisabled(project!, 'files');
    if (off) return { denied: off, att: null };
  }
  return { denied: null, att };
}

/** Removes `keys` from the bucket. R2 deletes at most 1000 keys per call. */
export async function deleteStorageKeys(env: Pick<Env, 'STORAGE'>, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) await env.STORAGE.delete(keys.slice(i, i + 1000));
}

/**
 * Only clean up a definitive SQLite rejection. After a transport failure the insert may still commit.
 * D1 includes the SQLite result name in the message. Local node:sqlite sets the error code instead.
 */
export async function discardRejectedUpload(env: Pick<Env, 'DB' | 'STORAGE'>, key: string, cause: unknown): Promise<void> {
  if (!(cause instanceof Error)) return;
  if (!/\bSQLITE_[A-Z0-9_]+$/.test(cause.message) && !('code' in cause && cause.code === 'ERR_SQLITE_ERROR')) return;
  try {
    const queued = await orm(env.DB)
      .insert(pendingStorageDeletes)
      .select(sql`SELECT ${key} WHERE NOT EXISTS (SELECT 1 FROM attachments WHERE r2_key=${key})`)
      .onConflictDoNothing()
      .returning();
    if (queued.length) await flushStorageDeletes(env, [key]);
  } catch (cleanupError) {
    // Do not log the filename or replace the original insert error.
    console.error('Could not clean up a rejected attachment upload', cleanupError instanceof Error ? cleanupError.name : 'Unknown error');
  }
}

// Retain the R2 keys across the cascading delete, guarded by exactly the same condition as the owner.
export async function deleteWithFiles(env: Pick<Env, 'DB' | 'STORAGE'>, owner: 'issue_id' | 'wiki_id' | 'id', id: number, guard?: SQL) {
  const db = orm(env.DB);
  const table = owner === 'issue_id' ? issues : owner === 'wiki_id' ? wikis : attachments;
  const target = and(eq(table.id, id), guard);
  const matches = exists(db.select({ id: table.id }).from(table).where(target));
  const [files, removed] = await db.batch([
    db
      .insert(pendingStorageDeletes)
      .select(sql`SELECT r2_key FROM attachments WHERE ${attachments[owner]}=${id} AND r2_key<>'' AND ${matches}`)
      .onConflictDoNothing()
      .returning(),
    db.delete(table).where(target).returning({ id: table.id }),
  ]);
  if (!removed.length) return false;
  await flushStorageDeletes(
    env,
    files.map((f) => f.r2_key)
  ).catch(() => console.warn('Attachment deletion deferred', owner, id));
  return true;
}

// A failed or interrupted R2 delete stays queued. Repeating delete on an absent object is safe.
export async function flushStorageDeletes(env: Pick<Env, 'DB' | 'STORAGE'>, keys?: string[]) {
  const pending =
    keys ??
    (await env.DB.prepare('SELECT r2_key FROM pending_storage_deletes ORDER BY rowid LIMIT 1000').all<{ r2_key: string }>()).results.map(
      (r) => r.r2_key
    );
  if (!pending.length) return;
  await deleteStorageKeys(env, pending);
  await env.DB.prepare('DELETE FROM pending_storage_deletes WHERE r2_key IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(pending))
    .run();
}

export function normalizeFolder(p: string | null | undefined): string {
  let s = (p || '/').trim();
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
  await orm(db)
    .update(attachments)
    .set({ issue_id: issueId, wiki_id: wikiId })
    .where(
      and(
        eq(attachments.project_id, projectId),
        eq(attachments.uploaded_by, userId),
        sql`${attachments.is_shared_file} = 0`,
        isNull(attachments.issue_id),
        isNull(attachments.wiki_id),
        sql`${attachments.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`
      )
    );
}

/** The path of the folder named `name` inside `parent`. */
export function joinFolder(parent: string | null, name: string): string {
  return normalizeFolder(`${normalizeFolder(parent)}/${name}`);
}

/**
 * Removes from the bucket the stored files of the attachments whose `owner` column is `id`, before the rows go
 * with the project or issue they belong to.
 */
export async function deleteStoredFiles(env: Pick<Env, 'DB' | 'STORAGE'>, owner: 'project_id' | 'issue_id', id: number): Promise<void> {
  const rows = await orm(env.DB)
    .select({ r2_key: attachments.r2_key })
    .from(attachments)
    .where(and(eq(attachments[owner], id), sql`${attachments.r2_key} != ''`));
  await deleteStorageKeys(
    env,
    rows.flatMap((r) => r.r2_key ?? [])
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
const SHOWN_INLINE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/plain|(audio|video)\/[\w.-]+)$/;

// Rebuild from checked parts so parameters cannot carry a second type. SVG keeps its image type for `<img>`,
// while other non-inline types use octet-stream so `nosniff` blocks `<script>` and `<link>`.
export function servedType(contentType: string): string {
  const [essence, ...params] = contentType.split(';').map((s) => s.trim().toLowerCase());
  if (!SHOWN_INLINE.test(essence) && !/^image\/[\w.+-]+$/.test(essence)) return 'application/octet-stream';
  const charset = params.find((p) => /^charset=("?)[\w.-]+\1$/.test(p))?.replaceAll('"', '');
  return charset ? `${essence}; ${charset}` : essence;
}

export function isShownInline(contentType: string): boolean {
  return SHOWN_INLINE.test(contentType.split(';')[0].trim().toLowerCase());
}

const MISSING_IN_STORAGE = 'ストレージ上にファイルが見つかりません';

export async function serveAttachment(
  env: Pick<Env, 'STORAGE'>,
  att: AttachmentRow,
  request: Request,
  download: boolean
): Promise<Response> {
  const contentType = servedType(attachmentContentType(att.content_type, att.filename));
  const inline = !download && isShownInline(contentType);
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`);
  // The uploader chooses the type. HTML or SVG opened as a page of this origin would run its scripts with the reader's session.
  if (!inline) headers.set('Content-Security-Policy', "sandbox; default-src 'none'");

  const key = att.r2_key!;
  const rangeHeader = request.headers.get('Range');
  if (rangeHeader === null) {
    const obj = await env.STORAGE.get(key);
    if (!obj) return error(MISSING_IN_STORAGE, 404);
    headers.set('Content-Length', String(obj.size));
    return new Response(obj.body, { headers });
  }

  const head = await env.STORAGE.head(key);
  if (!head) return error(MISSING_IN_STORAGE, 404);
  const range = parseByteRange(rangeHeader, head.size);
  if (!range) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${head.size}`, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  const length = range.end - range.start + 1;
  const obj = await env.STORAGE.get(key, { range: { offset: range.start, length } });
  if (!obj) return error(MISSING_IN_STORAGE, 404);
  headers.set('Content-Range', `bytes ${range.start}-${range.end}/${head.size}`);
  headers.set('Content-Length', String(length));
  return new Response(obj.body, { status: 206, headers });
}
