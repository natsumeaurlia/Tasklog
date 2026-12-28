import { and, eq, notExists, sql } from 'drizzle-orm';
import { orm, rawBatchItem } from './orm.ts';
import { documents, issues, searchIndexMeta } from './schema.ts';

export type SearchEntityType = 'issue' | 'wiki' | 'document';

export interface SearchIndexEntry {
  entityType: SearchEntityType;
  entityId: number;
  projectId: number;
  entityKey?: string;
  title: string;
  body: string;
  updatedAt: string;
  isInternal?: number;
}

export interface BuildFtsQueryOptions {
  /** Enable trailing prefix matching on word runs (default true). */
  prefix?: boolean;
  /** Enable trailing prefix matching on multi-run phrases ending in an ASCII/word token (default false). */
  prefixPhrase?: boolean;
}

export interface TextRun {
  kind: 'cjk' | 'word';
  text: string;
}

const MAX_INDEX_TEXT_CHARS = 16_000;
const MAX_SNIPPET_CHARS = 220;
const MAX_QUERY_CHARS = 200;
const MAX_QUERY_CLAUSES = 16;
const UPSERT_CHUNK_SIZE = 10;
const DEFAULT_BACKFILL_LIMIT = 50;
const UNICODE_LETTER_OR_NUM = /[\p{L}\p{N}]/u;

interface VerifiedState {
  epoch: number;
  issueMin: number | null;
  issueMax: number | null;
  metaIssueMin: number | null;
  metaIssueMax: number | null;
  wikiMin: number | null;
  wikiMax: number | null;
  metaWikiMin: number | null;
  metaWikiMax: number | null;
  docMin: number | null;
  docMax: number | null;
  metaDocMin: number | null;
  metaDocMax: number | null;
}

/** Tracks D1 handles whose pre-existing rows have already been confirmed indexed at an `import_epoch`. */
const verifiedDbs = new WeakMap<D1Database, VerifiedState>();

function isCjkOrKanaCode(code: number): boolean {
  return (
    (code >= 0x3041 && code <= 0x3096) ||
    code === 0x30fc ||
    (code >= 0x3005 && code <= 0x3007) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

function isAsciiAlnumCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a);
}

/**
 * Normalizes Japanese and Latin text for width-insensitive, case-insensitive,
 * and katakana/hiragana-equivalent matching.
 */
export function normalizeJapanese(text: string): string {
  if (!text) return '';
  const nfkc = text.normalize('NFKC').toLowerCase();
  let out = '';
  let lastSlice = 0;
  for (let i = 0; i < nfkc.length; i++) {
    const code = nfkc.charCodeAt(i);
    if (code >= 0x30a1 && code <= 0x30f6) {
      if (i > lastSlice) out += nfkc.slice(lastSlice, i);
      out += String.fromCharCode(code - 0x60);
      lastSlice = i + 1;
    }
  }
  if (lastSlice === 0) return nfkc;
  if (lastSlice < nfkc.length) out += nfkc.slice(lastSlice);
  return out;
}

/** Segments already-normalized text into CJK/kana runs and alphanumeric/word runs, dropping punctuation. */
export function segmentNormalizedRuns(normalized: string): TextRun[] {
  const runs: TextRun[] = [];
  let kind: 'cjk' | 'word' | null = null;
  let start = 0;

  const flush = (end: number) => {
    if (kind !== null && end > start) {
      runs.push({ kind, text: normalized.slice(start, end) });
    }
    kind = null;
  };

  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    let nextKind: 'cjk' | 'word' | null = null;
    if (isAsciiAlnumCode(code)) {
      nextKind = 'word';
    } else if (isCjkOrKanaCode(code)) {
      nextKind = 'cjk';
    } else if (code > 0x7f && UNICODE_LETTER_OR_NUM.test(normalized[i])) {
      nextKind = 'word';
    }

    if (nextKind !== kind) {
      flush(i);
      if (nextKind !== null) {
        kind = nextKind;
        start = i;
      }
    }
  }
  flush(normalized.length);
  return runs;
}

export function cjkBigrams(text: string): string[] {
  if (text.length <= 1) return text ? [text] : [];
  const out: string[] = [];
  for (let i = 0; i < text.length - 1; i++) {
    out.push(text.slice(i, i + 2));
  }
  return out;
}

/**
 * Produces space-separated FTS5 tokens for `unicode61`:
 * - Overlapping bigrams for CJK/kana runs of length >= 2 (accurate 2-char Japanese matching)
 * - Intact alphanumeric/Latin word runs
 * - Trailing unigrams appended after main tokens so 1-char CJK prefix queries match end-of-run kanji
 *   without breaking phrase adjacency between adjacent runs.
 */
export function tokenizeJapaneseForFts(text: string): string {
  if (!text) return '';
  const bounded = text.length > MAX_INDEX_TEXT_CHARS ? text.slice(0, MAX_INDEX_TEXT_CHARS) : text;
  const normalized = normalizeJapanese(bounded);
  const runs = segmentNormalizedRuns(normalized);
  if (runs.length === 0) return '';

  const mainTokens: string[] = [];
  const trailingUnigrams = new Set<string>();

  for (const run of runs) {
    if (run.kind === 'word') {
      mainTokens.push(run.text);
      continue;
    }
    if (run.text.length === 1) {
      mainTokens.push(run.text);
    } else {
      for (let i = 0; i < run.text.length - 1; i++) {
        mainTokens.push(run.text.slice(i, i + 2));
      }
      trailingUnigrams.add(run.text.slice(-1));
    }
  }

  if (trailingUnigrams.size === 0) return mainTokens.join(' ');
  return `${mainTokens.join(' ')} ${[...trailingUnigrams].join(' ')}`;
}

/**
 * Builds a safe SQLite FTS5 MATCH expression from arbitrary user input.
 * Every emitted token is double-quoted and contains only allowlisted letter/number characters,
 * preventing FTS5 syntax errors and operator injection (`"`, `*`, `OR`, `NEAR`, `-`, `()`, `:`).
 * Returns null when the input contains no searchable characters.
 */
export function buildFtsQuery(rawQuery: string, opts: BuildFtsQueryOptions = {}): string | null {
  const prefix = opts.prefix ?? true;
  const prefixPhrase = opts.prefixPhrase ?? false;
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;

  const normalized = normalizeJapanese(trimmed.length > MAX_QUERY_CHARS ? trimmed.slice(0, MAX_QUERY_CHARS) : trimmed);
  const chunks = normalized.split(/\s+/).filter(Boolean);
  const clauses: string[] = [];

  for (const chunk of chunks) {
    if (clauses.length >= MAX_QUERY_CLAUSES) break;
    const runs = segmentNormalizedRuns(chunk);
    if (runs.length === 0) continue;

    if (runs.length === 1) {
      const [only] = runs;
      if (only.kind === 'word') {
        clauses.push(prefix ? `"${only.text}"*` : `"${only.text}"`);
      } else if (only.text.length === 1) {
        clauses.push(`"${only.text}"*`);
      } else {
        clauses.push(`"${cjkBigrams(only.text).join(' ')}"`);
      }
      continue;
    }

    const hasSingleCjk = runs.some((r) => r.kind === 'cjk' && r.text.length === 1);
    if (hasSingleCjk) {
      for (let idx = 0; idx < runs.length; idx++) {
        if (clauses.length >= MAX_QUERY_CLAUSES) break;
        const run = runs[idx];
        const isLast = idx === runs.length - 1;
        if (run.kind === 'word') {
          clauses.push(prefix && isLast ? `"${run.text}"*` : `"${run.text}"`);
        } else if (run.text.length === 1) {
          clauses.push(`"${run.text}"*`);
        } else {
          clauses.push(`"${cjkBigrams(run.text).join(' ')}"`);
        }
      }
      continue;
    }

    const phraseTokens: string[] = [];
    for (const run of runs) {
      if (run.kind === 'word') {
        phraseTokens.push(run.text);
      } else {
        phraseTokens.push(...cjkBigrams(run.text));
      }
    }
    const lastRun = runs[runs.length - 1];
    const usePhrasePrefix = prefixPhrase && lastRun.kind === 'word';
    clauses.push(usePhrasePrefix ? `"${phraseTokens.join(' ')}"*` : `"${phraseTokens.join(' ')}"`);
  }

  if (clauses.length === 0) return null;
  return clauses.join(' ');
}

/** Matches every whitespace-separated term of `rawQuery` against `text` after Japanese normalization. */
export function matchesNormalizedQuery(rawQuery: string, text: string): boolean {
  const terms = normalizeJapanese(rawQuery.trim()).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return false;
  const target = normalizeJapanese(text);
  return terms.every((term) => target.includes(term));
}

/** LIKE pattern that matches `text` literally anywhere, for use with `ESCAPE '\\'`. */
export function containsLikePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** Strips basic Markdown markup and collapses whitespace for compact search result previews. */
export function makeSnippetSource(raw: string): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`#>*_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= MAX_SNIPPET_CHARS) return cleaned;
  return cleaned.slice(0, MAX_SNIPPET_CHARS).trimEnd();
}

function buildIndexedPayload(entry: SearchIndexEntry): {
  entityKey: string;
  title: string;
  snippetSource: string;
  isInternal: number;
  titleTokens: string;
  bodyTokens: string;
} {
  const entityKey = (entry.entityKey || '').trim();
  const title = entry.title || '';
  const titleSource = entityKey ? `${entityKey} ${title}` : title;
  return {
    entityKey,
    title,
    snippetSource: makeSnippetSource(entry.body || ''),
    isInternal: entry.isInternal ? 1 : 0,
    titleTokens: tokenizeJapaneseForFts(titleSource),
    bodyTokens: tokenizeJapaneseForFts(entry.body || ''),
  };
}

function upsertMeta(db: D1Database, items: { entry: SearchIndexEntry; payload: ReturnType<typeof buildIndexedPayload> }[]) {
  return orm(db)
    .insert(searchIndexMeta)
    .values(
      items.map(({ entry, payload }) => ({
        entity_type: entry.entityType,
        entity_id: entry.entityId,
        project_id: entry.projectId,
        entity_key: payload.entityKey,
        title: payload.title,
        snippet_source: payload.snippetSource,
        is_internal: payload.isInternal,
        updated_at: entry.updatedAt,
      }))
    )
    .onConflictDoUpdate({
      target: [searchIndexMeta.entity_type, searchIndexMeta.entity_id],
      set: {
        project_id: sql`excluded.project_id`,
        entity_key: sql`excluded.entity_key`,
        title: sql`excluded.title`,
        snippet_source: sql`excluded.snippet_source`,
        is_internal: sql`excluded.is_internal`,
        updated_at: sql`excluded.updated_at`,
      },
    });
}

/** Upserts a single entity into `search_index_meta` and `search_index_fts`. */
export async function upsertSearchIndex(db: D1Database, entry: SearchIndexEntry): Promise<void> {
  const p = buildIndexedPayload(entry);
  const meta = await upsertMeta(db, [{ entry, payload: p }])
    .returning({ id: searchIndexMeta.id })
    .get();

  await db.batch([
    db.prepare('DELETE FROM search_index_fts WHERE rowid = ?').bind(meta.id),
    db
      .prepare('INSERT INTO search_index_fts (rowid, title_tokens, body_tokens) VALUES (?, ?, ?)')
      .bind(meta.id, p.titleTokens, p.bodyTokens),
  ]);
}

/** Upserts a batch of entries using multi-row statements bounded below D1's 100-param limit. */
export async function upsertSearchIndexBatch(db: D1Database, entries: SearchIndexEntry[]): Promise<void> {
  for (let offset = 0; offset < entries.length; offset += UPSERT_CHUNK_SIZE) {
    const chunk = entries.slice(offset, offset + UPSERT_CHUNK_SIZE);
    const payloads = chunk.map((e) => ({ entry: e, payload: buildIndexedPayload(e) }));

    const metaRows = await upsertMeta(db, payloads).returning({
      id: searchIndexMeta.id,
      entity_type: searchIndexMeta.entity_type,
      entity_id: searchIndexMeta.entity_id,
    });

    const idByKey = new Map<string, number>();
    for (const row of metaRows) {
      idByKey.set(`${row.entity_type}:${row.entity_id}`, row.id);
    }

    const rowIds: number[] = [];
    const ftsPlaceholders: string[] = [];
    const ftsParams: (string | number)[] = [];
    for (const { entry, payload } of payloads) {
      const rowId = idByKey.get(`${entry.entityType}:${entry.entityId}`);
      if (rowId === undefined) continue;
      rowIds.push(rowId);
      ftsPlaceholders.push('(?, ?, ?)');
      ftsParams.push(rowId, payload.titleTokens, payload.bodyTokens);
    }

    if (rowIds.length > 0) {
      await db.batch([
        db.prepare('DELETE FROM search_index_fts WHERE rowid IN (SELECT value FROM json_each(?))').bind(JSON.stringify(rowIds)),
        db
          .prepare(`INSERT INTO search_index_fts (rowid, title_tokens, body_tokens) VALUES ${ftsPlaceholders.join(', ')}`)
          .bind(...ftsParams),
      ]);
    }
  }
}

/** Removes one entity from both `search_index_fts` and `search_index_meta`. */
export async function deleteSearchIndex(db: D1Database, entityType: SearchEntityType, entityId: number): Promise<void> {
  const existing = await orm(db)
    .select({ id: searchIndexMeta.id })
    .from(searchIndexMeta)
    .where(and(eq(searchIndexMeta.entity_type, entityType), eq(searchIndexMeta.entity_id, entityId)))
    .get();
  if (!existing) return;
  await db.batch([
    db.prepare('DELETE FROM search_index_fts WHERE rowid = ?').bind(existing.id),
    rawBatchItem(db, orm(db).delete(searchIndexMeta).where(eq(searchIndexMeta.id, existing.id))).statement,
  ]);
}

/** Removes all indexed entities belonging to a project before the project row is deleted. */
export async function deleteProjectSearchIndex(db: D1Database, projectId: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM search_index_fts WHERE rowid IN (SELECT id FROM search_index_meta WHERE project_id = ?)').bind(projectId),
    rawBatchItem(db, orm(db).delete(searchIndexMeta).where(eq(searchIndexMeta.project_id, projectId))).statement,
  ]);
}

/** Removes index rows for documents in `projectId` that were deleted directly or via parent cascade. */
export async function pruneProjectDocumentSearchIndex(db: D1Database, projectId: number): Promise<void> {
  const q = orm(db);
  const stale = await q
    .select({ id: searchIndexMeta.id })
    .from(searchIndexMeta)
    .where(
      and(
        eq(searchIndexMeta.project_id, projectId),
        eq(searchIndexMeta.entity_type, 'document'),
        notExists(
          q
            .select({ one: sql`1` })
            .from(documents)
            .where(eq(documents.id, searchIndexMeta.entity_id))
        )
      )
    );
  if (stale.length === 0) return;
  const idsJson = JSON.stringify(stale.map((r) => r.id));
  await db.batch([
    db.prepare('DELETE FROM search_index_fts WHERE rowid IN (SELECT value FROM json_each(?))').bind(idsJson),
    rawBatchItem(db, q.delete(searchIndexMeta).where(sql`${searchIndexMeta.id} IN (SELECT value FROM json_each(${idsJson}))`)).statement,
  ]);
}

/** Updates only `updated_at` in `search_index_meta` when an issue edit changed non-text fields. */
export async function touchIssueSearchUpdatedAt(db: D1Database, issueId: number, updatedAt: string): Promise<void> {
  await orm(db)
    .update(searchIndexMeta)
    .set({ updated_at: updatedAt })
    .where(and(eq(searchIndexMeta.entity_type, 'issue'), eq(searchIndexMeta.entity_id, issueId)));
}

interface RawCommentRow {
  issue_id: number;
  content: string;
  is_internal?: number | null;
}

interface RawIssueIndexRow {
  id: number;
  project_id: number;
  issue_key: string;
  summary: string;
  description: string | null;
  updated_at: string;
}

interface RawWikiIndexRow {
  id: number;
  project_id: number;
  name: string;
  content: string | null;
  updated_at: string;
  is_internal?: number | null;
}

interface RawDocumentIndexRow {
  id: number;
  project_id: number;
  title: string;
  content: string | null;
  updated_at: string;
}

/**
 * Re-indexes one issue together with its public comments.
 * Comments carrying `is_internal = 1` are excluded from the search body automatically when present.
 */
export async function reindexIssue(db: D1Database, issueId: number): Promise<void> {
  const { id, project_id, issue_key, summary, description, updated_at } = issues;
  const issueItem = rawBatchItem(
    db,
    orm(db).select({ id, project_id, issue_key, summary, description, updated_at }).from(issues).where(eq(issues.id, issueId))
  );
  const [issueRes, commentRes] = await db.batch([
    issueItem.statement,
    db.prepare("SELECT * FROM issue_comments WHERE issue_id = ? AND content != '' ORDER BY id ASC LIMIT 200").bind(issueId),
  ]);

  const issue = issueItem.rows(issueRes).at(0);
  if (!issue) {
    await deleteSearchIndex(db, 'issue', issueId);
    return;
  }

  const comments = (commentRes.results as RawCommentRow[])
    .filter((cm) => !cm.is_internal && cm.content)
    .map((cm) => cm.content)
    .join('\n');
  const p = buildIndexedPayload({
    entityType: 'issue',
    entityId: issue.id,
    projectId: issue.project_id,
    entityKey: issue.issue_key,
    title: issue.summary,
    body: [issue.description, comments].filter(Boolean).join('\n'),
    updatedAt: issue.updated_at,
  });
  // Comment edits (including visibility changes) need not advance the issue
  // timestamp. Compare the public text used for tokenization at commit time.
  // Only the successful metadata writer can replace the corresponding FTS row.
  await db.batch([
    db
      .prepare(
        `INSERT INTO search_index_meta(entity_type,entity_id,project_id,entity_key,title,snippet_source,is_internal,updated_at)
       SELECT 'issue',i.id,i.project_id,i.issue_key,i.summary,?,0,i.updated_at
       FROM issues i WHERE i.id=? AND i.project_id=? AND i.updated_at=? AND i.summary=? AND i.description IS ? AND i.issue_key=?
         AND COALESCE((SELECT group_concat(content,char(10)) FROM (
           SELECT content,is_internal FROM issue_comments WHERE issue_id=? AND content!='' ORDER BY id LIMIT 200
         ) WHERE COALESCE(is_internal,0)=0),'')=?
       ON CONFLICT(entity_type,entity_id) DO UPDATE SET project_id=excluded.project_id,entity_key=excluded.entity_key,
       title=excluded.title,snippet_source=excluded.snippet_source,is_internal=0,updated_at=excluded.updated_at`
      )
      .bind(
        p.snippetSource,
        issue.id,
        issue.project_id,
        issue.updated_at,
        issue.summary,
        issue.description,
        issue.issue_key,
        issue.id,
        comments
      ),
    db
      .prepare(
        `INSERT OR REPLACE INTO search_index_fts(rowid,title_tokens,body_tokens)
      SELECT id,?,? FROM search_index_meta WHERE entity_type='issue' AND entity_id=? AND changes()=1`
      )
      .bind(p.titleTokens, p.bodyTokens, issue.id),
  ]);
}

// Without an active import the rowid gives the boundary directly. Otherwise seek once
// per published project, so a large unfinished import never becomes a scan of its rows.
function publishedBound(table: 'issues' | 'wikis' | 'documents', aggregate: 'MIN' | 'MAX') {
  return `CASE WHEN EXISTS (SELECT 1 FROM projects WHERE importing = 1)
    THEN (SELECT ${aggregate}((SELECT ${aggregate}(id) FROM ${table} WHERE project_id = p.id)) FROM projects p WHERE p.importing = 0)
    ELSE (SELECT ${aggregate}(id) FROM ${table}) END`;
}

const BACKFILL_BOUNDS = `
  ${publishedBound('issues', 'MIN')} AS issue_min,
  ${publishedBound('issues', 'MAX')} AS issue_max,
  (SELECT entity_id FROM search_index_meta WHERE entity_type = 'issue' ORDER BY entity_id ASC LIMIT 1) AS meta_issue_min,
  (SELECT entity_id FROM search_index_meta WHERE entity_type = 'issue' ORDER BY entity_id DESC LIMIT 1) AS meta_issue_max,
  ${publishedBound('wikis', 'MIN')} AS wiki_min,
  ${publishedBound('wikis', 'MAX')} AS wiki_max,
  (SELECT entity_id FROM search_index_meta WHERE entity_type = 'wiki' ORDER BY entity_id ASC LIMIT 1) AS meta_wiki_min,
  (SELECT entity_id FROM search_index_meta WHERE entity_type = 'wiki' ORDER BY entity_id DESC LIMIT 1) AS meta_wiki_max,
  ${publishedBound('documents', 'MIN')} AS doc_min,
  ${publishedBound('documents', 'MAX')} AS doc_max,
  (SELECT entity_id FROM search_index_meta WHERE entity_type = 'document' ORDER BY entity_id ASC LIMIT 1) AS meta_doc_min,
  (SELECT entity_id FROM search_index_meta WHERE entity_type = 'document' ORDER BY entity_id DESC LIMIT 1) AS meta_doc_max,
  (SELECT import_epoch FROM space_settings WHERE id = 1) AS import_epoch`;

interface BoundaryCheckRow {
  issue_min: number | null;
  issue_max: number | null;
  meta_issue_min: number | null;
  meta_issue_max: number | null;
  wiki_min: number | null;
  wiki_max: number | null;
  meta_wiki_min: number | null;
  meta_wiki_max: number | null;
  doc_min: number | null;
  doc_max: number | null;
  meta_doc_min: number | null;
  meta_doc_max: number | null;
  import_epoch: number;
}

interface CountCheckRow extends BoundaryCheckRow {
  total_issues: number;
  indexed_issues: number;
  total_wikis: number;
  indexed_wikis: number;
  total_docs: number;
  indexed_docs: number;
}

function verifiedFromBounds(row: BoundaryCheckRow): VerifiedState {
  return {
    epoch: row.import_epoch,
    issueMin: row.issue_min,
    issueMax: row.issue_max,
    metaIssueMin: row.meta_issue_min,
    metaIssueMax: row.meta_issue_max,
    wikiMin: row.wiki_min,
    wikiMax: row.wiki_max,
    metaWikiMin: row.meta_wiki_min,
    metaWikiMax: row.meta_wiki_max,
    docMin: row.doc_min,
    docMax: row.doc_max,
    metaDocMin: row.meta_doc_min,
    metaDocMax: row.meta_doc_max,
  };
}

function boundaryMismatch(srcMin: number | null, srcMax: number | null, metaMin: number | null, metaMax: number | null): boolean {
  if (srcMax === null) return false;
  if (metaMax === null || metaMin === null) return true;
  if (srcMax > metaMax) return true;
  if (srcMin !== null && srcMin < metaMin) return true;
  return false;
}

/**
 * Ensures pre-existing or directly-inserted rows in `issues`, `wikis`, and `documents`
 * are indexed into `search_index_meta` and `search_index_fts` without requiring manual scripts.
 * Work is strictly bounded by `maxRows` so Cloudflare Workers CPU and D1 query limits are respected.
 */
export async function ensureSearchIndexBackfilled(db: D1Database, opts: { maxRows?: number } = {}): Promise<number> {
  const maxRows = Math.max(1, Math.min(opts.maxRows ?? DEFAULT_BACKFILL_LIMIT, 200));

  let needIssues = false;
  let needWikis = false;
  let needDocs = false;
  let verifiedState: VerifiedState | undefined;
  const cached = verifiedDbs.get(db);
  let usedBoundary = cached !== undefined;

  if (usedBoundary && cached) {
    const row = await db.prepare(`SELECT ${BACKFILL_BOUNDS}`).first<BoundaryCheckRow>();
    if (!row) return 0;
    if (row.import_epoch !== cached.epoch) {
      verifiedDbs.delete(db);
      usedBoundary = false;
    } else {
      verifiedState = verifiedFromBounds(row);
      const issueSame =
        row.issue_min === cached.issueMin &&
        row.issue_max === cached.issueMax &&
        row.meta_issue_min === cached.metaIssueMin &&
        row.meta_issue_max === cached.metaIssueMax;
      const wikiSame =
        row.wiki_min === cached.wikiMin &&
        row.wiki_max === cached.wikiMax &&
        row.meta_wiki_min === cached.metaWikiMin &&
        row.meta_wiki_max === cached.metaWikiMax;
      const docSame =
        row.doc_min === cached.docMin &&
        row.doc_max === cached.docMax &&
        row.meta_doc_min === cached.metaDocMin &&
        row.meta_doc_max === cached.metaDocMax;
      needIssues = !issueSame && boundaryMismatch(row.issue_min, row.issue_max, row.meta_issue_min, row.meta_issue_max);
      needWikis = !wikiSame && boundaryMismatch(row.wiki_min, row.wiki_max, row.meta_wiki_min, row.meta_wiki_max);
      needDocs = !docSame && boundaryMismatch(row.doc_min, row.doc_max, row.meta_doc_min, row.meta_doc_max);
      if (!needIssues && !needWikis && !needDocs) {
        if (!issueSame || !wikiSame || !docSame) verifiedDbs.set(db, verifiedState);
        return 0;
      }
    }
  }
  if (!usedBoundary) {
    const counts = await db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM issues) - (SELECT COUNT(*) FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.importing = 1) AS total_issues,
           (SELECT COUNT(*) FROM search_index_meta m JOIN issues e ON e.id = m.entity_id
              JOIN projects p ON p.id = e.project_id WHERE m.entity_type = 'issue' AND p.importing = 0) AS indexed_issues,
           (SELECT COUNT(*) FROM wikis) - (SELECT COUNT(*) FROM wikis w JOIN projects p ON p.id = w.project_id WHERE p.importing = 1) AS total_wikis,
           (SELECT COUNT(*) FROM search_index_meta m JOIN wikis e ON e.id = m.entity_id
              JOIN projects p ON p.id = e.project_id WHERE m.entity_type = 'wiki' AND p.importing = 0) AS indexed_wikis,
           (SELECT COUNT(*) FROM documents) - (SELECT COUNT(*) FROM documents d JOIN projects p ON p.id = d.project_id WHERE p.importing = 1) AS total_docs,
           (SELECT COUNT(*) FROM search_index_meta m JOIN documents e ON e.id = m.entity_id
              JOIN projects p ON p.id = e.project_id WHERE m.entity_type = 'document' AND p.importing = 0) AS indexed_docs,
           ${BACKFILL_BOUNDS}`
      )
      .first<CountCheckRow>();
    if (!counts) return 0;
    verifiedState = verifiedFromBounds(counts);
    needIssues = counts.indexed_issues < counts.total_issues;
    needWikis = counts.indexed_wikis < counts.total_wikis;
    needDocs = counts.indexed_docs < counts.total_docs;
    if (!needIssues && !needWikis && !needDocs) {
      verifiedDbs.set(db, verifiedState);
      return 0;
    }
  }

  let budget = maxRows;
  let hitLimit = false;
  const entries: SearchIndexEntry[] = [];

  if (needIssues && budget > 0) {
    const { results: missingIssues } = await db
      .prepare(
        `SELECT i.id, i.project_id, i.issue_key, i.summary, i.description, i.updated_at
           FROM issues i
           JOIN projects p ON p.id = i.project_id
          WHERE p.importing = 0
            AND NOT EXISTS (
            SELECT 1 FROM search_index_meta m WHERE m.entity_type = 'issue' AND m.entity_id = i.id
          )
          ORDER BY i.id ASC
          LIMIT ?`
      )
      .bind(budget + 1)
      .all<RawIssueIndexRow>();

    if (missingIssues.length > budget) {
      hitLimit = true;
      missingIssues.length = budget;
    }
    if (missingIssues.length > 0) {
      const issueIdsJson = JSON.stringify(missingIssues.map((i) => i.id));
      const { results: comments } = await db
        .prepare(
          `SELECT * FROM issue_comments
            WHERE issue_id IN (SELECT value FROM json_each(?)) AND content != ''
            ORDER BY id ASC`
        )
        .bind(issueIdsJson)
        .all<RawCommentRow>();

      const commentsByIssue = new Map<number, string[]>();
      for (const cm of comments) {
        if (cm.is_internal) continue;
        const list = commentsByIssue.get(cm.issue_id) ?? [];
        list.push(cm.content);
        commentsByIssue.set(cm.issue_id, list);
      }

      for (const issue of missingIssues) {
        const bodyParts: string[] = [];
        if (issue.description) bodyParts.push(issue.description);
        const cmList = commentsByIssue.get(issue.id);
        if (cmList) bodyParts.push(...cmList);
        entries.push({
          entityType: 'issue',
          entityId: issue.id,
          projectId: issue.project_id,
          entityKey: issue.issue_key,
          title: issue.summary,
          body: bodyParts.join('\n'),
          updatedAt: issue.updated_at,
        });
      }
      budget -= missingIssues.length;
    }
  }

  if (needWikis) {
    if (budget <= 0) {
      hitLimit = true;
    } else {
      const { results: missingWikis } = await db
        .prepare(
          `SELECT w.*
             FROM wikis w
             JOIN projects p ON p.id = w.project_id
            WHERE p.importing = 0
              AND NOT EXISTS (
              SELECT 1 FROM search_index_meta m WHERE m.entity_type = 'wiki' AND m.entity_id = w.id
            )
            ORDER BY w.id ASC
            LIMIT ?`
        )
        .bind(budget + 1)
        .all<RawWikiIndexRow>();

      if (missingWikis.length > budget) {
        hitLimit = true;
        missingWikis.length = budget;
      }
      for (const wiki of missingWikis) {
        entries.push({
          entityType: 'wiki',
          entityId: wiki.id,
          projectId: wiki.project_id,
          entityKey: wiki.name,
          title: wiki.name,
          body: wiki.content || '',
          updatedAt: wiki.updated_at,
          isInternal: wiki.is_internal ? 1 : 0,
        });
      }
      budget -= missingWikis.length;
    }
  }

  if (needDocs) {
    if (budget <= 0) {
      hitLimit = true;
    } else {
      const { results: missingDocs } = await db
        .prepare(
          `SELECT d.id, d.project_id, d.title, d.content, d.updated_at
             FROM documents d
             JOIN projects p ON p.id = d.project_id
            WHERE p.importing = 0
              AND NOT EXISTS (
              SELECT 1 FROM search_index_meta m WHERE m.entity_type = 'document' AND m.entity_id = d.id
            )
            ORDER BY d.id ASC
            LIMIT ?`
        )
        .bind(budget + 1)
        .all<RawDocumentIndexRow>();

      if (missingDocs.length > budget) {
        hitLimit = true;
        missingDocs.length = budget;
      }
      for (const doc of missingDocs) {
        entries.push({
          entityType: 'document',
          entityId: doc.id,
          projectId: doc.project_id,
          title: doc.title,
          body: doc.content || '',
          updatedAt: doc.updated_at,
        });
      }
      budget -= missingDocs.length;
    }
  }

  // A second handle can fill the gap between the check and the read. Never cache the stale bounds.
  verifiedDbs.delete(db);
  if (!entries.length) return 0;
  if (hitLimit) {
    try {
      await db.prepare('UPDATE space_settings SET import_epoch = import_epoch + 1 WHERE id = 1').run();
    } catch (err) {
      // A partial write without invalidation could hide the remaining gap from another handle.
      console.warn('Search index backfill deferred:', err);
      return 0;
    }
  }
  await upsertSearchIndexBatch(db, entries);
  if (!hitLimit && verifiedState) {
    const row = await db.prepare(`SELECT ${BACKFILL_BOUNDS}`).first<BoundaryCheckRow>();
    if (
      row &&
      row.import_epoch === verifiedState.epoch &&
      row.issue_min === verifiedState.issueMin &&
      row.issue_max === verifiedState.issueMax &&
      row.wiki_min === verifiedState.wikiMin &&
      row.wiki_max === verifiedState.wikiMax &&
      row.doc_min === verifiedState.docMin &&
      row.doc_max === verifiedState.docMax &&
      !boundaryMismatch(row.issue_min, row.issue_max, row.meta_issue_min, row.meta_issue_max) &&
      !boundaryMismatch(row.wiki_min, row.wiki_max, row.meta_wiki_min, row.meta_wiki_max) &&
      !boundaryMismatch(row.doc_min, row.doc_max, row.meta_doc_min, row.meta_doc_max)
    ) {
      verifiedDbs.set(db, verifiedFromBounds(row));
    }
  }
  return entries.length;
}
