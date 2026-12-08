import { randomHex } from './auth.ts';
import { attachmentContentType } from './files.ts';
import { error, json, nowSql, safeJsonParse } from './http.ts';
import {
  addMissingLists,
  buildIssueRows,
  commentRows,
  createImportedProject,
  freeProjectKey,
  issueRefStatements,
  issueRowStatements,
  list,
  memberStatements,
  peopleOf,
  projectListStatements,
  projectListsFrom,
  text,
  truthy,
  utf8Length,
  type CommentRow,
  type ImportedProjectRef,
  type KeyedIssue,
} from './import-chunks.ts';
import { linkBundleUsers, parseBundleUsers, resolveBundleUsers, type BundleUser, type UserLinks } from './import-export.ts';
import { upsertSearchIndexBatch, type SearchIndexEntry } from './jp-search.ts';
import type { AuthUser, Env, RequestBody } from './types.ts';

/**
 * The import API (`/api/migration/imports`): a client sends a project's header once, then its issues and attachments a
 * little at a time. Each imported issue, comment and attachment is recorded by its key at the source in `import_refs`,
 * so sending the same request twice adds nothing and a stopped import picks up where it stopped.
 */

/** One request of issues: at most this many issues, comments in all, and bytes of body. */
export const MAX_CHUNK_ISSUES = 50;
export const MAX_CHUNK_COMMENTS = 200;
export const MAX_CHUNK_BYTES = 900_000;
/** An attachment sent in one request, and each part of a larger one. */
export const PART_SIZE = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024 * 1024;

export interface ImportRecord {
  id: number;
  source: string;
  source_project_key: string;
  project_id: number;
  fingerprint: string;
  has_ids: number;
  status: 'importing' | 'done';
  user_links_json: string;
  summary_json: string;
  started_by: number | null;
  created_at: string;
  updated_at: string;
  project_key: string;
  project_name: string;
}

const IMPORT_SELECT = 'SELECT s.*, p.project_key, p.name AS project_name FROM import_sources s JOIN projects p ON p.id = s.project_id';

const isObject = (value: unknown): value is RequestBody => typeof value === 'object' && value !== null && !Array.isArray(value);
const keyOf = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, 255) : '');
const projectOf = (r: ImportRecord): ImportedProjectRef => ({ id: r.project_id, project_key: r.project_key, name: r.project_name });

/**
 * The import `rawId` names, when `user` may use it: the user who started it or a space admin. A finished import takes
 * writes only when its source has ids, which is how a later export adds to it.
 */
export async function findImport(
  db: D1Database,
  user: AuthUser,
  rawId: string | null,
  { write }: { write: boolean }
): Promise<{ denied: Response; record: null } | { denied: null; record: ImportRecord }> {
  const id = Number(rawId);
  const record = rawId === null ? null : await db.prepare(`${IMPORT_SELECT} WHERE s.id = ?`).bind(id).first<ImportRecord>();
  if (!record || (record.started_by !== user.id && user.role !== 'admin')) {
    return { denied: error('取り込みが見つかりません', 404, 'IMPORT_NOT_FOUND'), record: null };
  }
  if (write && record.status === 'done' && !record.has_ids) {
    return { denied: error('この取り込みは完了しています', 409, 'IMPORT_FINISHED'), record: null };
  }
  return { denied: null, record };
}

/** The users an import links refs to, as it recorded them when it started or resumed. */
function userLinksOf(record: ImportRecord): Map<string, number> {
  const raw = safeJsonParse(record.user_links_json, {}) as unknown;
  return new Map(Object.entries(isObject(raw) ? raw : {}).filter((e): e is [string, number] => Number.isInteger(e[1])));
}

const userChoices = (body: RequestBody): Record<string, unknown> => (isObject(body.user_links) ? body.user_links : {});

async function refCounts(db: D1Database, projectId: number) {
  const { results } = await db
    .prepare('SELECT kind, COUNT(*) AS n FROM import_refs WHERE project_id = ? GROUP BY kind')
    .bind(projectId)
    .all<{ kind: string; n: number }>();
  const of = (kind: string) => results.find((r) => r.kind === kind)?.n ?? 0;
  return { issues: of('issue'), comments: of('comment'), attachments: of('attachment') };
}

/** What an import would do with the users and projects of an export, without writing anything. */
export async function planImport(db: D1Database, importer: AuthUser, body: RequestBody): Promise<Response> {
  const source = text(body.source).trim();
  if (!source) return error('source を指定してください', 400, 'VALIDATION_ERROR');
  const projects = list(body.projects).map((p) => ({
    sourceKey: keyOf(isObject(p) ? p.source_project_key : null),
    projectKey: isObject(p) ? p.project_key : null,
  }));
  if (projects.some((p) => !p.sourceKey)) return error('projects[].source_project_key を指定してください', 400, 'VALIDATION_ERROR');

  const decisions = await resolveBundleUsers(db, importer, parseBundleUsers(body.users), userChoices(body));
  const [existingRes, keysRes] = await db.batch([
    db
      .prepare(
        `SELECT s.id, s.source_project_key, s.status, s.has_ids, p.project_key FROM import_sources s JOIN projects p ON p.id = s.project_id
          WHERE s.source = ? AND s.source_project_key IN (SELECT value FROM json_each(?))`
      )
      .bind(source, JSON.stringify(projects.map((p) => p.sourceKey))),
    db.prepare('SELECT UPPER(project_key) AS k FROM projects'),
  ]);
  type Existing = { id: number; source_project_key: string; status: string; has_ids: number; project_key: string };
  const existing = new Map((existingRes.results as Existing[]).map((r) => [r.source_project_key, r]));
  // Projects planned here take their keys in turn, as creating them one after another would.
  const taken = new Set((keysRes.results as { k: string }[]).map((r) => r.k));
  return json({
    users: decisions.map((d) => ({
      ref: d.user.ref,
      name: d.user.name,
      email: d.user.email,
      result: d.result,
      user_id: d.userId,
      matched_by: d.matchedBy,
    })),
    projects: projects.map(({ sourceKey, projectKey }) => {
      const found = existing.get(sourceKey);
      if (found) {
        return {
          source_project_key: sourceKey,
          project_key: found.project_key,
          existing: { import_id: found.id, project_key: found.project_key, status: found.status, has_ids: Boolean(found.has_ids) },
        };
      }
      const key = freeProjectKey(projectKey, taken);
      taken.add(key);
      return { source_project_key: sourceKey, project_key: key, existing: null };
    }),
    importer: { is_admin: importer.role === 'admin' },
  });
}

/**
 * Starts an import from an export's header: links its users, creates the project with its lists, and records where it
 * came from. The same source project again resumes the import, or adds to a finished one when the source has ids.
 */
export async function startImport(db: D1Database, importer: AuthUser, body: RequestBody): Promise<Response> {
  const source = text(body.source).trim().slice(0, 64);
  const sourceKey = keyOf(body.source_project_key);
  if (!source || !sourceKey) return error('source と source_project_key を指定してください', 400, 'VALIDATION_ERROR');
  if (!isObject(body.project)) return error('project を指定してください', 400, 'VALIDATION_ERROR');
  const fingerprint = text(body.fingerprint).slice(0, 255);
  const users = parseBundleUsers(body.users);

  const existing = await db
    .prepare(`${IMPORT_SELECT} WHERE s.source = ? AND s.source_project_key = ?`)
    .bind(source, sourceKey)
    .first<ImportRecord>();
  let recordKey = sourceKey;
  if (existing && truthy(body.as_new)) {
    // Another import of the same source project: `KEY#2`, `KEY#3`... as the first free one.
    const { results } = await db
      .prepare("SELECT source_project_key AS k FROM import_sources WHERE source = ? AND source_project_key LIKE ? ESCAPE '\\'")
      .bind(source, `${sourceKey.replace(/[\\%_]/g, '\\$&')}#%`)
      .all<{ k: string }>();
    const taken = new Set(results.map((r) => r.k));
    let n = 2;
    while (taken.has(`${sourceKey}#${n}`)) n++;
    recordKey = `${sourceKey}#${n}`;
  } else if (existing) {
    return continueImport(db, importer, existing, body, fingerprint, users);
  }

  const links = await linkBundleUsers(db, importer, users, userChoices(body));
  const { project } = await createImportedProject(db, importer, body, links, users, (projectId) => [
    db
      .prepare(
        'INSERT INTO import_sources (source, source_project_key, project_id, fingerprint, has_ids, user_links_json, started_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(
        source,
        recordKey,
        projectId,
        fingerprint,
        truthy(body.has_ids) ? 1 : 0,
        JSON.stringify(Object.fromEntries(links.byRef)),
        importer.id
      ),
  ]);
  const created = await db.prepare('SELECT id FROM import_sources WHERE project_id = ?').bind(project.id).first<{ id: number }>();
  return json(
    { import_id: created?.id ?? null, state: 'created', project, users: { linked: links.byRef.size, invited: links.invited } },
    201
  );
}

/** The same source project again: carry on with the import it started, or refuse. */
async function continueImport(
  db: D1Database,
  importer: AuthUser,
  existing: ImportRecord,
  body: RequestBody,
  fingerprint: string,
  users: BundleUser[]
): Promise<Response> {
  let state: 'resumed' | 'incremental' | null = null;
  if (existing.status === 'importing' && (existing.fingerprint === fingerprint || existing.has_ids)) state = 'resumed';
  else if (existing.status === 'done' && existing.has_ids) state = 'incremental';
  const own = existing.started_by === importer.id || importer.role === 'admin';
  if (!state || !own) {
    return json(
      {
        error: { code: 'IMPORT_EXISTS', message: 'このプロジェクトは取り込み済みです' },
        import_id: existing.id,
        project_key: existing.project_key,
      },
      409
    );
  }

  // People and lists the later export names that the import has not seen yet.
  const known = userLinksOf(existing);
  const fresh = users.filter((u) => !known.has(u.ref));
  const links: UserLinks =
    fresh.length > 0 ? await linkBundleUsers(db, importer, fresh, userChoices(body)) : { byRef: new Map(), invited: 0 };
  const merged = new Map([...known, ...links.byRef]);
  await addMissingLists(db, existing.project_id, body);
  await db.batch([
    ...memberStatements(db, existing.project_id, importer, links, fresh),
    db
      .prepare('UPDATE import_sources SET fingerprint = ?, user_links_json = ?, updated_at = ? WHERE id = ?')
      .bind(fingerprint, JSON.stringify(Object.fromEntries(merged)), nowSql(), existing.id),
  ]);
  return json({ import_id: existing.id, state, project: projectOf(existing), users: { linked: merged.size, invited: links.invited } });
}

export async function importStatus(db: D1Database, record: ImportRecord): Promise<Response> {
  return json({
    import: {
      id: record.id,
      source: record.source,
      source_project_key: record.source_project_key,
      status: record.status,
      has_ids: Boolean(record.has_ids),
      fingerprint: record.fingerprint,
      created_at: record.created_at,
      updated_at: record.updated_at,
      summary: safeJsonParse(record.summary_json, {}),
    },
    project: projectOf(record),
    counts: await refCounts(db, record.project_id),
  });
}

/** The source keys an import has recorded, in order, a page at a time. */
export async function importRefs(db: D1Database, record: ImportRecord, query: URLSearchParams): Promise<Response> {
  const kind = query.get('kind') ?? 'issue';
  if (!['issue', 'comment', 'attachment'].includes(kind)) {
    return error('kind は issue / comment / attachment のどれかにしてください', 400, 'VALIDATION_ERROR');
  }
  const limit = Math.min(Math.max(Math.trunc(Number(query.get('limit') ?? 1000)) || 1000, 1), 5000);
  const { results } = await db
    .prepare(
      'SELECT source_key, target_id FROM import_refs WHERE project_id = ? AND kind = ? AND source_key > ? ORDER BY source_key LIMIT ?'
    )
    .bind(record.project_id, kind, query.get('after') ?? '', limit + 1)
    .all<{ source_key: string; target_id: number }>();
  const refs = results.slice(0, limit);
  return json({ refs, next: results.length > limit ? refs[refs.length - 1].source_key : null });
}

const tooLarge = (message: string) => error(message, 413, 'IMPORT_CHUNK_TOO_LARGE');

/** A comment to write, to an issue of this request by key id or to one imported before by id. */
interface CommentOp {
  row: CommentRow;
  issue: { keyId: number } | { id: number };
}

const INSERT_COMMENT = `INSERT INTO issue_comments (issue_id, content, change_log_json, created_by, created_at, updated_at)
  SELECT id, ?1, ?2, ?3, ?4, ?4 FROM issues WHERE `;
// The batch runs alone on the one writer, so the newest comment of the issue is the one just written.
const COMMENT_REF = `INSERT INTO import_refs (project_id, kind, source_key, target_id)
  SELECT ?1, 'comment', ?2, MAX(c.id) FROM issue_comments c WHERE c.issue_id = `;

function commentStatements(db: D1Database, projectId: number, { row, issue }: CommentOp): D1PreparedStatement[] {
  const fields = [row.c, row.l, row.a, row.at] as const;
  const stmts =
    'keyId' in issue
      ? [
          db.prepare(`${INSERT_COMMENT}project_id = ?5 AND key_id = ?6`).bind(...fields, projectId, issue.keyId),
          db.prepare(`${COMMENT_REF}(SELECT id FROM issues WHERE project_id = ?1 AND key_id = ?3)`).bind(projectId, row.sk, issue.keyId),
        ]
      : [
          db.prepare(`${INSERT_COMMENT}id = ?5`).bind(...fields, issue.id),
          db.prepare(`${COMMENT_REF}?3`).bind(projectId, row.sk, issue.id),
        ];
  return row.sk === null ? stmts.slice(0, 1) : stmts;
}

/**
 * Writes one request of issues. An issue imported before keeps what it has and gains only the comments not imported
 * yet; one whose number is taken goes in under the next free number. Everything is written in one batch, so a request
 * that fails leaves nothing behind and can be sent again.
 */
export async function importIssueChunk(db: D1Database, importer: AuthUser, record: ImportRecord, raw: string): Promise<Response> {
  if (utf8Length(raw) > MAX_CHUNK_BYTES) return tooLarge(`1 回に送れる本文は ${MAX_CHUNK_BYTES} バイトまでです`);
  const body = safeJsonParse(raw, null) as unknown;
  const items = isObject(body) && Array.isArray(body.issues) ? (body.issues as unknown[]) : null;
  if (!items) return error('issues を配列で指定してください', 400, 'VALIDATION_ERROR');
  if (items.length > MAX_CHUNK_ISSUES) return tooLarge(`1 回に送れる課題は ${MAX_CHUNK_ISSUES} 件までです`);
  const commentTotal = items.reduce<number>((n, item) => n + (isObject(item) ? list(item.comments).length : 0), 0);
  if (commentTotal > MAX_CHUNK_COMMENTS) return tooLarge(`1 回に送れるコメントは合わせて ${MAX_CHUNK_COMMENTS} 件までです`);
  const issues: { item: RequestBody; sk: string; wanted: number }[] = [];
  for (const item of items) {
    const sk = isObject(item) ? keyOf(item.source_key) : '';
    const wanted = isObject(item) ? Number(item.key_id) : NaN;
    if (!isObject(item) || !sk || !Number.isInteger(wanted) || wanted < 1) {
      return error('課題ごとに source_key と key_id（1 以上の整数）を指定してください', 400, 'VALIDATION_ERROR');
    }
    if (issues.some((i) => i.sk === sk)) return error(`source_key ${sk} の課題が 2 回あります`, 400, 'VALIDATION_ERROR');
    issues.push({ item, sk, wanted });
  }

  const projectId = record.project_id;
  const commentKeys = issues.flatMap(({ item }) => list(item.comments).flatMap((cm) => (isObject(cm) && keyOf(cm.source_key)) || []));
  const [issueRefs, commentRefs, usedKeys, ...listResults] = await db.batch([
    db
      .prepare(
        `SELECT r.source_key, i.id AS issue_id FROM import_refs r LEFT JOIN issues i ON i.id = r.target_id
          WHERE r.project_id = ?1 AND r.kind = 'issue' AND r.source_key IN (SELECT value FROM json_each(?2))`
      )
      .bind(projectId, JSON.stringify(issues.map((i) => i.sk))),
    db
      .prepare(
        "SELECT source_key FROM import_refs WHERE project_id = ?1 AND kind = 'comment' AND source_key IN (SELECT value FROM json_each(?2))"
      )
      .bind(projectId, JSON.stringify(commentKeys)),
    db
      .prepare('SELECT key_id FROM issues WHERE project_id = ?1 AND key_id IN (SELECT value FROM json_each(?2))')
      .bind(projectId, JSON.stringify(issues.map((i) => i.wanted))),
    ...projectListStatements(db, projectId),
  ]);
  const imported = new Map((issueRefs.results as { source_key: string; issue_id: number | null }[]).map((r) => [r.source_key, r.issue_id]));
  const importedComments = new Set((commentRefs.results as { source_key: string }[]).map((r) => r.source_key));
  const used = new Set((usedKeys.results as { key_id: number }[]).map((r) => r.key_id));

  // New issues keep their number when it is free; the others take numbers after every one in use.
  const fresh = issues.filter((i) => !imported.has(i.sk));
  const keyIds = new Map<string, number>();
  const renumber: typeof fresh = [];
  for (const issue of fresh) {
    if (used.has(issue.wanted)) {
      renumber.push(issue);
    } else {
      used.add(issue.wanted);
      keyIds.set(issue.sk, issue.wanted);
    }
  }
  if (renumber.length > 0) {
    const reserved = await db
      .prepare(
        `UPDATE projects SET issue_seq = MAX(issue_seq, (SELECT COALESCE(MAX(key_id), 0) FROM issues WHERE project_id = ?1), ?2) + ?3
          WHERE id = ?1 RETURNING issue_seq`
      )
      .bind(projectId, Math.max(0, ...keyIds.values()), renumber.length)
      .first<{ issue_seq: number }>();
    let next = (reserved?.issue_seq ?? 0) - renumber.length;
    for (const issue of renumber) keyIds.set(issue.sk, ++next);
  }
  const keyed: (KeyedIssue & { sk: string })[] = fresh.map(({ item, sk }) => {
    const keyId = keyIds.get(sk) ?? 0;
    return { item, sk, keyId, issueKey: `${record.project_key}-${keyId}` };
  });
  const label = sourceLabel(record.source);
  const renumbered = renumber.map(({ sk, wanted }) => ({
    source_key: sk,
    key_id: wanted,
    issue_key: `${record.project_key}-${keyIds.get(sk)}`,
  }));
  const warnings = renumbered.map((r) => `${label} の #${r.key_id} は番号が使われていたため ${r.issue_key} として取り込みました`);

  // Comments not imported yet: all of a new issue's, and those of an imported issue that carry their own key.
  const now = nowSql();
  const people = peopleOf(importer, userLinksOf(record));
  const seen = new Set<string>();
  const isNew = (sk: string | null) => {
    if (sk === null) return true;
    if (importedComments.has(sk) || seen.has(sk)) return false;
    seen.add(sk);
    return true;
  };
  const comments: CommentOp[] = [
    ...keyed.flatMap(({ item, keyId }) =>
      commentRows(keyId, item, people, now).flatMap((row) => (isNew(row.sk) ? [{ row, issue: { keyId } }] : []))
    ),
    ...issues.flatMap(({ item, sk }) => {
      const id = imported.get(sk);
      if (id === undefined || id === null) return [];
      return commentRows(0, item, people, now).flatMap((row) => (row.sk !== null && isNew(row.sk) ? [{ row, issue: { id } }] : []));
    }),
  ];

  const rows = buildIssueRows(keyed, projectListsFrom(listResults), people, now);
  const touchedKeys = JSON.stringify(keyed.map((k) => k.keyId));
  const touchedIds = JSON.stringify([...new Set(comments.flatMap(({ issue }) => ('id' in issue ? [issue.id] : [])))]);
  const touched =
    'SELECT id FROM issues WHERE project_id = ?1 AND (key_id IN (SELECT value FROM json_each(?2)) OR id IN (SELECT value FROM json_each(?3)))';
  const res = await db.batch([
    ...issueRowStatements(db, projectId, rows, now),
    ...issueRefStatements(
      db,
      projectId,
      keyed.map(({ keyId, sk }) => ({ k: keyId, sk }))
    ),
    ...comments.flatMap((op) => commentStatements(db, projectId, op)),
    db.prepare('UPDATE projects SET issue_seq = MAX(issue_seq, ?2) WHERE id = ?1').bind(projectId, Math.max(0, ...keyIds.values())),
    db
      .prepare(`SELECT id, project_id, issue_key, summary, description, updated_at FROM issues WHERE id IN (${touched})`)
      .bind(projectId, touchedKeys, touchedIds),
    db
      .prepare(`SELECT issue_id, content, is_internal FROM issue_comments WHERE issue_id IN (${touched}) AND content != '' ORDER BY id`)
      .bind(projectId, touchedKeys, touchedIds),
  ]);
  await indexIssues(db, res[res.length - 2].results as IndexedIssue[], res[res.length - 1].results as IndexedComment[]);

  return json({
    inserted: { issues: keyed.length, comments: comments.length, checklists: rows.checklists.length, items: rows.items.length },
    skipped: { issues: issues.length - keyed.length, comments: commentTotal - comments.length },
    warnings,
    renumbered,
  });
}

interface IndexedIssue {
  id: number;
  project_id: number;
  issue_key: string;
  summary: string;
  description: string;
  updated_at: string;
}
interface IndexedComment {
  issue_id: number;
  content: string;
  is_internal: number;
}

/** Puts the issues a request wrote into the search index. The index fills in by itself later, so a failure is only logged. */
async function indexIssues(db: D1Database, issues: IndexedIssue[], comments: IndexedComment[]): Promise<void> {
  if (issues.length === 0) return;
  const entries: SearchIndexEntry[] = issues.map((issue) => ({
    entityType: 'issue',
    entityId: issue.id,
    projectId: issue.project_id,
    entityKey: issue.issue_key,
    title: issue.summary,
    body: [issue.description, ...comments.filter((c) => c.issue_id === issue.id && !c.is_internal).map((c) => c.content)]
      .filter(Boolean)
      .join('\n'),
    updatedAt: issue.updated_at,
  }));
  try {
    await upsertSearchIndexBatch(db, entries);
  } catch (err) {
    console.error('Failed to index imported issues:', err);
  }
}

/** `jooto` as `Jooto`, for the text an import writes. */
const sourceLabel = (source: string) => source.charAt(0).toUpperCase() + source.slice(1);

/** One attachment as the client describes it. */
export interface AttachmentInput {
  sourceKey: string;
  issue: string;
  comment: string;
  filename: string;
  contentType: string;
  uploadedAt: string;
  ownerRef: string;
}

/** Reads an attachment's description from query parameters or a JSON body. */
export function attachmentInput(get: (name: string) => unknown): AttachmentInput | Response {
  const input: AttachmentInput = {
    sourceKey: keyOf(get('source_key')),
    issue: keyOf(get('issue')),
    comment: keyOf(get('comment')),
    filename:
      text(get('filename'))
        .replace(/\p{Cc}/gu, '')
        .trim()
        .slice(0, 255) || 'file.bin',
    contentType: text(get('content_type')).trim().slice(0, 255),
    uploadedAt: text(get('uploaded_at')).trim(),
    ownerRef: keyOf(get('owner_ref')),
  };
  if (!input.sourceKey || !input.issue) return error('source_key と issue を指定してください', 400, 'VALIDATION_ERROR');
  return input;
}

/** The size a request says its body has; an attachment is not read without one. */
export function declaredLength(request: Request, max: number): number | Response {
  const raw = request.headers.get('Content-Length');
  const size = raw === null ? NaN : Number(raw);
  if (!Number.isInteger(size) || size < 0) return error('Content-Length を指定してください', 411, 'LENGTH_REQUIRED');
  if (size > max) return error(`1 回に送れるのは ${max} バイトまでです`, 413, 'IMPORT_FILE_TOO_LARGE');
  return size;
}

type AttachmentTarget = { skip: true } | { missing: true } | { issueId: number; commentId: number | null };

/** Where an attachment goes: nowhere when it is imported or its issue was deleted since, else its issue and comment. */
async function attachmentTarget(db: D1Database, record: ImportRecord, input: AttachmentInput): Promise<AttachmentTarget> {
  const projectId = record.project_id;
  const [done, issue, comment] = await db.batch([
    db
      .prepare("SELECT 1 AS found FROM import_refs WHERE project_id = ? AND kind = 'attachment' AND source_key = ?")
      .bind(projectId, input.sourceKey),
    db
      .prepare(
        "SELECT i.id AS issue_id FROM import_refs r LEFT JOIN issues i ON i.id = r.target_id WHERE r.project_id = ? AND r.kind = 'issue' AND r.source_key = ?"
      )
      .bind(projectId, input.issue),
    db
      .prepare(
        "SELECT c.id, c.issue_id FROM import_refs r JOIN issue_comments c ON c.id = r.target_id WHERE r.project_id = ? AND r.kind = 'comment' AND r.source_key = ?"
      )
      .bind(projectId, input.comment),
  ]);
  if (done.results.length > 0) return { skip: true };
  const issueRow = issue.results[0] as { issue_id: number | null } | undefined;
  if (!issueRow) return { missing: true };
  if (issueRow.issue_id === null) return { skip: true };
  const commentRow = comment.results[0] as { id: number; issue_id: number } | undefined;
  return { issueId: issueRow.issue_id, commentId: commentRow?.issue_id === issueRow.issue_id ? commentRow.id : null };
}

const skipped = () => json({ skipped: true });
const issueMissing = () => error('添付先の課題が取り込まれていません', 404, 'IMPORT_ISSUE_NOT_FOUND');
const storageKey = (record: ImportRecord, filename: string) =>
  `${record.project_key}/${Date.now()}-${randomHex(6)}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * Records a stored file as an attachment of its issue, with its link at the end of its comment when it has one.
 * `cleanup` runs when that fails, so a retry starts from nothing.
 */
async function recordAttachment(
  db: D1Database,
  importer: AuthUser,
  record: ImportRecord,
  input: AttachmentInput,
  target: { issueId: number; commentId: number | null },
  stored: { r2Key: string; size: number },
  { extra = [], cleanup }: { extra?: D1PreparedStatement[]; cleanup: () => Promise<void> }
): Promise<Response> {
  const contentType = attachmentContentType(input.contentType, input.filename);
  const owner = peopleOf(importer, userLinksOf(record)).author(input.ownerRef || null) ?? importer.id;
  const { issueId, commentId } = target;
  const stmts = [
    db
      .prepare(
        `INSERT INTO attachments (project_id, issue_id, folder_path, is_shared_file, is_folder, filename, content_type, size_bytes, r2_key, uploaded_by, created_at)
         VALUES (?, ?, '/', 0, 0, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        record.project_id,
        issueId,
        input.filename,
        contentType,
        stored.size,
        stored.r2Key,
        owner,
        DATE_TIME.test(input.uploadedAt) ? input.uploadedAt : nowSql()
      ),
    db
      .prepare(
        "INSERT INTO import_refs (project_id, kind, source_key, target_id) SELECT ?, 'attachment', ?, MAX(id) FROM attachments WHERE issue_id = ?"
      )
      .bind(record.project_id, input.sourceKey, issueId),
    ...extra,
  ];
  if (commentId !== null) {
    const name = input.filename.replace(/[[\]\\]/g, '\\$&');
    const opening = contentType.startsWith('image/') ? `![${name}](/api/attachments/` : `添付: [${name}](/api/attachments/`;
    stmts.push(
      db
        .prepare(
          `UPDATE issue_comments SET content = CASE WHEN content = '' THEN '' ELSE content || char(10, 10) END
             || ?1 || (SELECT MAX(id) FROM attachments WHERE issue_id = ?2) || '/download)' WHERE id = ?3`
        )
        .bind(opening, issueId, commentId)
    );
  }
  let res: D1Result[];
  try {
    res = await db.batch(stmts);
  } catch (err) {
    await cleanup();
    throw err;
  }
  return json(
    {
      attachment: { id: res[0].meta.last_row_id, filename: input.filename, content_type: contentType, size_bytes: stored.size },
      comment_linked: commentId !== null,
    },
    201
  );
}

/** Stores one attachment sent as the request body, unless it is imported already. */
export async function importAttachment(
  env: Pick<Env, 'DB' | 'STORAGE'>,
  importer: AuthUser,
  record: ImportRecord,
  request: Request
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const input = attachmentInput((name) => query.get(name));
  if (input instanceof Response) return input;
  const size = declaredLength(request, PART_SIZE);
  if (size instanceof Response) return size;
  const target = await attachmentTarget(env.DB, record, input);
  if ('skip' in target) return skipped();
  if ('missing' in target) return issueMissing();

  const r2Key = storageKey(record, input.filename);
  const object = await env.STORAGE.put(r2Key, request.body ?? new Uint8Array(0), {
    httpMetadata: { contentType: attachmentContentType(input.contentType, input.filename) },
  });
  return recordAttachment(
    env.DB,
    importer,
    record,
    input,
    target,
    { r2Key, size: object.size },
    { cleanup: () => env.STORAGE.delete(r2Key) }
  );
}

interface UploadRow {
  id: number;
  source_key: string;
  r2_key: string;
  upload_id: string;
  size_bytes: number;
  parts_json: string;
  meta_json: string;
}

type UploadedPart = { partNumber: number; etag: string };

const uploadedParts = (row: Pick<UploadRow, 'parts_json'>): UploadedPart[] =>
  (safeJsonParse(row.parts_json, []) as UploadedPart[]).sort((a, b) => a.partNumber - b.partNumber);

const uploadAnswer = (row: Pick<UploadRow, 'id' | 'parts_json'>) =>
  json({ upload_id: row.id, part_size: PART_SIZE, uploaded_parts: uploadedParts(row).map((p) => p.partNumber) });

/** Starts the upload of an attachment larger than one request, or tells where the one started before stands. */
export async function startMultipart(env: Pick<Env, 'DB' | 'STORAGE'>, record: ImportRecord, body: RequestBody): Promise<Response> {
  const input = attachmentInput((name) => body[name]);
  if (input instanceof Response) return input;
  const size = Number(body.size);
  if (!Number.isInteger(size) || size < 1) return error('size を指定してください', 400, 'VALIDATION_ERROR');
  if (size > MAX_FILE_BYTES) return error(`添付は ${MAX_FILE_BYTES} バイトまでです`, 413, 'IMPORT_FILE_TOO_LARGE');
  const target = await attachmentTarget(env.DB, record, input);
  if ('skip' in target) return skipped();
  if ('missing' in target) return issueMissing();

  const find = () =>
    env.DB.prepare('SELECT id, parts_json FROM import_uploads WHERE import_id = ? AND source_key = ?')
      .bind(record.id, input.sourceKey)
      .first<Pick<UploadRow, 'id' | 'parts_json'>>();
  const started = await find();
  if (started) return uploadAnswer(started);

  const r2Key = storageKey(record, input.filename);
  const upload = await env.STORAGE.createMultipartUpload(r2Key, {
    httpMetadata: { contentType: attachmentContentType(input.contentType, input.filename) },
  });
  const meta = {
    issue: input.issue,
    comment: input.comment,
    filename: input.filename,
    content_type: input.contentType,
    uploaded_at: input.uploadedAt,
    owner_ref: input.ownerRef,
  };
  const row = await env.DB.prepare(
    `INSERT INTO import_uploads (import_id, source_key, r2_key, upload_id, size_bytes, meta_json) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (import_id, source_key) DO NOTHING RETURNING id, parts_json`
  )
    .bind(record.id, input.sourceKey, r2Key, upload.uploadId, size, JSON.stringify(meta))
    .first<Pick<UploadRow, 'id' | 'parts_json'>>();
  if (row) return uploadAnswer(row);
  // Another request started the same upload in the meantime; carry on with that one.
  await upload.abort();
  const other = await find();
  return other ? uploadAnswer(other) : error('アップロードを始められませんでした', 409, 'IMPORT_UPLOAD_CONFLICT');
}

async function findUpload(db: D1Database, record: ImportRecord, rawId: string | null): Promise<UploadRow | Response> {
  const row =
    rawId === null
      ? null
      : await db.prepare('SELECT * FROM import_uploads WHERE id = ? AND import_id = ?').bind(Number(rawId), record.id).first<UploadRow>();
  return row ?? error('アップロードが見つかりません', 404, 'IMPORT_UPLOAD_NOT_FOUND');
}

/** Stores one part of a large attachment. Sending a part again replaces it. */
export async function uploadPart(
  env: Pick<Env, 'DB' | 'STORAGE'>,
  record: ImportRecord,
  rawUploadId: string | null,
  rawPart: string | null,
  request: Request
): Promise<Response> {
  const upload = await findUpload(env.DB, record, rawUploadId);
  if (upload instanceof Response) return upload;
  const partNumber = Number(rawPart);
  const partCount = Math.ceil(upload.size_bytes / PART_SIZE);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > partCount) {
    return error(`パート番号は 1 から ${partCount} までです`, 400, 'VALIDATION_ERROR');
  }
  const size = declaredLength(request, PART_SIZE);
  if (size instanceof Response) return size;
  const part = await env.STORAGE.resumeMultipartUpload(upload.r2_key, upload.upload_id).uploadPart(
    partNumber,
    request.body ?? new Uint8Array(0)
  );
  await env.DB.prepare(
    `UPDATE import_uploads SET parts_json = (
       SELECT json_group_array(json(value)) FROM (
         SELECT value FROM json_each(import_uploads.parts_json) WHERE json_extract(value, '$.partNumber') <> ?2
         UNION ALL SELECT json(?3)
       )
     ) WHERE id = ?1`
  )
    .bind(upload.id, partNumber, JSON.stringify({ partNumber, etag: part.etag }))
    .run();
  return json({ part: partNumber, etag: part.etag });
}

/** Joins the parts of a large attachment and records it as a single upload would be. */
export async function completeMultipart(
  env: Pick<Env, 'DB' | 'STORAGE'>,
  importer: AuthUser,
  record: ImportRecord,
  rawUploadId: string | null
): Promise<Response> {
  const upload = await findUpload(env.DB, record, rawUploadId);
  if (upload instanceof Response) return upload;
  const parts = uploadedParts(upload);
  const partCount = Math.ceil(upload.size_bytes / PART_SIZE);
  const missing = Array.from({ length: partCount }, (_, i) => i + 1).filter((n) => !parts.some((p) => p.partNumber === n));
  if (missing.length > 0) return error(`まだ送られていないパートがあります: ${missing.join(', ')}`, 400, 'IMPORT_PARTS_MISSING');

  const meta = safeJsonParse(upload.meta_json, {}) as RequestBody;
  const input = attachmentInput((name) => (name === 'source_key' ? upload.source_key : meta[name]));
  if (input instanceof Response) return input;
  const r2Upload = env.STORAGE.resumeMultipartUpload(upload.r2_key, upload.upload_id);
  const forget = env.DB.prepare('DELETE FROM import_uploads WHERE id = ?').bind(upload.id);
  const target = await attachmentTarget(env.DB, record, input);
  if ('skip' in target || 'missing' in target) {
    await r2Upload.abort();
    await forget.run();
    return 'skip' in target ? skipped() : issueMissing();
  }
  const object = await r2Upload.complete(parts);
  return recordAttachment(
    env.DB,
    importer,
    record,
    input,
    target,
    { r2Key: upload.r2_key, size: object.size },
    {
      extra: [forget],
      cleanup: async () => {
        await env.STORAGE.delete(upload.r2_key);
        await forget.run();
      },
    }
  );
}

/**
 * Finishes an import: issue numbers carry on after the largest one, the project gets a Home page that says where it came
 * from, and uploads left unfinished are dropped. Calling it again changes nothing more.
 */
export async function finishImport(
  env: Pick<Env, 'DB' | 'STORAGE'>,
  importer: AuthUser,
  record: ImportRecord,
  body: RequestBody
): Promise<Response> {
  const db = env.DB;
  const { results: leftovers } = await db
    .prepare('SELECT r2_key, upload_id FROM import_uploads WHERE import_id = ?')
    .bind(record.id)
    .all<Pick<UploadRow, 'r2_key' | 'upload_id'>>();
  for (const u of leftovers) {
    try {
      await env.STORAGE.resumeMultipartUpload(u.r2_key, u.upload_id).abort();
    } catch (err) {
      console.error('Failed to abort an unfinished import upload:', err);
    }
  }

  const counts = await refCounts(db, record.project_id);
  const notes = list(body.notes)
    .map((n) => text(n).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 100);
  const label = sourceLabel(record.source);
  const home = [
    `# ${record.project_name}`,
    '',
    `${label} から移行したプロジェクトです。`,
    '',
    `- 取り込んだ日: ${nowSql().slice(0, 10)}`,
    `- 取り込み元: ${label}`,
    `- 課題: ${counts.issues} 件`,
    `- コメント: ${counts.comments} 件`,
    `- 添付ファイル: ${counts.attachments} 件`,
    ...(notes.length > 0 ? ['', '## 取り込まなかったもの', '', ...notes.map((n) => `- ${n}`)] : []),
  ].join('\n');
  await db.batch([
    db
      .prepare(
        'UPDATE projects SET issue_seq = MAX(issue_seq, (SELECT COALESCE(MAX(key_id), 0) FROM issues WHERE project_id = ?1)) WHERE id = ?1'
      )
      .bind(record.project_id),
    db
      .prepare(
        "INSERT OR IGNORE INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by) VALUES (?, 'Home', ?, '[]', 1, ?, ?)"
      )
      .bind(record.project_id, home, importer.id, importer.id),
    db.prepare('DELETE FROM import_uploads WHERE import_id = ?').bind(record.id),
    db
      .prepare("UPDATE import_sources SET status = 'done', summary_json = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(counts), nowSql(), record.id),
  ]);
  return json({ import_id: record.id, status: 'done', project: projectOf(record), summary: counts });
}
