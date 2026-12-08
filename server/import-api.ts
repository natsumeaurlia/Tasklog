import { randomHex } from './auth.ts';
import { attachmentContentType } from './files.ts';
import { error, json, nowSql, safeJsonParse } from './http.ts';
import {
  buildIssueRows,
  commentRows,
  createImportedProject,
  freeProjectKey,
  headerListsError,
  issueRefStatements,
  issueRowStatements,
  jsonChunks,
  list,
  memberStatements,
  missingListStatements,
  peopleOf,
  projectListStatements,
  projectListsFrom,
  rowsOf,
  sourceKeyOf,
  MAX_SOURCE_KEY_CHARS,
  text,
  truthy,
  utf8Length,
  type CommentRow,
  type ImportedProjectRef,
  type KeyedIssue,
} from './import-chunks.ts';
import { linkBundleUsers, parseBundleUsers, resolveBundleUsers, type BundleUser, type UserLinks } from './import-export.ts';
import { MAX_INDEX_TEXT_CHARS, upsertSearchIndexBatch, type SearchIndexEntry } from './jp-search.ts';
import { roleFromMembership } from './projects.ts';
import type { AuthUser, Env, RequestBody, UserRole } from './types.ts';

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
  /** The `project_members.role` of the user who asked, or null without a row. */
  member_role: UserRole | null;
}

/** Imports with the role of the user bound first in their project, so one query answers whether that user may use them. */
const importSelect = (where: string) =>
  `SELECT s.*, p.project_key, p.name AS project_name, pm.role AS member_role FROM import_sources s JOIN projects p ON p.id = s.project_id
     LEFT JOIN project_members pm ON pm.project_id = s.project_id AND pm.user_id = ? WHERE ${where}`;

/**
 * What `user` may do with an import: the user who started it or a space admin may use it while they can still work in
 * its project, as an admin or a member of it. Null when they may not even see it.
 */
function importAccess(user: AuthUser, record: Pick<ImportRecord, 'started_by' | 'member_role'>): 'admin' | 'member' | null {
  if (record.started_by !== user.id && user.role !== 'admin') return null;
  const role = roleFromMembership(user, record.member_role);
  return role === 'admin' || role === 'member' ? role : null;
}

const isObject = (value: unknown): value is RequestBody => typeof value === 'object' && value !== null && !Array.isArray(value);
const keyTooLong = (...keys: string[]) =>
  keys.some((key) => key.length > MAX_SOURCE_KEY_CHARS)
    ? error(`source_key は ${MAX_SOURCE_KEY_CHARS} 文字までです`, 400, 'VALIDATION_ERROR')
    : null;
/** The largest issue number an import takes, far enough below the safe integers for numbering to carry on after it. */
const MAX_KEY_ID = 999_999_999;
const projectOf = (r: ImportRecord): ImportedProjectRef => ({ id: r.project_id, project_key: r.project_key, name: r.project_name });

/**
 * The import `rawId` names, when `user` may use it (see `importAccess`). A finished import takes writes only when its
 * source has ids, which is how a later export adds to it.
 */
export async function findImport(
  db: D1Database,
  user: AuthUser,
  rawId: string | null,
  { write }: { write: boolean }
): Promise<{ denied: Response; record: null } | { denied: null; record: ImportRecord }> {
  const id = Number(rawId);
  const record = rawId === null ? null : await db.prepare(importSelect('s.id = ?')).bind(user.id, id).first<ImportRecord>();
  if (!record || importAccess(user, record) === null) {
    return { denied: error('取り込みが見つかりません', 404, 'IMPORT_NOT_FOUND'), record: null };
  }
  if (write && record.status === 'done' && !record.has_ids) {
    return { denied: importFinished(), record: null };
  }
  return { denied: null, record };
}

const importFinished = () => error('この取り込みは完了しています', 409, 'IMPORT_FINISHED');

/**
 * SQL that holds while `record` takes writes: until it finishes, or for good when its source has ids. A write that checks
 * it in the batch that finishing would also have to wait for cannot land after the finish counted.
 */
const openSql = (record: Pick<ImportRecord, 'id'>) =>
  `EXISTS (SELECT 1 FROM import_sources WHERE id = ${Number(record.id)} AND (status = 'importing' OR has_ids = 1))`;

/** The users an import links refs to, as it recorded them when it started or resumed. */
function userLinksOf(record: Pick<ImportRecord, 'user_links_json'>): Map<string, number> {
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
    sourceKey: sourceKeyOf(isObject(p) ? p.source_project_key : null),
    projectKey: isObject(p) ? p.project_key : null,
    fingerprint: isObject(p) && typeof p.fingerprint === 'string' ? p.fingerprint.slice(0, 255) : null,
  }));
  if (projects.some((p) => !p.sourceKey)) return error('projects[].source_project_key を指定してください', 400, 'VALIDATION_ERROR');
  const planKeyTooLong = keyTooLong(...projects.map((p) => p.sourceKey));
  if (planKeyTooLong) return planKeyTooLong;

  const decisions = await resolveBundleUsers(db, importer, parseBundleUsers(body.users), userChoices(body), { byName: true });
  const [existingRes, keysRes] = await db.batch([
    db
      .prepare(
        `SELECT s.id, s.source_project_key, s.status, s.has_ids, s.fingerprint, s.started_by, p.project_key, pm.role AS member_role
           FROM import_sources s JOIN projects p ON p.id = s.project_id
           LEFT JOIN project_members pm ON pm.project_id = s.project_id AND pm.user_id = ?
          WHERE s.source = ? AND s.source_project_key IN (SELECT value FROM json_each(?))`
      )
      .bind(importer.id, source, JSON.stringify(projects.map((p) => p.sourceKey))),
    db.prepare('SELECT UPPER(project_key) AS k FROM projects'),
  ]);
  type Existing = Pick<
    ImportRecord,
    'id' | 'source_project_key' | 'status' | 'has_ids' | 'fingerprint' | 'started_by' | 'project_key' | 'member_role'
  >;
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
    projects: projects.map(({ sourceKey, projectKey, fingerprint }) => {
      const found = existing.get(sourceKey);
      if (found && importAccess(importer, found)) {
        const base = { import_id: found.id, project_key: found.project_key, status: found.status, has_ids: Boolean(found.has_ids) };
        return {
          source_project_key: sourceKey,
          project_key: found.project_key,
          // With the file's fingerprint, whether starting it would go on with this import rather than be refused.
          existing: fingerprint === null ? base : { ...base, resumable: continuesWith(found, fingerprint) !== null },
        };
      }
      const key = freeProjectKey(projectKey, taken);
      taken.add(key);
      // Someone else's import of the same source: a new one must be asked for with `as_new`, and gets this key.
      return found
        ? { source_project_key: sourceKey, project_key: key, existing: null, existing_hidden: true }
        : { source_project_key: sourceKey, project_key: key, existing: null };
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
  const sourceKey = sourceKeyOf(body.source_project_key);
  if (!source || !sourceKey) return error('source と source_project_key を指定してください', 400, 'VALIDATION_ERROR');
  const startKeyTooLong = keyTooLong(sourceKey);
  if (startKeyTooLong) return startKeyTooLong;
  if (!isObject(body.project)) return error('project を指定してください', 400, 'VALIDATION_ERROR');
  const listsError = headerListsError(body);
  if (listsError) return error(listsError, 400, 'VALIDATION_ERROR');
  const fingerprint = text(body.fingerprint).slice(0, 255);
  const users = parseBundleUsers(body.users);

  const existing = await db
    .prepare(importSelect('s.source = ? AND s.source_project_key = ?'))
    .bind(importer.id, source, sourceKey)
    .first<ImportRecord>();
  let recordKey = sourceKey;
  if (existing && truthy(body.as_new)) {
    // Another import of the same source project: `KEY#2`, `KEY#3`... The latest one this user may open that would
    // resume goes on, so a request sent again after a lost answer, or the same run started again, adds no copy.
    const prefix = `${sourceKey}#`;
    const { results } = await db
      .prepare(importSelect('s.source = ? AND instr(s.source_project_key, ?) = 1 ORDER BY s.id DESC'))
      .bind(importer.id, source, prefix)
      .all<ImportRecord>();
    const copies = results.filter((r) => /^[1-9]\d*$/.test(r.source_project_key.slice(prefix.length)));
    const unfinished = copies.find((r) => importAccess(importer, r) && resumes(r, fingerprint));
    if (unfinished) return continueImport(db, importer, unfinished, body, fingerprint, users);
    const taken = new Set(copies.map((r) => r.source_project_key));
    let n = 2;
    while (taken.has(`${prefix}${n}`)) n++;
    recordKey = `${prefix}${n}`;
  } else if (existing) {
    return continueImport(db, importer, existing, body, fingerprint, users);
  }

  const links = await linkBundleUsers(db, importer, users, userChoices(body), { byName: true });
  const { project, finalizeResults } = await createImportedProject(db, importer, body, links, users, (projectId) => [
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
  return json(
    {
      import_id: finalizeResults[0]?.meta.last_row_id ?? null,
      state: 'created',
      project,
      users: { linked: links.byRef.size, invited: links.invited },
    },
    201
  );
}

/** Whether an import under way goes on with an export: the same file, or any later export of a source with ids. */
function resumes(record: Pick<ImportRecord, 'status' | 'fingerprint' | 'has_ids'>, fingerprint: string): boolean {
  return record.status === 'importing' && (record.fingerprint === fingerprint || Boolean(record.has_ids));
}

/** What starting an export again does with its import: resume it, add to a finished one with ids, or nothing (refused). */
function continuesWith(
  record: Pick<ImportRecord, 'status' | 'fingerprint' | 'has_ids'>,
  fingerprint: string
): 'resumed' | 'incremental' | null {
  if (resumes(record, fingerprint)) return 'resumed';
  return record.status === 'done' && record.has_ids ? 'incremental' : null;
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
  const state = continuesWith(existing, fingerprint);
  const access = importAccess(importer, existing);
  const exists = { code: 'IMPORT_EXISTS', message: 'このプロジェクトは取り込み済みです' };
  // Only someone who may open the import learns which one it is.
  if (!access) return json({ error: exists }, 409);
  if (!state) return json({ error: exists, import_id: existing.id, project_key: existing.project_key }, 409);

  // People and lists the later export names that the import has not seen yet. Only a space admin's linking invites
  // anyone, so for a project member it writes nothing before the check below.
  const known = userLinksOf(existing);
  const fresh = users.filter((u) => !known.has(u.ref));
  const links: UserLinks =
    fresh.length > 0 ? await linkBundleUsers(db, importer, fresh, userChoices(body), { byName: true }) : { byRef: new Map(), invited: 0 };
  const extraLists = await missingListStatements(db, existing.project_id, body);
  if (access !== 'admin' && (links.byRef.size > 0 || extraLists.length > 0)) {
    return error('取り込みにメンバーやリストを足すには、プロジェクト管理者の権限が必要です', 403, 'FORBIDDEN');
  }
  // The new links are merged into the stored ones in the UPDATE itself, so a resume running at the same time keeps its own.
  const written = await db.batch([
    ...extraLists,
    ...memberStatements(db, existing.project_id, importer, links, fresh),
    db
      .prepare(
        'UPDATE import_sources SET fingerprint = ?, user_links_json = json_patch(user_links_json, ?), updated_at = ? WHERE id = ? RETURNING user_links_json'
      )
      .bind(fingerprint, JSON.stringify(Object.fromEntries(links.byRef)), nowSql(), existing.id),
  ]);
  const saved = written[written.length - 1].results[0] as Pick<ImportRecord, 'user_links_json'> | undefined;
  const linked = saved ? userLinksOf(saved).size : known.size + links.byRef.size;
  return json({ import_id: existing.id, state, project: projectOf(existing), users: { linked, invited: links.invited } });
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

/** A comment added to an issue imported earlier, with the highest comment id that issue already held. */
interface ExistingCommentRow {
  i: number;
  pm: number;
  c: string;
  l: string;
  a: number;
  at: string;
  sk: string;
}

const insertCommentsNew = (
  rows: string
) => `INSERT INTO issue_comments (issue_id, content, change_log_json, created_by, created_at, updated_at)
  SELECT i.id, json_extract(j.value, '$.c'), json_extract(j.value, '$.l'), json_extract(j.value, '$.a'),
         json_extract(j.value, '$.at'), json_extract(j.value, '$.at')
  FROM ${rows} j
  JOIN issues i ON i.project_id = ?1 AND i.key_id = json_extract(j.value, '$.k')
  ORDER BY j.key`;

// The batch runs alone on one SQLite writer, so comments inserted in `ORDER BY j.key` get strictly ascending ids.
// Pairing each issue's newest rows in reverse order maps every comment with a source key to its inserted id in one pass.
const insertRefsNew = (rows: string) => `WITH expected AS (
    SELECT i.id AS issue_id,
           json_extract(j.value, '$.sk') AS sk,
           ROW_NUMBER() OVER (PARTITION BY i.id ORDER BY j.key DESC) AS rn
    FROM ${rows} j
    JOIN issues i ON i.project_id = ?1 AND i.key_id = json_extract(j.value, '$.k')
  ),
  actual AS (
    SELECT c.issue_id,
           c.id AS comment_id,
           ROW_NUMBER() OVER (PARTITION BY c.issue_id ORDER BY c.id DESC) AS rn
    FROM issue_comments c
    WHERE c.issue_id IN (SELECT DISTINCT issue_id FROM expected)
  )
  INSERT INTO import_refs (project_id, kind, source_key, target_id)
  SELECT ?1, 'comment', e.sk, a.comment_id
  FROM expected e
  JOIN actual a ON a.issue_id = e.issue_id AND a.rn = e.rn
  WHERE e.sk IS NOT NULL`;

const insertCommentsExisting = (
  rows: string
) => `INSERT INTO issue_comments (issue_id, content, change_log_json, created_by, created_at, updated_at)
  SELECT i.id, json_extract(j.value, '$.c'), json_extract(j.value, '$.l'), json_extract(j.value, '$.a'),
         json_extract(j.value, '$.at'), json_extract(j.value, '$.at')
  FROM ${rows} j
  JOIN issues i ON i.id = CAST(json_extract(j.value, '$.i') AS INTEGER)
  ORDER BY j.key`;

const insertRefsExisting = (rows: string) => `WITH expected AS (
    SELECT i.id AS issue_id,
           json_extract(j.value, '$.sk') AS sk,
           CAST(json_extract(j.value, '$.pm') AS INTEGER) AS pm,
           ROW_NUMBER() OVER (PARTITION BY i.id ORDER BY j.key DESC) AS rn
    FROM ${rows} j
    JOIN issues i ON i.id = CAST(json_extract(j.value, '$.i') AS INTEGER)
  ),
  bounds AS (
    SELECT issue_id, MIN(pm) AS pm FROM expected GROUP BY issue_id
  ),
  actual AS (
    SELECT c.issue_id,
           c.id AS comment_id,
           ROW_NUMBER() OVER (PARTITION BY c.issue_id ORDER BY c.id DESC) AS rn
    FROM bounds b
    JOIN issue_comments c ON c.issue_id = b.issue_id AND c.id > b.pm
  )
  INSERT INTO import_refs (project_id, kind, source_key, target_id)
  SELECT ?1, 'comment', e.sk, a.comment_id
  FROM expected e
  JOIN actual a ON a.issue_id = e.issue_id AND a.rn = e.rn
  WHERE e.sk IS NOT NULL`;

function newCommentStatements(db: D1Database, projectId: number, rows: readonly CommentRow[], open: string): D1PreparedStatement[] {
  const hasSourceKey = rows.some((r) => r.sk !== null);
  const from = rowsOf(open);
  return jsonChunks(rows).flatMap((chunk) =>
    hasSourceKey
      ? [db.prepare(insertCommentsNew(from)).bind(projectId, chunk), db.prepare(insertRefsNew(from)).bind(projectId, chunk)]
      : [db.prepare(insertCommentsNew(from)).bind(projectId, chunk)]
  );
}

function existingCommentStatements(
  db: D1Database,
  projectId: number,
  rows: readonly ExistingCommentRow[],
  open: string
): D1PreparedStatement[] {
  const from = rowsOf(open);
  return jsonChunks(rows).flatMap((chunk) => [
    db.prepare(insertCommentsExisting(from)).bind(projectId, chunk),
    db.prepare(insertRefsExisting(from)).bind(projectId, chunk),
  ]);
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
  const seenIssueKeys = new Set<string>();
  for (const item of items) {
    const sk = isObject(item) ? sourceKeyOf(item.source_key) : '';
    const wanted = isObject(item) ? Number(item.key_id) : NaN;
    if (!isObject(item) || !sk || !Number.isSafeInteger(wanted) || wanted < 1 || wanted > MAX_KEY_ID) {
      return error(`課題ごとに source_key と key_id（1 から ${MAX_KEY_ID} までの整数）を指定してください`, 400, 'VALIDATION_ERROR');
    }
    if (seenIssueKeys.has(sk)) return error(`source_key ${sk} の課題が 2 回あります`, 400, 'VALIDATION_ERROR');
    seenIssueKeys.add(sk);
    issues.push({ item, sk, wanted });
  }

  const projectId = record.project_id;
  const commentKeys = issues.flatMap(({ item }) => list(item.comments).flatMap((cm) => (isObject(cm) && sourceKeyOf(cm.source_key)) || []));
  const chunkKeyTooLong = keyTooLong(...issues.map((i) => i.sk), ...commentKeys);
  if (chunkKeyTooLong) return chunkKeyTooLong;
  const readStmts: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT r.source_key, i.id AS issue_id,
                COALESCE((SELECT MAX(c.id) FROM issue_comments c WHERE c.issue_id = i.id), 0) AS max_comment_id
           FROM import_refs r LEFT JOIN issues i ON i.id = r.target_id
          WHERE r.project_id = ?1 AND r.kind = 'issue' AND r.source_key IN (SELECT value FROM json_each(?2))`
      )
      .bind(projectId, JSON.stringify(issues.map((i) => i.sk))),
    db
      .prepare('SELECT key_id FROM issues WHERE project_id = ?1 AND key_id IN (SELECT value FROM json_each(?2))')
      .bind(projectId, JSON.stringify(issues.map((i) => i.wanted))),
    db
      .prepare(
        'SELECT MAX(issue_seq, (SELECT COALESCE(MAX(key_id), 0) FROM issues WHERE project_id = ?1)) AS top FROM projects WHERE id = ?1'
      )
      .bind(projectId),
    ...projectListStatements(db, projectId),
  ];
  const hasCommentKeys = commentKeys.length > 0;
  if (hasCommentKeys) {
    readStmts.push(
      db
        .prepare(
          "SELECT source_key FROM import_refs WHERE project_id = ?1 AND kind = 'comment' AND source_key IN (SELECT value FROM json_each(?2))"
        )
        .bind(projectId, JSON.stringify(commentKeys))
    );
  }
  const readRes = await db.batch(readStmts);
  const [issueRefs, usedKeys, topRes, ...restRes] = readRes;
  const listResults = restRes.slice(0, 5);
  const commentRefs = hasCommentKeys ? restRes[5] : null;
  type ImportedIssueRef = { source_key: string; issue_id: number | null; max_comment_id: number };
  const imported = new Map(
    (issueRefs.results as ImportedIssueRef[]).map((r) => [r.source_key, { issueId: r.issue_id, maxCommentId: r.max_comment_id }])
  );
  const importedComments = new Set(commentRefs ? (commentRefs.results as { source_key: string }[]).map((r) => r.source_key) : []);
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
  // Nothing is reserved: the write batch takes the numbers, so a request that fails takes them again when sent again.
  let next = Math.max((topRes.results[0] as { top: number } | undefined)?.top ?? 0, ...keyIds.values());
  for (const issue of renumber) keyIds.set(issue.sk, ++next);
  if (next > MAX_KEY_ID) return error(`課題番号が ${MAX_KEY_ID} を超えるため取り込めません`, 400, 'VALIDATION_ERROR');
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
  const newComments: CommentRow[] = keyed.flatMap(({ item, keyId }) =>
    commentRows(keyId, item, people, now).filter((row) => isNew(row.sk))
  );
  const existingComments: ExistingCommentRow[] = issues.flatMap(({ item, sk }) => {
    const entry = imported.get(sk);
    if (!entry || entry.issueId === null) return [];
    const issueId = entry.issueId;
    const pm = entry.maxCommentId;
    return commentRows(0, item, people, now).flatMap((row) =>
      row.sk !== null && isNew(row.sk) ? [{ i: issueId, pm, c: row.c, l: row.l, a: row.a, at: row.at, sk: row.sk }] : []
    );
  });
  const insertedComments = newComments.length + existingComments.length;
  if (keyed.length === 0 && insertedComments === 0) {
    return json({
      inserted: { issues: 0, comments: 0, checklists: 0, items: 0 },
      skipped: { issues: issues.length, comments: commentTotal },
      warnings,
      renumbered,
    });
  }

  const rows = buildIssueRows(keyed, projectListsFrom(listResults), people, now);
  // Every write checks that the import still takes them, in the same batch, so a request that meets a finish either
  // lands before it and is counted, or writes nothing and is refused.
  const open = openSql(record);
  const writeStmts: D1PreparedStatement[] = [
    ...issueRowStatements(db, projectId, rows, now, open),
    ...issueRefStatements(
      db,
      projectId,
      keyed.map(({ keyId, sk }) => ({ k: keyId, sk })),
      open
    ),
    ...newCommentStatements(db, projectId, newComments, open),
    ...existingCommentStatements(db, projectId, existingComments, open),
  ];
  if (keyed.length > 0) {
    writeStmts.push(
      db
        .prepare(`UPDATE projects SET issue_seq = MAX(issue_seq, ?2) WHERE id = ?1 AND ${open}`)
        .bind(projectId, Math.max(0, ...keyIds.values()))
    );
  }
  writeStmts.push(db.prepare(`SELECT ${open} AS open`));
  const res = await db.batch(writeStmts);
  if (!(res[res.length - 1].results[0] as { open: number }).open) return importFinished();
  await indexIssues(
    db,
    projectId,
    keyed.map((k) => k.keyId),
    [...new Set(existingComments.map((row) => row.i))]
  );

  return json({
    inserted: { issues: keyed.length, comments: insertedComments, checklists: rows.checklists.length, items: rows.items.length },
    skipped: { issues: issues.length - keyed.length, comments: commentTotal - insertedComments },
    warnings,
    renumbered,
  });
}

/** The issues a request wrote: new ones by key id, imported ones that gained comments by id. SQL with its binds. */
function touchedScope(projectId: number, keyIds: readonly number[], issueIds: readonly number[]): { sql: string; binds: unknown[] } {
  if (issueIds.length === 0) {
    return {
      sql: 'SELECT id FROM issues WHERE project_id = ?1 AND key_id IN (SELECT value FROM json_each(?2))',
      binds: [projectId, JSON.stringify(keyIds)],
    };
  }
  if (keyIds.length === 0) return { sql: 'SELECT value FROM json_each(?1)', binds: [JSON.stringify(issueIds)] };
  return {
    sql: 'SELECT id FROM issues WHERE project_id = ?1 AND (key_id IN (SELECT value FROM json_each(?2)) OR id IN (SELECT value FROM json_each(?3)))',
    binds: [projectId, JSON.stringify(keyIds), JSON.stringify(issueIds)],
  };
}

/**
 * Puts the issues a request wrote into the search index, after the request's data is saved. It reads only the text the
 * index keeps: each issue's comments up to the length it cuts the body at, however long their history. The index fills in
 * by itself later, so a failure is only logged.
 */
async function indexIssues(db: D1Database, projectId: number, keyIds: readonly number[], issueIds: readonly number[]): Promise<void> {
  if (keyIds.length === 0 && issueIds.length === 0) return;
  const { sql, binds } = touchedScope(projectId, keyIds, issueIds);
  const max = MAX_INDEX_TEXT_CHARS;
  try {
    const [issuesRes, commentsRes] = await db.batch([
      db
        .prepare(
          `SELECT id, project_id, issue_key, summary, substr(description, 1, ${max}) AS description, updated_at FROM issues WHERE id IN (${sql})`
        )
        .bind(...binds),
      db
        .prepare(
          `SELECT issue_id, content FROM (
             SELECT id, issue_id, substr(content, 1, ${max}) AS content,
                    SUM(length(content)) OVER (PARTITION BY issue_id ORDER BY id ROWS UNBOUNDED PRECEDING) - length(content) AS before
               FROM issue_comments WHERE issue_id IN (${sql}) AND content != '' AND is_internal = 0
           ) WHERE before < ${max} ORDER BY id`
        )
        .bind(...binds),
    ]);
    const commentsByIssue = new Map<number, string[]>();
    for (const c of commentsRes.results as { issue_id: number; content: string }[]) {
      const bucket = commentsByIssue.get(c.issue_id);
      if (bucket) bucket.push(c.content);
      else commentsByIssue.set(c.issue_id, [c.content]);
    }
    const entries: SearchIndexEntry[] = (issuesRes.results as IndexedIssue[]).map((issue) => ({
      entityType: 'issue',
      entityId: issue.id,
      projectId: issue.project_id,
      entityKey: issue.issue_key,
      title: issue.summary,
      body: [issue.description, ...(commentsByIssue.get(issue.id) ?? [])].filter(Boolean).join('\n'),
      updatedAt: issue.updated_at,
    }));
    await upsertSearchIndexBatch(db, entries);
  } catch (err) {
    console.error('Failed to index imported issues:', err);
  }
}

interface IndexedIssue {
  id: number;
  project_id: number;
  issue_key: string;
  summary: string;
  description: string;
  updated_at: string;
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
    sourceKey: sourceKeyOf(get('source_key')),
    issue: sourceKeyOf(get('issue')),
    comment: sourceKeyOf(get('comment')),
    filename:
      text(get('filename'))
        .replace(/\p{Cc}/gu, '')
        .trim()
        .slice(0, 255) || 'file.bin',
    contentType: text(get('content_type')).trim().slice(0, 255),
    uploadedAt: text(get('uploaded_at')).trim(),
    ownerRef: sourceKeyOf(get('owner_ref')),
  };
  if (!input.sourceKey || !input.issue) return error('source_key と issue を指定してください', 400, 'VALIDATION_ERROR');
  return keyTooLong(input.sourceKey, input.issue, input.comment, input.ownerRef) ?? input;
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
async function attachmentTarget(
  db: D1Database,
  record: ImportRecord,
  input: AttachmentInput,
  extra: D1PreparedStatement[] = []
): Promise<{ target: AttachmentTarget; extraResults: D1Result[] }> {
  const projectId = record.project_id;
  const stmts: D1PreparedStatement[] = [
    db
      .prepare("SELECT 1 AS found FROM import_refs WHERE project_id = ? AND kind = 'attachment' AND source_key = ?")
      .bind(projectId, input.sourceKey),
    db
      .prepare(
        "SELECT i.id AS issue_id FROM import_refs r LEFT JOIN issues i ON i.id = r.target_id WHERE r.project_id = ? AND r.kind = 'issue' AND r.source_key = ?"
      )
      .bind(projectId, input.issue),
  ];
  const hasComment = input.comment !== '';
  if (hasComment) {
    stmts.push(
      db
        .prepare(
          "SELECT c.id, c.issue_id FROM import_refs r JOIN issue_comments c ON c.id = r.target_id WHERE r.project_id = ? AND r.kind = 'comment' AND r.source_key = ?"
        )
        .bind(projectId, input.comment)
    );
  }
  const extraStart = stmts.length;
  stmts.push(...extra);
  const res = await db.batch(stmts);
  const [done, issue] = res;
  const extraResults = res.slice(extraStart);
  if (done.results.length > 0) return { target: { skip: true }, extraResults };
  const issueRow = issue.results[0] as { issue_id: number | null } | undefined;
  if (!issueRow) return { target: { missing: true }, extraResults };
  if (issueRow.issue_id === null) return { target: { skip: true }, extraResults };
  const commentRow = hasComment ? (res[2].results[0] as { id: number; issue_id: number } | undefined) : undefined;
  return {
    target: { issueId: issueRow.issue_id, commentId: commentRow?.issue_id === issueRow.issue_id ? commentRow.id : null },
    extraResults,
  };
}

const skipped = () => json({ skipped: true });
const issueMissing = () => error('添付先の課題が取り込まれていません', 404, 'IMPORT_ISSUE_NOT_FOUND');
const storageKey = (record: ImportRecord, filename: string) =>
  `${record.project_key}/${Date.now()}-${randomHex(6)}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * Records a stored file as an attachment of its issue, with its link at the end of its comment when it has one.
 * `cleanup` runs when that fails or the import finished meanwhile, so a retry starts from nothing.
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
  const open = openSql(record);
  const stmts = [
    db
      .prepare(
        `INSERT INTO attachments (project_id, issue_id, folder_path, is_shared_file, is_folder, filename, content_type, size_bytes, r2_key, uploaded_by, created_at)
         SELECT ?, ?, '/', 0, 0, ?, ?, ?, ?, ?, ? WHERE ${open}`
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
        `INSERT INTO import_refs (project_id, kind, source_key, target_id)
         SELECT ?, 'attachment', ?, (SELECT MAX(id) FROM attachments WHERE issue_id = ?) WHERE ${open}`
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
             || ?1 || (SELECT MAX(id) FROM attachments WHERE issue_id = ?2) || '/download)' WHERE id = ?3 AND ${open}`
        )
        .bind(opening, issueId, commentId)
    );
  }
  stmts.push(db.prepare(`SELECT ${open} AS open`));
  let res: D1Result[];
  try {
    res = await db.batch(stmts);
  } catch (err) {
    await cleanup();
    throw err;
  }
  if (!(res[res.length - 1].results[0] as { open: number }).open) {
    await cleanup();
    return importFinished();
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
  const { target } = await attachmentTarget(env.DB, record, input);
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
  const findStmt = () =>
    env.DB.prepare('SELECT id, parts_json FROM import_uploads WHERE import_id = ? AND source_key = ?').bind(record.id, input.sourceKey);
  const { target, extraResults } = await attachmentTarget(env.DB, record, input, [findStmt()]);
  if ('skip' in target) return skipped();
  if ('missing' in target) return issueMissing();

  const started = extraResults[0].results[0] as Pick<UploadRow, 'id' | 'parts_json'> | undefined;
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
  const other = await findStmt().first<Pick<UploadRow, 'id' | 'parts_json'>>();
  return other ? uploadAnswer(other) : error('アップロードを始められませんでした', 409, 'IMPORT_UPLOAD_CONFLICT');
}

/** R2's error code for a multipart upload it no longer holds: aborted, completed, or expired. */
const NO_SUCH_UPLOAD = 10024;
const isUploadGone = (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: unknown }).code === NO_SUCH_UPLOAD;
const uploadNotFound = () => error('アップロードが見つかりません', 404, 'IMPORT_UPLOAD_NOT_FOUND');

/**
 * Forgets an upload R2 no longer holds, with any file a completion whose answer was lost left behind, so the next start
 * of the same attachment begins a new upload.
 */
async function forgetGoneUpload(env: Pick<Env, 'DB' | 'STORAGE'>, upload: Pick<UploadRow, 'id' | 'r2_key'>): Promise<Response> {
  await env.STORAGE.delete(upload.r2_key);
  await env.DB.prepare('DELETE FROM import_uploads WHERE id = ?').bind(upload.id).run();
  return uploadNotFound();
}

/**
 * Aborts the unfinished uploads `where` picks, and forgets each once R2 has aborted it or holds it no more. One R2 fails
 * to abort is kept, so finishing again tries it again; R2 also aborts what is left unfinished by itself after 7 days.
 */
export async function abortUploads(env: Pick<Env, 'DB' | 'STORAGE'>, where: string, ...binds: unknown[]): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT id, r2_key, upload_id FROM import_uploads WHERE ${where}`)
    .bind(...binds)
    .all<Pick<UploadRow, 'id' | 'r2_key' | 'upload_id'>>();
  const aborted: number[] = [];
  for (const u of results) {
    try {
      await env.STORAGE.resumeMultipartUpload(u.r2_key, u.upload_id).abort();
      aborted.push(u.id);
    } catch (err) {
      if (isUploadGone(err)) aborted.push(u.id);
      else console.error('Failed to abort an unfinished import upload:', err);
    }
  }
  if (aborted.length > 0) {
    await env.DB.prepare('DELETE FROM import_uploads WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(aborted)).run();
  }
}

async function findUpload(db: D1Database, record: ImportRecord, rawId: string | null): Promise<UploadRow | Response> {
  const row =
    rawId === null
      ? null
      : await db.prepare('SELECT * FROM import_uploads WHERE id = ? AND import_id = ?').bind(Number(rawId), record.id).first<UploadRow>();
  return row ?? uploadNotFound();
}

/**
 * Stores one part of a large attachment. Every part but the last is `PART_SIZE` long and the last holds the rest, as R2
 * joins them. Sending a part again replaces it.
 */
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
  const expected = partNumber < partCount ? PART_SIZE : upload.size_bytes - PART_SIZE * (partCount - 1);
  if (size !== expected) return error(`パート ${partNumber} は ${expected} バイトで送ってください`, 400, 'VALIDATION_ERROR');
  let part: R2UploadedPart;
  try {
    part = await env.STORAGE.resumeMultipartUpload(upload.r2_key, upload.upload_id).uploadPart(
      partNumber,
      request.body ?? new Uint8Array(0)
    );
  } catch (err) {
    if (isUploadGone(err)) return forgetGoneUpload(env, upload);
    throw err;
  }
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
  const present = new Set(parts.map((p) => p.partNumber));
  const missing = Array.from({ length: partCount }, (_, i) => i + 1).filter((n) => !present.has(n));
  if (missing.length > 0) return error(`まだ送られていないパートがあります: ${missing.join(', ')}`, 400, 'IMPORT_PARTS_MISSING');

  const meta = safeJsonParse(upload.meta_json, {}) as RequestBody;
  const input = attachmentInput((name) => (name === 'source_key' ? upload.source_key : meta[name]));
  if (input instanceof Response) return input;
  const r2Upload = env.STORAGE.resumeMultipartUpload(upload.r2_key, upload.upload_id);
  const forget = env.DB.prepare('DELETE FROM import_uploads WHERE id = ?').bind(upload.id);
  const { target } = await attachmentTarget(env.DB, record, input);
  if ('skip' in target || 'missing' in target) {
    await abortUploads(env, 'id = ?', upload.id);
    return 'skip' in target ? skipped() : issueMissing();
  }
  let object: R2Object;
  try {
    object = await r2Upload.complete(parts);
  } catch (err) {
    if (!isUploadGone(err)) throw err;
    // A completion whose answer was lost leaves the whole file in place, and it is recorded as that completion would be.
    const held = await env.STORAGE.head(upload.r2_key);
    if (held?.size !== upload.size_bytes) return forgetGoneUpload(env, upload);
    object = held;
  }
  if (object.size !== upload.size_bytes) {
    await env.STORAGE.delete(upload.r2_key);
    await forget.run();
    return error(`ファイルが ${upload.size_bytes} バイトではありませんでした`, 400, 'IMPORT_UPLOAD_SIZE_MISMATCH');
  }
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
 * from, and uploads left unfinished are aborted. Calling it again changes nothing more, but for an abort that failed.
 */
export async function finishImport(
  env: Pick<Env, 'DB' | 'STORAGE'>,
  importer: AuthUser,
  record: ImportRecord,
  body: RequestBody
): Promise<Response> {
  const db = env.DB;
  await abortUploads(env, 'import_id = ?', record.id);

  const notes = list(body.notes)
    .map((n) => text(n).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 100);
  const label = sourceLabel(record.source);
  // The counts come from the same statement that closes the import, so a write that lands before it is counted and
  // one after it writes nothing (see `openSql`). The Home page takes them from the summary that statement saved.
  const counted = (kind: string) => `(SELECT COUNT(*) FROM import_refs WHERE project_id = ?2 AND kind = '${kind}')`;
  const [closed] = await db.batch([
    db
      .prepare(
        `UPDATE import_sources SET status = 'done', updated_at = ?3,
           summary_json = json_object('issues', ${counted('issue')}, 'comments', ${counted('comment')}, 'attachments', ${counted('attachment')})
         WHERE id = ?1 RETURNING summary_json`
      )
      .bind(record.id, record.project_id, nowSql()),
    db
      .prepare(
        'UPDATE projects SET issue_seq = MAX(issue_seq, (SELECT COALESCE(MAX(key_id), 0) FROM issues WHERE project_id = ?1)) WHERE id = ?1'
      )
      .bind(record.project_id),
    db
      .prepare(
        `INSERT OR IGNORE INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by)
         SELECT project_id, 'Home', ?2 || json_extract(summary_json, '$.issues') || ?3 || json_extract(summary_json, '$.comments')
                || ?4 || json_extract(summary_json, '$.attachments') || ?5, '[]', 1, ?6, ?6
           FROM import_sources WHERE id = ?1`
      )
      .bind(
        record.id,
        [
          `# ${record.project_name}`,
          '',
          `${label} から移行したプロジェクトです。`,
          '',
          `- 取り込んだ日: ${nowSql().slice(0, 10)}`,
          `- 取り込み元: ${label}`,
          '- 課題: ',
        ].join('\n'),
        ' 件\n- コメント: ',
        ' 件\n- 添付ファイル: ',
        [' 件', ...(notes.length > 0 ? ['', '## 取り込まなかったもの', '', ...notes.map((n) => `- ${n}`)] : [])].join('\n'),
        importer.id
      ),
  ]);
  const summary = safeJsonParse((closed.results[0] as { summary_json: string }).summary_json, {});
  return json({ import_id: record.id, status: 'done', project: projectOf(record), summary });
}
