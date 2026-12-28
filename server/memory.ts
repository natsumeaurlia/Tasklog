import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { SQLiteAsyncDialect } from 'drizzle-orm/sqlite-core';
import { redactFields } from '../spec/redact.ts';
import { mentionStatements } from './brain/entities.ts';
import { detectInstructionInjection, injectionWarning } from './brain/poisoning.ts';
import { brainSettings, privacyTerms, type BrainSettings } from './brain/settings.ts';
import { countUsage } from './brain/usage.ts';
import { LIVE_USER } from './connector/oauth.ts';
import { flushStorageDeletes } from './files.ts';
import { conflict, error, nowSql } from './http.ts';
import { getIssueByKeyOrId } from './issues.ts';
import { tokenizeJapaneseForFts } from './jp-search.ts';
import { orm } from './orm.ts';
import { isGuestRole, projectRole, visibleInternalWhere, visibleProjectsWhere } from './projects.ts';
import { orgSettings, sharedMemories } from './schema.ts';
import type {
  AuthUser,
  Env,
  MemoryAuthority,
  MemoryKind,
  MemoryLinkRelation,
  MemoryLinkTarget,
  MemoryScopeType,
  RequestBody,
  SharedMemoryRow,
} from './types.ts';

export type MemoryEnv = Pick<Env, 'DB' | 'AI_SEARCH' | 'AGENT_MEMORY' | 'VECTORIZE'> & { STORAGE?: Env['STORAGE']; AI?: Env['AI'] };

export const SCOPE_TYPES = ['personal', 'org', 'project', 'bot'] as const satisfies readonly MemoryScopeType[];
export const KINDS = ['handoff', 'decision', 'rule', 'exception', 'observation', 'denial'] as const satisfies readonly MemoryKind[];
export const AUTHORITIES = ['user_confirmed', 'candidate', 'system_observed'] as const satisfies readonly MemoryAuthority[];
const LINK_TARGETS = ['issue', 'wiki', 'document', 'memory'] as const satisfies readonly MemoryLinkTarget[];
const RELATIONS = [
  'derived_from',
  'implements',
  'observes',
  'evidenced_by',
  'supersedes',
  'contradicts',
] as const satisfies readonly MemoryLinkRelation[];
export const MAX_SCOPES = 8;
const MAX_LINKS = 20;
const dialect = new SQLiteAsyncDialect();

export class MemoryError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class MemoryConflict extends Error {
  current: unknown;
  constructor(current: unknown) {
    super('conflict');
    this.current = current;
  }
}

export async function answerMemory(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof MemoryError) return error(err.message, err.status, err.code);
    if (err instanceof MemoryConflict) return conflict({ memory: err.current });
    throw err;
  }
}

/** A share link reaches one project's issues only, never what the team remembers. */
export function denyLink(user: AuthUser) {
  if (user.link) throw new MemoryError('共有リンクでは共有メモリを使えません', 403, 'FORBIDDEN');
}

/** The id of a project named by key or id, or -1 for none, so an unknown key and a hidden one answer alike. */
export async function projectIdOf(db: D1Database, ref: unknown): Promise<number> {
  if (typeof ref !== 'string' && typeof ref !== 'number') return -1;
  const text = String(ref).trim();
  const row = await db
    .prepare('SELECT id FROM projects WHERE (project_key = upper(?) OR id = ?) AND importing = 0')
    .bind(text, /^\d+$/.test(text) ? Number(text) : -1)
    .first<{ id: number }>();
  return row?.id ?? -1;
}

const notFound = () => new MemoryError('共有メモリが見つかりません', 404, 'NOT_FOUND');

/** The memory id of a route, where `digitsParam` gave null for anything but digits. */
export function memoryIdOf(id: string | null): number {
  if (!id) throw notFound();
  return Number(id);
}
const forbidden = (message: string) => new MemoryError(message, 403, 'FORBIDDEN');
export const statement = (db: D1Database, query: SQL) => {
  const { sql: text, params } = dialect.sqlToQuery(query);
  return db.prepare(text).bind(...params);
};

type Scoped = Pick<SharedMemoryRow, 'scope_type' | 'project_id' | 'owner_user_id' | 'connector_grant_id' | 'is_internal'>;

/** The one audience a memory is for, as an opaque key. Readers are checked against the row itself, never against this text. */
export function scopeKeyOf(m: Scoped): string {
  if (m.scope_type === 'personal') return `personal-u${m.owner_user_id}`;
  if (m.scope_type === 'org') return 'org-internal';
  if (m.scope_type === 'project') return `project-p${m.project_id}-${m.is_internal ? 'internal' : 'shared'}`;
  return `bot-p${m.project_id}-g${m.connector_grant_id}`;
}

export const col = (name: string) => sql.raw(name);

/** Connections never read internal rows, whatever the role of the person who approved them. */
/** Versions saved while a memory was internal or before it was approved stay with the readers who could see them then. */
export function revisionVisible(user: AuthUser): SQL {
  return user.connector
    ? sql`r.is_internal = 0 AND r.status IN ('approved', 'superseded')`
    : visibleInternalWhere(user, col('sm.project_id'), col('r.is_internal'));
}

export function internalVisible(user: AuthUser, table: string): SQL {
  return user.connector
    ? sql`${col(table + '.is_internal')} = 0`
    : visibleInternalWhere(user, col(table + '.project_id'), col(table + '.is_internal'));
}

export function liveGrant(user: AuthUser, scope: string, project: SQL): SQL {
  const now = Date.now();
  return sql`EXISTS (SELECT 1 FROM mcp_grants g JOIN users u ON u.id = g.user_id JOIN org_settings o ON o.id = 1 JOIN projects gp ON gp.id = ${project}
    WHERE g.id = ${user.connector?.grantId ?? 0} AND g.user_id = ${user.id} AND g.access_until > ${now} AND g.expires_at > ${now}
    AND ${sql.raw(LIVE_USER)} AND gp.archived = 0 AND instr(' ' || g.scope || ' ', ${` ${scope} `}) > 0
    AND ${project} IN (SELECT value FROM json_each(g.project_ids)))`;
}

/**
 * Every original a memory cites still exists and is readable by the caller now.
 * - Automatic (`source`/`ai`) memories require at least one `brain_sources` row and every row must be visible.
 * - Manual memories citing a Wiki (`source_wiki_id`) or linking to an internal Wiki require that Wiki to be visible.
 */
function sourcesVisible(user: AuthUser): SQL {
  const project = (alias: string) => visibleProjectsWhere(user, col(`${alias}.project_id`));
  const internal = (projectCol: string, internalCol: string) =>
    user.connector ? sql`${col(internalCol)} = 0` : visibleInternalWhere(user, col(projectCol), col(internalCol));
  return sql`((sm.origin NOT IN ('source', 'ai') OR EXISTS (SELECT 1 FROM brain_sources bs0 WHERE bs0.memory_id = sm.id))
    AND NOT EXISTS (SELECT 1 FROM brain_sources bs WHERE bs.memory_id = sm.id AND NOT CASE bs.source_type
      WHEN 'issue' THEN EXISTS (SELECT 1 FROM issues bi WHERE bi.id = bs.source_id AND bi.project_id = bs.project_id AND ${project('bi')})
      WHEN 'comment' THEN EXISTS (SELECT 1 FROM issue_comments bc JOIN issues bci ON bci.id = bc.issue_id WHERE bc.id = bs.source_id
        AND bci.project_id = bs.project_id AND ${project('bci')} AND ${internal('bci.project_id', 'bc.is_internal')})
      WHEN 'wiki' THEN EXISTS (SELECT 1 FROM wikis bw WHERE bw.id = bs.source_id AND bw.project_id = bs.project_id AND ${project('bw')}
        AND ${internal('bw.project_id', 'bw.is_internal')})
      WHEN 'document' THEN EXISTS (SELECT 1 FROM documents bd WHERE bd.id = bs.source_id AND bd.project_id = bs.project_id AND ${project('bd')})
      ELSE 0 END)
    AND (sm.source_wiki_id IS NULL OR EXISTS (SELECT 1 FROM wikis mw WHERE mw.id = sm.source_wiki_id
      AND ${project('mw')} AND ${internal('mw.project_id', 'mw.is_internal')}))
    AND NOT EXISTS (SELECT 1 FROM shared_memory_links ml JOIN wikis lw ON lw.id = ml.target_id
      WHERE ml.memory_id = sm.id AND ml.target_type = 'wiki' AND lw.is_internal = 1
        AND NOT (${project('lw')} AND ${internal('lw.project_id', 'lw.is_internal')})))`;
}

/**
 * The rows of `shared_memories sm` the caller may read at the moment the query runs. Every read embeds it, so access
 * withdrawn while an external search was in flight applies to that search's results.
 * - `org` candidates (`status = 'proposed'`) are visible only to admins and the proposer until approved.
 * - Approved promotions (`promoted_from`) stay visible only while their source memory remains approved and non-internal.
 * - A nightly digest stays visible only while every member is the approved version it was written from, in its audience
 *   and in effect.
 */
export function audience(user: AuthUser, grantScope = 'memory:read'): SQL {
  if (user.link) return sql`0`;
  const projects = visibleProjectsWhere(user, col('sm.project_id'));
  const promotionLive = sql`(sm.promoted_from IS NULL OR sm.status <> 'approved' OR EXISTS (
    SELECT 1 FROM shared_memories psrc WHERE psrc.id = sm.promoted_from AND psrc.status = 'approved' AND psrc.is_internal = 0))
    AND NOT EXISTS (SELECT 1 FROM brain_digest_members dm LEFT JOIN shared_memories dms ON dms.id = dm.memory_id
      AND dms.version = dm.memory_version AND dms.status = 'approved' AND dms.is_internal = sm.is_internal AND dms.scope_key = sm.scope_key
      AND (dms.effective_from IS NULL OR dms.effective_from <= datetime('now')) AND (dms.expires_at IS NULL OR dms.expires_at > datetime('now'))
      WHERE dm.digest_id = sm.id AND dms.id IS NULL)`;
  if (user.connector) {
    return sql`(sm.is_internal = 0 AND ${projects} AND ${liveGrant(user, grantScope, col('sm.project_id'))}
      AND (sm.scope_type = 'project' OR (sm.scope_type = 'bot' AND sm.connector_grant_id = ${user.connector.grantId}))
      AND ${promotionLive} AND ${sourcesVisible(user)})`;
  }
  return sql`(EXISTS (SELECT 1 FROM users au WHERE au.id = ${user.id} AND au.status = 'active' AND (
    (sm.scope_type = 'personal' AND sm.owner_user_id = au.id)
    OR (sm.scope_type = 'org' AND au.role <> 'guest' AND (sm.status <> 'proposed' OR au.role = 'admin' OR sm.created_by = au.id))
    OR (sm.scope_type IN ('project', 'bot') AND ${projects} AND ${internalVisible(user, 'sm')}
      AND (sm.scope_type = 'project' OR au.role = 'admin'
        OR EXISTS (SELECT 1 FROM mcp_grants mg WHERE mg.id = sm.connector_grant_id AND mg.user_id = au.id)))))
    AND ${promotionLive} AND ${sourcesVisible(user)})`;
}

const visibleIn = (user: AuthUser, table: string) => visibleProjectsWhere(user, col(table + '.project_id'));

/** Computes per-row management permission in SQL to match `canManage` without N+1 queries. */
function canManageSql(user: AuthUser): SQL {
  if (user.connector || user.link) return sql`0`;
  if (user.role === 'admin') {
    return sql`CASE WHEN sm.scope_type = 'personal' THEN (sm.owner_user_id = ${user.id}) ELSE 1 END`;
  }
  const projectMember = sql`EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = sm.project_id AND pm.user_id = ${user.id} AND pm.role <> 'guest')`;
  if (user.role === 'guest') {
    return sql`CASE WHEN sm.scope_type = 'personal' AND sm.owner_user_id = ${user.id} THEN 1 ELSE 0 END`;
  }
  return sql`CASE
    WHEN sm.scope_type = 'personal' THEN (sm.owner_user_id = ${user.id})
    WHEN sm.scope_type = 'org' THEN 0
    WHEN sm.scope_type = 'project' THEN ${projectMember}
    WHEN sm.scope_type = 'bot' THEN (${projectMember} AND EXISTS (SELECT 1 FROM mcp_grants mg WHERE mg.id = sm.connector_grant_id AND mg.user_id = ${user.id}))
    ELSE 0 END`;
}

export const RECORD = (user: AuthUser) => sql`p.project_key AS project_key, si.issue_key AS source_issue_key, sw.name AS source_wiki_name,
  sw.version AS source_wiki_current_version, sd.title AS source_document_title, (${canManageSql(user)}) AS can_manage
  FROM shared_memories sm LEFT JOIN projects p ON p.id = sm.project_id
  LEFT JOIN issues si ON si.id = sm.source_issue_id AND ${visibleIn(user, 'si')}
  LEFT JOIN wikis sw ON sw.id = sm.source_wiki_id AND ${visibleIn(user, 'sw')} AND ${internalVisible(user, 'sw')}
  LEFT JOIN documents sd ON sd.id = sm.source_document_id AND ${visibleIn(user, 'sd')}`;

export type MemoryRecord = SharedMemoryRow & {
  project_key: string | null;
  source_issue_key: string | null;
  source_wiki_name: string | null;
  source_wiki_current_version: number | null;
  source_document_title: string | null;
  can_manage?: number;
};

export interface MemoryLinkView {
  target_type: MemoryLinkTarget;
  target_id: number;
  relation: MemoryLinkRelation;
}

/** What a reader receives: a source the reader cannot open is left out, and connections see no storage bookkeeping. */
function memoryView(row: MemoryRecord, user: AuthUser, links: MemoryLinkView[] = []) {
  const {
    source_fingerprint: _fingerprint,
    content_hash: _hash,
    injection_approved_hash: _approvedHash,
    can_manage,
    index_key,
    external_memory_id,
    vector_id,
    sync_state,
    sync_error,
    synced_at,
    source_issue_key,
    source_wiki_name,
    source_document_title,
    ...rest
  } = row;
  const wiki = source_wiki_name !== null;
  return {
    ...rest,
    manage: can_manage === 1,
    source_issue_id: source_issue_key === null ? null : row.source_issue_id,
    source_issue_key,
    source_wiki_id: wiki ? row.source_wiki_id : null,
    source_wiki_name,
    source_wiki_version: wiki ? row.source_wiki_version : null,
    source_wiki_current_version: wiki ? row.source_wiki_current_version : null,
    source_section: row.source_wiki_id !== null && !wiki ? '' : row.source_section,
    source_document_id: source_document_title === null ? null : row.source_document_id,
    source_document_title,
    wiki_stale: wiki && row.source_wiki_version !== null && (row.source_wiki_current_version ?? 0) > row.source_wiki_version,
    injection_warning: injectionWarning(row),
    links,
    ...(user.connector ? {} : { index_key, external_memory_id, vector_id, sync_state, sync_error, synced_at }),
  };
}

export type MemoryView = ReturnType<typeof memoryView> & { sources: SourceView[]; historical?: boolean; current_version?: number };

/** Outgoing links whose target the reader can see, and which of the given memories a visible memory contradicts. */
async function linksOf(db: D1Database, user: AuthUser, ids: number[]) {
  const links = new Map<number, MemoryLinkView[]>(ids.map((id) => [id, []]));
  if (!ids.length) return links;
  const rows = await orm(db).all<MemoryLinkView & { memory_id: number }>(sql`SELECT l.memory_id, l.target_type, l.target_id, l.relation
    FROM shared_memory_links l WHERE l.memory_id IN (SELECT value FROM json_each(${JSON.stringify(ids)})) AND (
      (l.target_type = 'issue' AND EXISTS (SELECT 1 FROM issues li WHERE li.id = l.target_id AND ${visibleIn(user, 'li')}))
      OR (l.target_type = 'wiki' AND EXISTS (SELECT 1 FROM wikis lw WHERE lw.id = l.target_id AND ${visibleIn(user, 'lw')} AND ${internalVisible(user, 'lw')}))
      OR (l.target_type = 'document' AND EXISTS (SELECT 1 FROM documents ld WHERE ld.id = l.target_id AND ${visibleIn(user, 'ld')}))
      OR (l.target_type = 'memory' AND EXISTS (SELECT 1 FROM shared_memories sm WHERE sm.id = l.target_id AND ${audience(user)})))
    ORDER BY l.id`);
  for (const { memory_id, ...link } of rows) links.get(memory_id)?.push(link);
  return links;
}

export interface SourceView {
  source_type: 'issue' | 'comment' | 'wiki' | 'document';
  source_id: number;
  project_key: string | null;
  label: string | null;
  source_version: string;
  /** The original changed after the memory was taken from it. */
  stale: boolean;
}

/**
 * The originals of taken memories, resolved via LEFT JOINs with authorization enforced directly in this query
 * (avoiding both 8 correlated scalar subqueries per row and TOCTOU label disclosure if a wiki turns internal).
 */
async function sourcesOf(db: D1Database, user: AuthUser, ids: number[]) {
  const sources = new Map<number, SourceView[]>(ids.map((id) => [id, []]));
  if (!ids.length) return sources;
  const internalCol = (projectCol: string, isInternalCol: string) =>
    user.connector ? sql`${col(isInternalCol)} = 0` : visibleInternalWhere(user, col(projectCol), col(isInternalCol));
  const rows = await orm(db).all<Omit<SourceView, 'stale'> & { memory_id: number; current_version: string | null }>(sql`
    SELECT bs.memory_id, bs.source_type, bs.source_id, bs.source_version, p.project_key,
      CASE bs.source_type
        WHEN 'issue' THEN CASE WHEN si.id IS NOT NULL THEN si.issue_key || ' ' || si.summary END
        WHEN 'comment' THEN sci.issue_key
        WHEN 'wiki' THEN sw.name
        ELSE sd.title END AS label,
      CASE bs.source_type
        WHEN 'issue' THEN si.updated_at
        WHEN 'comment' THEN sc.updated_at
        WHEN 'wiki' THEN CASE WHEN sw.id IS NOT NULL THEN CAST(sw.version AS TEXT) END
        ELSE sd.updated_at END AS current_version
    FROM brain_sources bs
    LEFT JOIN projects p ON p.id = bs.project_id AND ${visibleProjectsWhere(user, col('p.id'))}
    LEFT JOIN issues si ON bs.source_type = 'issue' AND si.id = bs.source_id AND ${visibleIn(user, 'si')}
    LEFT JOIN issue_comments sc ON bs.source_type = 'comment' AND sc.id = bs.source_id
    LEFT JOIN issues sci ON sc.id IS NOT NULL AND sci.id = sc.issue_id AND ${visibleIn(user, 'sci')} AND ${internalCol('sci.project_id', 'sc.is_internal')}
    LEFT JOIN wikis sw ON bs.source_type = 'wiki' AND sw.id = bs.source_id AND ${visibleIn(user, 'sw')} AND ${internalVisible(user, 'sw')}
    LEFT JOIN documents sd ON bs.source_type = 'document' AND sd.id = bs.source_id AND ${visibleIn(user, 'sd')}
    WHERE bs.memory_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
    ORDER BY bs.source_type, bs.source_id`);
  for (const { memory_id, current_version, ...source } of rows) {
    sources.get(memory_id)?.push({ ...source, stale: current_version !== null && current_version !== source.source_version });
  }
  return sources;
}

export async function withLinks(db: D1Database, user: AuthUser, rows: MemoryRecord[]): Promise<MemoryView[]> {
  const ids = rows.map((r) => r.id);
  const [links, sources] = await Promise.all([linksOf(db, user, ids), sourcesOf(db, user, ids)]);
  return rows.map((row) => ({ ...memoryView(row, user, links.get(row.id)), sources: sources.get(row.id) ?? [] }));
}

async function visibleRecord(db: D1Database, user: AuthUser, id: number): Promise<MemoryRecord> {
  const approvedOnly = user.connector ? sql`AND sm.status = 'approved'` : sql``;
  const [row] = await orm(db).all<MemoryRecord>(
    sql`SELECT sm.*, ${RECORD(user)} WHERE sm.id = ${id} AND ${audience(user)} ${approvedOnly}`
  );
  if (!(row as MemoryRecord | undefined)) throw notFound();
  return row;
}

/** One memory with its history. `viewed` counts the read, which a person opening it or an AI fetching it is. */
export async function getMemory(db: D1Database, user: AuthUser, id: number, viewed = true) {
  denyLink(user);
  const row = await visibleRecord(db, user, id);
  const [memory] = await withLinks(db, user, [row]);
  const revisions = await orm(db).all(sql`SELECT r.version, r.status, r.title, r.body, r.applies_to, r.source_section,
    r.source_wiki_version, r.effective_from, r.expires_at, r.created_at FROM shared_memory_revisions r JOIN shared_memories sm ON sm.id = r.memory_id
    WHERE r.memory_id = ${id} AND ${revisionVisible(user)} ORDER BY r.version DESC LIMIT 50`);
  if (viewed) await countUsage(db, [{ type: 'memory', id, event: 'viewed' }]);
  return { memory, revisions };
}

/** An AI or a person reports that a memory it read was used in the work; write errors propagate so callers can retry. */
export async function reportMemoryUse(db: D1Database, user: AuthUser, id: number) {
  denyLink(user);
  const row = await visibleRecord(db, user, id);
  if (row.status !== 'approved') throw new MemoryError('利用を報告できるのは承認済みのメモリだけです', 409, 'CONFLICT');
  await countUsage(db, [{ type: 'memory', id, event: 'used' }], { strict: true });
  return { ok: true, id, version: row.version };
}

/**
 * Proposes an approved project memory for the whole space. The copy waits for an administrator, and goes back to review
 * when the memory it came from ends; an internal memory never widens. Enforced at DB level via unique partial index.
 */
export async function promoteMemory(env: MemoryEnv, user: AuthUser, id: number) {
  if (user.connector) throw forbidden('AI 連携からは共有範囲を広げられません');
  const db = env.DB;
  const row = await visibleRecord(db, user, id);
  if (row.scope_type !== 'project' || row.status !== 'approved') {
    throw new MemoryError('スペース全体へ広げられるのは承認済みのプロジェクトのメモリだけです', 409, 'CONFLICT');
  }
  if (row.is_internal === 1) throw forbidden('社内限定のメモリはスペース全体へ広げられません');
  const { title, body, kind, applies_to } = row;
  try {
    return await createMemory(env, user, { scope_type: 'org', title, body, kind, applies_to }, { promotedFrom: id });
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
      throw new MemoryError('このメモリはすでにスペース全体への候補があります', 409, 'CONFLICT');
    }
    throw err;
  }
}

export interface MemoryListFilter {
  projectId?: number;
  scopeType?: MemoryScopeType;
  status?: string;
  sourceIssueId?: number;
  sourceWikiId?: number;
  syncState?: string;
  q?: string;
  includeExpired?: boolean;
  limit: number;
  offset: number;
}

export function filterSql(f: Pick<MemoryListFilter, 'projectId' | 'scopeType'>): SQL {
  return sql`${f.projectId === undefined ? sql`` : sql`AND sm.project_id = ${f.projectId}`}
    ${f.scopeType ? sql`AND sm.scope_type = ${f.scopeType}` : sql``}`;
}

export const current = (now: string) => sql`(sm.status = 'approved' OR (sm.status = 'superseded' AND sm.expires_at > ${now}))
  AND (sm.effective_from IS NULL OR sm.effective_from <= ${now}) AND (sm.expires_at IS NULL OR sm.expires_at > ${now})`;

export async function listMemories(db: D1Database, user: AuthUser, f: MemoryListFilter) {
  denyLink(user);
  const now = nowSql();
  const status = user.connector ? 'approved' : f.status;
  const where = sql`${audience(user)} ${filterSql(f)}
    ${status && status !== 'all' ? sql`AND sm.status = ${status}` : sql``}
    ${f.sourceIssueId === undefined ? sql`` : sql`AND sm.source_issue_id = ${f.sourceIssueId}`}
    ${f.sourceWikiId === undefined ? sql`` : sql`AND sm.source_wiki_id = ${f.sourceWikiId}`}
    ${f.syncState ? sql`AND sm.sync_state = ${f.syncState}` : sql``}
    ${f.includeExpired ? sql`` : sql`AND (sm.expires_at IS NULL OR sm.expires_at > ${now})`}
    ${f.q ? sql`AND instr(sm.title || char(10) || sm.body || char(10) || sm.applies_to, ${f.q}) > 0` : sql``}`;
  const db2 = orm(db);
  const [rows, [{ total }]] = await Promise.all([
    db2.all<MemoryRecord>(
      sql`SELECT sm.*, ${RECORD(user)} WHERE ${where} ORDER BY sm.updated_at DESC, sm.id DESC LIMIT ${f.limit} OFFSET ${f.offset}`
    ),
    db2.all<{ total: number }>(sql`SELECT count(*) AS total FROM shared_memories sm WHERE ${where}`),
  ]);
  return { memories: await withLinks(db, user, rows), total, limit: f.limit, offset: f.offset };
}

export interface Revision {
  revision: number;
  r_status: SharedMemoryRow['status'];
  r_title: string;
  r_body: string;
  r_applies_to: string;
  r_source_section: string;
  r_source_wiki_version: number | null;
  r_effective_from: string | null;
  r_expires_at: string | null;
}

/** A past version read as the memory it was then. */
export function asRevision(past: MemoryRecord & Revision): MemoryRecord {
  const {
    revision: _revision,
    r_status,
    r_title,
    r_body,
    r_applies_to,
    r_source_section,
    r_source_wiki_version,
    r_effective_from,
    r_expires_at,
    ...row
  } = past;
  return {
    ...row,
    status: r_status,
    title: r_title,
    body: r_body,
    applies_to: r_applies_to,
    source_section: r_source_section,
    source_wiki_version: r_source_wiki_version,
    effective_from: r_effective_from,
    expires_at: r_expires_at,
  };
}

type MemorySettings = { memory_ai_search_enabled: number; memory_r2_sync_enabled: number; memory_match_threshold: number };

export async function memorySettings(db: D1Database): Promise<MemorySettings> {
  const { memory_ai_search_enabled, memory_r2_sync_enabled, memory_match_threshold } = orgSettings;
  const row = await orm(db)
    .select({ memory_ai_search_enabled, memory_r2_sync_enabled, memory_match_threshold })
    .from(orgSettings)
    .where(eq(orgSettings.id, 1))
    .get();
  return row ?? { memory_ai_search_enabled: 0, memory_r2_sync_enabled: 1, memory_match_threshold: 0.4 };
}

export const clampThreshold = (value: number) => Math.min(0.95, Math.max(0.1, value));

export { recallMemories, recallTerms, type RecallOptions } from './brain/recall.ts';

const SECTION_TEXT = 200;
const FIELD_LIMITS: Record<string, number> = { title: 200, body: 8000, applies_to: 500, source_section: SECTION_TEXT };

function textField(body: RequestBody, key: string, required = false): string | undefined {
  const value: unknown = body[key];
  if (value === undefined || value === null) {
    if (required) throw new MemoryError(`${key} を入力してください`);
    return undefined;
  }
  if (typeof value !== 'string') throw new MemoryError(`${key} は文字列で指定してください`);
  const text = value.trim();
  if (required && !text) throw new MemoryError(`${key} を入力してください`);
  if (text.length > FIELD_LIMITS[key]) throw new MemoryError(`${key} は${FIELD_LIMITS[key]}文字までです`);
  return text;
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], key: string): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw new MemoryError(`${key} は ${allowed.join(' / ')} のいずれかで指定してください`);
}

export function idValue(value: unknown, key: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new MemoryError(`${key} は正の整数で指定してください`);
  return id;
}

/** UTC 'YYYY-MM-DD HH:MM:SS' from a date, a date and time, or an ISO time in UTC. */
export function timeValue(value: unknown, key: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const raw =
    typeof value === 'string'
      ? value
          .trim()
          .replace('T', ' ')
          .replace(/(\.\d+)?Z$/, '')
      : '';
  const text = raw.length === 10 ? `${raw} 00:00:00` : raw.length === 16 ? `${raw}:00` : raw;
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) || Number.isNaN(Date.parse(text.replace(' ', 'T') + 'Z'))) {
    throw new MemoryError(`${key} は YYYY-MM-DD または YYYY-MM-DDTHH:MM:SSZ で指定してください`);
  }
  return text;
}

interface Source {
  id: number;
  project_id: number;
  is_internal: number;
  version?: number;
}

/** A source or link target the writer can see, in the memory's own project when the memory belongs to one. */
async function resolveTarget(db: D1Database, user: AuthUser, scoped: Scoped, type: MemoryLinkTarget, ref: unknown): Promise<Source> {
  if (type === 'memory') {
    const id = idValue(ref, 'target_id')!;
    const row = await visibleRecord(db, user, id).catch((err: unknown) => {
      if (err instanceof MemoryError) throw new MemoryError('関連付けるメモリが見つかりません', 400);
      throw err;
    });
    return { id, project_id: row.project_id ?? 0, is_internal: row.is_internal };
  }
  let row: Source | null;
  if (type === 'issue') {
    const issue = typeof ref === 'string' || typeof ref === 'number' ? await getIssueByKeyOrId(db, ref) : null;
    row = issue && { id: issue.id, project_id: issue.project_id, is_internal: 0 };
  } else {
    const id = idValue(ref, `${type}_id`)!;
    row = await db
      .prepare(
        type === 'wiki'
          ? 'SELECT id, project_id, is_internal, version FROM wikis WHERE id = ?'
          : 'SELECT id, project_id, 0 AS is_internal FROM documents WHERE id = ?'
      )
      .bind(id)
      .first<Source>();
  }
  const role = row && (await projectRole(db, user, row.project_id));
  if (
    !row ||
    !role ||
    (row.is_internal === 1 && (!!user.connector || isGuestRole(user, role))) ||
    (scoped.project_id !== null && row.project_id !== scoped.project_id)
  ) {
    throw new MemoryError('出典または関連先が見つからないか、このメモリと同じプロジェクトにありません', 400);
  }
  return row;
}

async function grantAllows(db: D1Database, user: AuthUser, projectId: number, scope: string): Promise<boolean> {
  const [row] = await orm(db).all(sql`SELECT 1 AS ok WHERE ${liveGrant(user, scope, sql`${projectId}`)}`);
  return !!row;
}

/** The audience of a new memory, from the signed-in identity only. A connection always proposes a public candidate. */
async function resolveScope(db: D1Database, user: AuthUser, body: RequestBody): Promise<Scoped> {
  denyLink(user);
  const type = oneOf(body.scope_type, SCOPE_TYPES, 'scope_type') ?? (user.connector ? 'project' : 'personal');
  const internal = body.is_internal === true || body.is_internal === 1 ? 1 : 0;
  if (type === 'personal' || type === 'org') {
    if (user.connector) throw forbidden('AI 連携から登録できるのはプロジェクトかこの接続専用のメモリの候補だけです');
    if (type === 'org' && user.role === 'guest') throw forbidden('ゲストは社内共通のメモリを登録できません');
    return {
      scope_type: type,
      project_id: null,
      owner_user_id: type === 'personal' ? user.id : null,
      connector_grant_id: null,
      is_internal: 0,
    };
  }
  const projectId = await projectIdOf(db, body.project);
  if (projectId < 0) throw new MemoryError('プロジェクトを指定してください', 404, 'NOT_FOUND');
  if (user.connector) {
    if (internal) throw forbidden('AI 連携は社内限定のメモリを登録できません');
    if (!(await grantAllows(db, user, projectId, 'memory:propose')))
      throw new MemoryError('共有範囲にプロジェクトが見つかりません', 404, 'NOT_FOUND');
    return {
      scope_type: type,
      project_id: projectId,
      owner_user_id: null,
      connector_grant_id: type === 'bot' ? user.connector.grantId : null,
      is_internal: 0,
    };
  }
  const role = await projectRole(db, user, projectId);
  if (!role) throw new MemoryError('プロジェクトが見つかりません', 404, 'NOT_FOUND');
  if (type === 'project') {
    if (internal && isGuestRole(user, role)) throw forbidden('ゲストは社内限定のメモリを登録できません');
    return { scope_type: type, project_id: projectId, owner_user_id: null, connector_grant_id: null, is_internal: internal };
  }
  const grantId = idValue(body.connector_grant_id, 'connector_grant_id');
  const grant =
    grantId &&
    (await db
      .prepare('SELECT id FROM mcp_grants WHERE id = ? AND (user_id = ? OR ?) AND ? IN (SELECT value FROM json_each(project_ids))')
      .bind(grantId, user.id, user.role === 'admin' ? 1 : 0, projectId)
      .first());
  if (!grant) throw new MemoryError('AI 連携の接続が見つかりません', 404, 'NOT_FOUND');
  return { scope_type: type, project_id: projectId, owner_user_id: null, connector_grant_id: grantId, is_internal: 0 };
}

/** Who approves, edits and withdraws a memory: never a connection or a share link. */
async function canManage(db: D1Database, user: AuthUser, m: Scoped): Promise<boolean> {
  if (user.connector || user.link) return false;
  if (m.scope_type === 'personal') return m.owner_user_id === user.id;
  if (user.role === 'admin') return true;
  if (m.scope_type === 'org') return false;
  const role = await projectRole(db, user, m.project_id!);
  if (!role || isGuestRole(user, role)) return false;
  if (m.scope_type === 'project') return true;
  return !!(await db.prepare('SELECT 1 FROM mcp_grants WHERE id = ? AND user_id = ?').bind(m.connector_grant_id, user.id).first());
}

function fingerprint(
  m: Pick<SharedMemoryRow, 'source_wiki_id' | 'source_section' | 'source_issue_id' | 'source_document_id'>,
  derived?: number
) {
  if (m.source_wiki_id !== null) return `wiki:${m.source_wiki_id}:${m.source_section}`;
  if (m.source_issue_id !== null) return `issue:${m.source_issue_id}`;
  if (m.source_document_id !== null) return `doc:${m.source_document_id}`;
  return derived ? `memory:${derived}` : '';
}

interface LinkInput {
  target_type: MemoryLinkTarget;
  target_id: number;
  relation: MemoryLinkRelation;
}

async function readLinks(
  db: D1Database,
  user: AuthUser,
  scoped: Scoped,
  value: unknown
): Promise<{ links: LinkInput[]; internal: boolean }> {
  if (value === undefined || value === null) return { links: [], internal: false };
  if (!Array.isArray(value) || value.length > MAX_LINKS) throw new MemoryError(`links は${MAX_LINKS}件までの配列で指定してください`);
  const links: LinkInput[] = [];
  let internal = false;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new MemoryError('links の各要素はオブジェクトで指定してください');
    }
    const item = raw as { target_type?: unknown; target_id?: unknown; relation?: unknown };
    if (item.target_id === undefined || item.target_id === null || item.target_id === '') {
      throw new MemoryError('links.target_id を指定してください');
    }
    const target_type = oneOf(item.target_type, LINK_TARGETS, 'links.target_type') ?? 'issue';
    const relation = oneOf(item.relation, RELATIONS, 'links.relation') ?? 'derived_from';
    const target = await resolveTarget(db, user, scoped, target_type, item.target_id);
    internal ||= target.is_internal === 1;
    links.push({ target_type, target_id: target.id, relation });
  }
  return { links, internal };
}

type Content = Pick<
  SharedMemoryRow,
  | 'title'
  | 'body'
  | 'kind'
  | 'applies_to'
  | 'source_issue_id'
  | 'source_wiki_id'
  | 'source_wiki_version'
  | 'source_document_id'
  | 'source_section'
  | 'effective_from'
  | 'expires_at'
>;

function checkWindow(c: Pick<Content, 'effective_from' | 'expires_at'>) {
  if (c.effective_from && c.expires_at && c.expires_at <= c.effective_from) throw new MemoryError('期限は発効日より後にしてください');
}

export const revisionOf = (db: D1Database, m: SharedMemoryRow, userId: number | null) =>
  db
    .prepare(
      `INSERT INTO shared_memory_revisions (memory_id, version, status, is_internal, title, body, applies_to, source_section,
        source_wiki_version, effective_from, expires_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      m.id,
      m.version,
      m.status,
      m.is_internal,
      m.title,
      m.body,
      m.applies_to,
      m.source_section,
      m.source_wiki_version,
      m.effective_from,
      m.expires_at,
      userId
    );

export const ftsOf = (db: D1Database, m: Pick<SharedMemoryRow, 'id' | 'title' | 'body' | 'applies_to'>) => [
  db.prepare('DELETE FROM shared_memory_fts WHERE rowid = ?').bind(m.id),
  db
    .prepare('INSERT INTO shared_memory_fts (rowid, title_tokens, body_tokens) VALUES (?, ?, ?)')
    .bind(m.id, tokenizeJapaneseForFts(m.title), tokenizeJapaneseForFts(`${m.body}\n${m.applies_to}`)),
];

type Checked = Pick<Content, 'title' | 'body' | 'applies_to' | 'source_section'>;

/**
 * Removes personal data, customer identifiers and secrets from what a memory shares. A personal memory keeps its words,
 * as only its writer reads it, but is checked all the same so that nothing held back ever leaves D1.
 */
export async function guardPrivacy(db: D1Database, scoped: Pick<Scoped, 'scope_type'>, content: Checked) {
  const { title, body, applies_to, source_section } = content;
  const checked = redactFields({ title, body, applies_to, source_section }, await privacyTerms(db));
  if (scoped.scope_type !== 'personal') Object.assign(content, checked.fields);
  return { state: checked.state, found: checked.found, reasons: checked.reasons };
}

/** The same words give the same hash, so taking an unchanged original again changes nothing. */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const contentHash = (c: Pick<Content, 'title' | 'body' | 'applies_to'>) => sha256(`${c.title}\n${c.body}\n${c.applies_to}`);

const CHECKED = ['title', 'body', 'applies_to', 'source_section'] as const;
const injectionHash = (c: Checked) => sha256(CHECKED.map((k) => c[k]).join('\n'));

/** Kept when a person approves text that reads like an instruction to an AI, so the same text is not held again. */
export const approvedInjectionHash = async (c: Checked) => (injectionWarning(c) ? injectionHash(c) : '');

/**
 * Text that reads like an instruction to an AI goes to a person. A change to an approved memory goes back only when
 * a field it changed reads that way and is not the text a person approved.
 */
export async function needsInstructionReview(c: Checked, before?: Checked & Pick<SharedMemoryRow, 'status' | 'injection_approved_hash'>) {
  if (!injectionWarning(c)) return false;
  if (before?.status !== 'approved') return true;
  const changed = CHECKED.filter((k) => c[k] !== before[k]).map((k) => c[k]);
  return detectInstructionInjection(changed.join('\n')) && (await injectionHash(c)) !== before.injection_approved_hash;
}

export async function createMemory(env: MemoryEnv, user: AuthUser, body: RequestBody, internalOpts: { promotedFrom?: number } = {}) {
  const db = env.DB;
  const scoped = await resolveScope(db, user, body);
  const requested = oneOf(body.status, ['proposed', 'approved'] as const, 'status') ?? 'proposed';
  if (
    user.connector &&
    (requested === 'approved' || body.supersedes_id !== undefined || (body.authority && body.authority !== 'candidate'))
  ) {
    throw forbidden('AI 連携から登録したメモリは候補になり、承認や置換は Tasklog で行います');
  }
  const issue = body.source_issue ?? body.source_issue_id;
  const sources = {
    issue: issue === undefined || issue === null || issue === '' ? null : await resolveTarget(db, user, scoped, 'issue', issue),
    wiki: body.source_wiki_id ? await resolveTarget(db, user, scoped, 'wiki', body.source_wiki_id) : null,
    document: body.source_document_id ? await resolveTarget(db, user, scoped, 'document', body.source_document_id) : null,
  };
  const { links, internal } = await readLinks(db, user, scoped, body.links);
  const supersedes = idValue(body.supersedes_id, 'supersedes_id');
  if (supersedes !== undefined)
    links.push({
      target_type: 'memory',
      target_id: (await resolveTarget(db, user, scoped, 'memory', supersedes)).id,
      relation: 'supersedes',
    });
  // A summary of an internal page stays internal: never widens to `org` and never reaches a connection.
  if (sources.wiki?.is_internal === 1 || internal) {
    if (scoped.scope_type === 'bot') throw new MemoryError('社内限定の Wiki を出典にしたメモリは AI 連携専用にできません');
    if (scoped.scope_type === 'org') throw new MemoryError('社内限定の資料を出典にしたメモリはスペース全体に登録できません');
    if (scoped.scope_type === 'project') scoped.is_internal = 1;
  }
  if (requested === 'approved' && !(await canManage(db, user, scoped))) throw forbidden('このメモリを承認する権限がありません');
  const content: Content = {
    title: textField(body, 'title', true)!,
    body: textField(body, 'body', true)!,
    kind: oneOf(body.kind, KINDS, 'kind') ?? 'handoff',
    applies_to: textField(body, 'applies_to') ?? '',
    source_issue_id: sources.issue?.id ?? null,
    source_wiki_id: sources.wiki?.id ?? null,
    source_wiki_version: sources.wiki ? (idValue(body.source_wiki_version, 'source_wiki_version') ?? sources.wiki.version ?? null) : null,
    source_document_id: sources.document?.id ?? null,
    source_section: textField(body, 'source_section') ?? '',
    effective_from: timeValue(body.effective_from, 'effective_from') ?? null,
    expires_at: timeValue(body.expires_at, 'expires_at') ?? null,
  };
  checkWindow(content);
  const privacy = await guardPrivacy(db, scoped, content);
  const now = nowSql();
  const derived = links.find((l) => l.target_type === 'memory' && l.relation === 'derived_from')?.target_id;
  // Text the check could not settle, or that reads like an instruction to an AI, is shared only after a person looks at it again.
  const injected = injectionWarning(content);
  const approved = requested === 'approved' && (privacy.state !== 'held' || body.confirm_privacy === true) && !injected;
  const row = await orm(db)
    .insert(sharedMemories)
    .values({
      ...scoped,
      ...content,
      scope_key: scopeKeyOf(scoped),
      authority: user.connector ? 'candidate' : (oneOf(body.authority, AUTHORITIES, 'authority') ?? 'user_confirmed'),
      origin: user.connector ? 'connector' : 'manual',
      privacy_state: privacy.state,
      content_hash: await contentHash(content),
      status: approved ? 'approved' : 'proposed',
      source_fingerprint: fingerprint(content, derived),
      promoted_from: internalOpts.promotedFrom ?? null,
      approved_by: approved ? user.id : null,
      approved_at: approved ? now : null,
      created_by: user.id,
      updated_by: user.id,
      created_at: now,
      updated_at: now,
    })
    .returning()
    .get();
  await db.batch([
    revisionOf(db, row, user.id),
    ...ftsOf(db, row),
    ...links.map((l) =>
      db
        .prepare('INSERT OR IGNORE INTO shared_memory_links (memory_id, target_type, target_id, relation) VALUES (?, ?, ?, ?)')
        .bind(row.id, l.target_type, l.target_id, l.relation)
    ),
    ...(await mentionStatements(db, row)),
  ]);
  if (approved) await afterApproval(env, user, row);
  const report = { state: privacy.state, found: privacy.found, reasons: privacy.reasons };
  if (user.connector) {
    const { id, scope_type, project_id, kind, authority, status, title, version, created_at } = row;
    return {
      memory: {
        id,
        scope_type,
        project_id,
        kind,
        authority,
        status,
        title,
        body: row.body,
        version,
        created_at,
        injection_warning: injected,
      },
      privacy: report,
    };
  }
  return { ...(await getMemory(db, user, row.id, false)), privacy: report };
}

/** Statements that end the cloud copies of the matching rows: D1 stops naming an object before it is deleted. */
function retire(db: D1Database, where: SQL, changes: SQL): D1PreparedStatement[] {
  return [
    statement(
      db,
      sql`INSERT OR IGNORE INTO pending_storage_deletes (r2_key) SELECT sm.index_key FROM shared_memories sm WHERE sm.index_key IS NOT NULL AND ${where} RETURNING r2_key`
    ),
    statement(
      db,
      sql`UPDATE shared_memories AS sm SET ${changes}, index_key = NULL, external_memory_id = NULL, vector_id = NULL,
        sync_state = CASE WHEN sm.index_key IS NULL AND sm.external_memory_id IS NULL AND sm.vector_id IS NULL THEN sm.sync_state ELSE 'stale' END
        WHERE ${where} RETURNING id`
    ),
  ];
}

/** Deletes the objects the first statement of a `retire` batch queued; any that fail stay queued for the hourly cleanup. */
export async function flushKeys(env: MemoryEnv, results: D1Result[]) {
  const keys = (results[0].results as { r2_key: string }[]).map((r) => r.r2_key);
  if (!keys.length || !env.STORAGE) return;
  const storage = { DB: env.DB, STORAGE: env.STORAGE };
  await flushStorageDeletes(storage, keys).catch((err: unknown) => console.error('Memory object deletion deferred:', err));
}

export async function runRetire(env: MemoryEnv, where: SQL, changes: SQL): Promise<number[]> {
  const results = await env.DB.batch(retire(env.DB, where, changes));
  await flushKeys(env, results);
  return (results[1].results as { id: number }[]).map((r) => r.id);
}

/** A space-wide summary promoted from a memory goes back to review when that memory ends or turns internal. */
export async function withdrawPromoted(env: MemoryEnv, ids: number[]) {
  if (!ids.length) return;
  const promoted = await runRetire(
    env,
    sql`sm.promoted_from IN (SELECT value FROM json_each(${JSON.stringify(ids)})) AND sm.status = 'approved'`,
    sql`status = 'proposed', approved_at = NULL, approved_by = NULL, updated_at = ${nowSql()}`
  );
  if (promoted.length) await closeRevisions(env.DB, promoted, 'proposed');
}

/**
 * An approved memory replaces the ones it names with `supersedes`, and a project card the earlier cards of its audience:
 * they end when it takes effect, or now.
 */
export async function afterApproval(env: MemoryEnv, user: Pick<AuthUser, 'id'> | null, m: SharedMemoryRow) {
  const until = m.effective_from ?? nowSql();
  const cards = m.source_fingerprint.startsWith('dream:card:') ? sql`OR sm.source_fingerprint LIKE 'dream:card:%'` : sql``;
  const old = await runRetire(
    env,
    sql`(sm.id IN (SELECT target_id FROM shared_memory_links WHERE memory_id = ${m.id} AND target_type = 'memory' AND relation = 'supersedes')
      ${cards}) AND sm.scope_key = ${m.scope_key} AND sm.status = 'approved' AND sm.id <> ${m.id}`,
    sql`status = 'superseded', superseded_by = ${m.id}, updated_by = ${user?.id ?? null}, updated_at = ${nextAt(nowSql())},
      expires_at = CASE WHEN sm.expires_at IS NOT NULL AND sm.expires_at < ${until} THEN sm.expires_at ELSE ${until} END`
  );
  if (old.length) {
    await closeRevisions(env.DB, old, 'superseded');
    await withdrawPromoted(env, old);
  }
  await syncMemory(env, m.id);
}

/** The revision of the current version follows the row's status and end. */
export function closeRevisions(db: D1Database, ids: number[], status: string) {
  return db
    .prepare(
      `UPDATE shared_memory_revisions SET status = ?, expires_at = (SELECT sm.expires_at FROM shared_memories sm WHERE sm.id = memory_id)
       WHERE memory_id IN (SELECT value FROM json_each(?)) AND version = (SELECT sm.version FROM shared_memories sm WHERE sm.id = memory_id)`
    )
    .bind(status, JSON.stringify(ids))
    .run();
}

export async function manageable(db: D1Database, user: AuthUser, id: number): Promise<MemoryRecord> {
  if (user.connector) throw forbidden('AI 連携からはメモリの承認・編集・削除はできません。Tasklog で行ってください。');
  const row = await visibleRecord(db, user, id);
  if (!(await canManage(db, user, row))) throw forbidden('このメモリを変更する権限がありません');
  return row;
}

export async function updateMemory(env: MemoryEnv, user: AuthUser, id: number, body: RequestBody) {
  const db = env.DB;
  const row = await manageable(db, user, id);
  const expectedVersion = idValue(body.expected_version, 'expected_version');
  const expectedAt = typeof body.expected_updated_at === 'string' && body.expected_updated_at ? body.expected_updated_at : undefined;
  const stale = async () => new MemoryConflict((await getMemory(db, user, id, false)).memory);
  if ((expectedVersion !== undefined && expectedVersion !== row.version) || (expectedAt !== undefined && expectedAt !== row.updated_at))
    throw await stale();
  const unchanged = sql`sm.id = ${id} AND sm.version = ${row.version} AND sm.updated_at = ${row.updated_at} AND sm.status = ${row.status}`;
  const action = oneOf(body.action, ['approve', 'revoke', 'supersede'] as const, 'action');
  const now = nowSql();

  if (action === 'approve') {
    if (row.status !== 'proposed') throw new MemoryError('承認できるのは候補のメモリだけです', 409, 'CONFLICT');
    if (row.privacy_state === 'held' && row.scope_type !== 'personal' && body.confirm_privacy !== true) throw privacyHold();
    const [approved] = await orm(db).all<SharedMemoryRow>(
      sql`UPDATE shared_memories AS sm SET status = 'approved', approved_by = ${user.id}, approved_at = ${now}, updated_by = ${user.id}, updated_at = ${nextAt(row.updated_at)},
        injection_approved_hash = ${await approvedInjectionHash(row)} WHERE ${unchanged} RETURNING *`
    );
    if (!(approved as SharedMemoryRow | undefined)) throw await stale();
    await closeRevisions(db, [id], 'approved');
    await afterApproval(env, user, approved);
  } else if (action === 'revoke' || action === 'supersede') {
    if (row.status === 'revoked') throw new MemoryError('このメモリは失効済みです', 409, 'CONFLICT');
    const updatedAt = nextAt(row.updated_at);
    let changes = sql`status = 'revoked', revoked_by = ${user.id}, revoked_at = ${now}, updated_by = ${user.id}, updated_at = ${updatedAt}`;
    let supersedeTargetId: number | null = null;
    if (action === 'supersede') {
      const by = idValue(body.superseded_by, 'superseded_by');
      const next = by === undefined ? null : await visibleRecord(db, user, by).catch(() => null);
      if (!next || next.id === id || next.scope_key !== row.scope_key || next.status !== 'approved') {
        throw new MemoryError('置き換える先には同じ共有範囲の承認済みメモリを指定してください');
      }
      const until = next.effective_from ?? now;
      changes = sql`status = 'superseded', superseded_by = ${next.id}, updated_by = ${user.id}, updated_at = ${updatedAt},
        expires_at = CASE WHEN sm.expires_at IS NOT NULL AND sm.expires_at < ${until} THEN sm.expires_at ELSE ${until} END`;
      supersedeTargetId = next.id;
    }
    const stmts = [
      ...retire(db, unchanged, changes),
      ...(supersedeTargetId !== null
        ? [
            db
              .prepare(
                `INSERT OR IGNORE INTO shared_memory_links (memory_id, target_type, target_id, relation)
                 SELECT ?, 'memory', ?, 'supersedes'
                 WHERE EXISTS (SELECT 1 FROM shared_memories WHERE id = ? AND status = 'superseded' AND superseded_by = ? AND updated_at = ?)`
              )
              .bind(supersedeTargetId, id, id, supersedeTargetId, updatedAt),
          ]
        : []),
    ];
    const results = await db.batch(stmts);
    await flushKeys(env, results);
    if (!results[1].results.length) throw await stale();
    await closeRevisions(db, [id], action === 'revoke' ? 'revoked' : 'superseded');
    await withdrawPromoted(env, [id]);
    await syncMemory(env, id);
  } else {
    await editMemory(env, user, row, body, unchanged, stale);
  }
  return getMemory(db, user, id, false);
}

const privacyHold = () =>
  new MemoryError(
    '個人情報や秘密値の可能性がある記述が含まれています。内容を確かめてから、確認済みとして承認してください（confirm_privacy）',
    409,
    'PRIVACY_HOLD'
  );

export function nextAt(previous: string) {
  const now = nowSql();
  return now > previous ? now : new Date(Date.parse(previous.replace(' ', 'T') + 'Z') + 1000).toISOString().replace('T', ' ').slice(0, 19);
}

const EDITABLE_KEYS = [
  'title',
  'body',
  'kind',
  'applies_to',
  'source_wiki_version',
  'source_section',
  'effective_from',
  'expires_at',
  'is_internal',
] as const;

async function editMemory(
  env: MemoryEnv,
  user: AuthUser,
  row: MemoryRecord,
  body: RequestBody,
  unchanged: SQL,
  stale: () => Promise<MemoryConflict>
) {
  const db = env.DB;
  if (row.status === 'revoked' || row.status === 'superseded')
    throw new MemoryError('失効・置換済みのメモリは編集できません。新しいメモリを登録してください。', 409, 'CONFLICT');
  if (!EDITABLE_KEYS.some((key) => body[key] !== undefined)) {
    throw new MemoryError('変更する項目を指定してください');
  }
  const content: Content = {
    title: textField(body, 'title') ?? row.title,
    body: textField(body, 'body') ?? row.body,
    kind: oneOf(body.kind, KINDS, 'kind') ?? row.kind,
    applies_to: textField(body, 'applies_to') ?? row.applies_to,
    source_issue_id: row.source_issue_id,
    source_wiki_id: row.source_wiki_id,
    source_wiki_version:
      row.source_wiki_id === null ? null : (idValue(body.source_wiki_version, 'source_wiki_version') ?? row.source_wiki_version),
    source_document_id: row.source_document_id,
    source_section: textField(body, 'source_section') ?? row.source_section,
    effective_from: timeValue(body.effective_from, 'effective_from') ?? (body.effective_from === undefined ? row.effective_from : null),
    expires_at: timeValue(body.expires_at, 'expires_at') ?? (body.expires_at === undefined ? row.expires_at : null),
  };
  checkWindow(content);
  const privacy = await guardPrivacy(db, row, content);
  const injected = await needsInstructionReview(content, row);
  if (privacy.state === 'held' && row.status === 'approved' && row.scope_type !== 'personal' && body.confirm_privacy !== true)
    throw privacyHold();
  let internal = row.is_internal;
  if (body.is_internal !== undefined) {
    if (row.scope_type !== 'project') throw new MemoryError('社内限定を切り替えられるのはプロジェクトのメモリだけです');
    internal = body.is_internal === true || body.is_internal === 1 ? 1 : 0;
    const wikiInternal =
      row.source_wiki_id !== null &&
      (await db.prepare('SELECT is_internal FROM wikis WHERE id = ?').bind(row.source_wiki_id).first<{ is_internal: number }>())
        ?.is_internal === 1;
    if (!internal && wikiInternal) throw new MemoryError('社内限定の Wiki を出典にしたメモリは社内限定のままにしてください');
  }
  const rescoped = internal !== row.is_internal;
  const scope_key = scopeKeyOf({ ...row, is_internal: internal });
  const version = row.version + 1;
  const now = nowSql();
  const changes = sql`title = ${content.title}, body = ${content.body}, kind = ${content.kind}, applies_to = ${content.applies_to},
    source_wiki_version = ${content.source_wiki_version}, source_section = ${content.source_section}, effective_from = ${content.effective_from},
    expires_at = ${content.expires_at}, source_fingerprint = ${fingerprint(content, row.source_fingerprint.startsWith('memory:') ? Number(row.source_fingerprint.slice(7)) : undefined)},
    version = ${version}, is_internal = ${internal}, scope_key = ${scope_key}, scope_generation = sm.scope_generation + ${rescoped ? 1 : 0},
    privacy_state = ${privacy.state}, content_hash = ${await contentHash(content)},
    updated_by = ${user.id}, updated_at = ${nextAt(row.updated_at)}${injected ? sql`, status = 'proposed', approved_by = NULL, approved_at = NULL` : sql``}`;
  // An index key or recalled id names one version and audience, so after this change none of them is read again.
  // A replacement sent back to review gives the memories it replaced their place again.
  const demoted = injected && row.status === 'approved';
  const restore = sql`UPDATE shared_memories AS sm SET status = 'approved', superseded_by = NULL, updated_at = ${now},
    expires_at = CASE WHEN sm.expires_at >= ${row.effective_from ?? row.approved_at ?? now} THEN NULL ELSE sm.expires_at END
    WHERE sm.superseded_by = ${row.id} AND sm.status = 'superseded'
    AND EXISTS (SELECT 1 FROM shared_memories n WHERE n.id = ${row.id} AND n.version = ${version}) RETURNING id`;
  const results = await db.batch([...retire(db, unchanged, changes), ...(demoted ? [statement(db, restore)] : [])]);
  await flushKeys(env, results);
  if (!results[1].results.length) throw await stale();
  const restored = demoted ? (results[2].results as { id: number }[]).map((r) => r.id) : [];
  if (restored.length) await closeRevisions(db, restored, 'approved');
  const saved = (await orm(db).select().from(sharedMemories).where(eq(sharedMemories.id, row.id)).get())!;
  const ended = content.effective_from && content.effective_from > now ? content.effective_from : now;
  await db.batch([
    db
      .prepare(
        'UPDATE shared_memory_revisions SET expires_at = ? WHERE memory_id = ? AND version = ? AND (expires_at IS NULL OR expires_at > ?)'
      )
      .bind(ended, row.id, row.version, ended),
    revisionOf(db, saved, user.id),
    ...ftsOf(db, saved),
    ...(await mentionStatements(db, saved)),
  ]);
  for (const id of saved.status === 'approved' ? [saved.id] : restored) await syncMemory(env, id);
  if ((rescoped && internal === 1) || demoted) await withdrawPromoted(env, [saved.id]);
}

export async function deleteMemory(env: MemoryEnv, user: AuthUser, id: number) {
  const row = await manageable(env.DB, user, id);
  await withdrawPromoted(env, [id]);
  const removed = await env.DB.prepare('DELETE FROM shared_memories WHERE id = ? AND updated_at = ? RETURNING index_key')
    .bind(id, row.updated_at)
    .first<{ index_key: string | null }>();
  if (!removed) throw new MemoryError('メモリが変更されました。再度確認してください。', 409, 'CONFLICT');
  if (removed.index_key && env.STORAGE) {
    await flushStorageDeletes({ DB: env.DB, STORAGE: env.STORAGE }, [removed.index_key]).catch((err: unknown) =>
      console.error('Memory object deletion deferred:', err)
    );
  }
}

export async function syncMemoryFor(env: MemoryEnv, user: AuthUser, id: number) {
  await manageable(env.DB, user, id);
  await syncMemory(env, id);
  return getMemory(env.DB, user, id, false);
}

function markdown(m: SharedMemoryRow, projectKey: string | null) {
  const meta = {
    scope: m.scope_key,
    memory_id: m.id,
    version: m.version,
    scope_generation: m.scope_generation,
    ...(projectKey ? { project_key: projectKey } : {}),
    kind: m.kind,
    title: m.title,
    source_section: m.source_section,
  };
  const front = Object.entries(meta).map(([k, v]) => `${k}: ${typeof v === 'string' ? JSON.stringify(v) : v}`);
  return ['---', ...front, '---', '', `# ${m.title}`, '', m.body, ...(m.applies_to ? ['', `適用: ${m.applies_to}`] : []), ''].join('\n');
}

/** A nightly digest or project card, written from other memories and recorded with their versions. */
export const isDigest = (m: Pick<SharedMemoryRow, 'source_fingerprint'>) => /^(digest|dream):/.test(m.source_fingerprint);
export const NOT_DIGEST = sql`sm.source_fingerprint NOT LIKE 'digest:%' AND sm.source_fingerprint NOT LIKE 'dream:%'`;

/** The `sync_error` the `brain_user_suspending` trigger leaves on a row whose R2 copy suspension removed. */
const SUSPENDED_COPY = 'ユーザー停止により同期を解除しました';

/**
 * A member back from suspension gets back the copies outside D1 that suspension removed: the scheduled worker rebuilds
 * the Vectorize and Agent Memory copies, and with R2 sync on, the rows that had an R2 copy show as `failed` until the
 * member runs a sync. Rows that were only in D1 stay as they were.
 */
export async function resumeCopies(env: MemoryEnv, userId: number) {
  const [brain, settings] = await Promise.all([brainSettings(env.DB), memorySettings(env.DB)]);
  const own = `status = 'approved' AND privacy_state <> 'held' AND ((scope_type = 'personal' AND owner_user_id = ?1)
    OR (scope_type = 'bot' AND connector_grant_id IN (SELECT id FROM mcp_grants WHERE user_id = ?1)))`;
  const work: D1PreparedStatement[] = [];
  if (brain.consentAt && (brain.vector || brain.agentMemory))
    work.push(
      env.DB.prepare(
        `INSERT INTO brain_queue (task, target_type, target_id) SELECT 'sync', 'memory', id FROM shared_memories WHERE ${own}
         ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = datetime('now'), generation = generation + 1, state = 'pending', attempts = 0`
      ).bind(userId)
    );
  if (env.STORAGE && settings.memory_r2_sync_enabled)
    work.push(
      env.DB.prepare(
        `UPDATE shared_memories SET sync_state = 'failed', sync_error = ?2 WHERE ${own} AND sync_state = 'local_only' AND sync_error = ?3`
      ).bind(userId, 'メンバーの再開後、R2 へまだ書き出していません。tasklog memory sync で再同期してください', SUSPENDED_COPY)
    );
  if (work.length) await env.DB.batch(work);
}

/** Asks the scheduled worker to bring the Vectorize and Agent Memory copies of a memory in line with D1. */
export function queueCopySync(db: D1Database, id: number) {
  return db
    .prepare(
      `INSERT INTO brain_queue (task, target_type, target_id) VALUES ('sync', 'memory', ?)
       ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = datetime('now'), generation = generation + 1, state = 'pending', attempts = 0`
    )
    .bind(id)
    .run();
}

/**
 * Text that may leave D1 (including `source_section` redacted), or null when not approved, held, a digest, taken
 * without consent, or personal or of an AI connection whose member is no longer active.
 */
export async function outboundText(db: D1Database, m: SharedMemoryRow, brain?: BrainSettings) {
  // A nightly digest copies its members' text, so it stays in D1 where a change to any member hides it at once.
  if (m.status !== 'approved' || m.privacy_state === 'held' || isDigest(m)) return null;
  const settings = brain ?? (await brainSettings(db));
  if ((m.origin === 'source' || m.origin === 'ai') && !settings.consentAt) return null;
  if (
    (m.scope_type === 'personal' || m.scope_type === 'bot') &&
    !(await db
      .prepare(`SELECT 1 FROM users WHERE status = 'active' AND id = COALESCE(?, (SELECT user_id FROM mcp_grants WHERE id = ?))`)
      .bind(m.owner_user_id, m.connector_grant_id)
      .first())
  )
    return null;
  const checked = redactFields(
    { title: m.title, body: m.body, applies_to: m.applies_to, source_section: m.source_section },
    await privacyTerms(db, settings)
  );
  return checked.state === 'held' ? null : checked.fields;
}

/**
 * Puts an approved memory's current version in cloud storage under a key of its id, version and audience generation,
 * then points D1 at it (re-checking consent generation for automatic memories) and deletes the replaced key.
 * Vectorize/Agent Memory copies are queued whenever enabled with consent even while temporarily paused.
 */
export async function syncMemory(env: MemoryEnv, id: number): Promise<void> {
  const db = env.DB;
  const m = await orm(db).select().from(sharedMemories).where(eq(sharedMemories.id, id)).get();
  if (!m) return;
  const [settings, brain] = await Promise.all([memorySettings(db), brainSettings(db)]);
  const outbound = await outboundText(db, m, brain);
  const vectorWanted = !!env.AI && !!env.VECTORIZE && brain.vector && !!brain.consentAt;
  const agentWanted = !!env.AGENT_MEMORY && brain.agentMemory && !!brain.consentAt;
  if (m.vector_id || m.external_memory_id || (outbound && (vectorWanted || agentWanted))) {
    await queueCopySync(db, m.id);
  }
  const consentGuard =
    m.origin === 'source' || m.origin === 'ai'
      ? sql`AND EXISTS (SELECT 1 FROM org_settings WHERE id = 1 AND memory_r2_sync_enabled = 1 AND brain_consent_at IS NOT NULL AND brain_consent_generation = ${brain.consentGeneration})`
      : sql`AND EXISTS (SELECT 1 FROM org_settings WHERE id = 1 AND memory_r2_sync_enabled = 1)`;
  const same = sql`sm.id = ${m.id} AND sm.version = ${m.version} AND sm.scope_generation = ${m.scope_generation} AND sm.status = 'approved' ${consentGuard}`;
  if (!outbound || !env.STORAGE || settings.memory_r2_sync_enabled === 0) {
    if (m.index_key) {
      const results = await db.batch([
        db.prepare('INSERT OR IGNORE INTO pending_storage_deletes (r2_key) VALUES (?) RETURNING r2_key').bind(m.index_key),
        db.prepare('UPDATE shared_memories SET index_key = NULL WHERE id = ? AND index_key = ?').bind(m.id, m.index_key),
      ]);
      await flushKeys(env, results);
    }
    const note =
      m.status !== 'approved' || outbound
        ? ''
        : isDigest(m)
          ? 'まとめは材料の変更にすぐ追従できるよう、D1 の外には出していません'
          : '個人情報の確認待ち、または外部処理の同意前のため、D1 の外には出していません';
    await db.prepare("UPDATE shared_memories SET sync_state = 'local_only', sync_error = ? WHERE id = ?").bind(note, m.id).run();
    return;
  }
  const key = `memories/${m.scope_key}/m${m.id}-v${m.version}-g${m.scope_generation}.md`;
  if (m.index_key === key && m.sync_state === 'synced') return;
  const project =
    m.project_id === null
      ? null
      : await db.prepare('SELECT project_key FROM projects WHERE id = ?').bind(m.project_id).first<{ project_key: string }>();
  const projectKey = project?.project_key ?? null;
  try {
    // Write-ahead delete intent BEFORE STORAGE.put so a crash or concurrent consent revocation cannot orphan the R2 object.
    await db
      .prepare(
        `INSERT INTO brain_r2_intents (r2_key, memory_id, run_after) VALUES (?, ?, datetime('now', '+5 minutes'))
         ON CONFLICT (r2_key) DO UPDATE SET memory_id = excluded.memory_id, run_after = excluded.run_after`
      )
      .bind(key, m.id)
      .run();
    await env.STORAGE.put(key, markdown({ ...m, ...outbound }, projectKey), {
      httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
      customMetadata: {
        scope: m.scope_key,
        memory_id: String(m.id),
        version: String(m.version),
        ...(projectKey ? { project_key: projectKey } : {}),
      },
    });
    const replaced = m.index_key && m.index_key !== key ? [m.index_key] : [];
    const results = await db.batch([
      db
        .prepare('INSERT OR IGNORE INTO pending_storage_deletes (r2_key) SELECT value FROM json_each(?) RETURNING r2_key')
        .bind(JSON.stringify(replaced)),
      statement(
        db,
        sql`UPDATE shared_memories AS sm SET index_key = ${key}, sync_state = 'synced', sync_error = '', synced_at = ${nowSql()} WHERE ${same} RETURNING id`
      ),
    ]);
    // Changed or consent revoked while the object was written: queue and immediately flush the orphan key.
    if (results[1].results.length) {
      await db.prepare('DELETE FROM brain_r2_intents WHERE r2_key = ?').bind(key).run();
    } else {
      const cleanup = await db.batch([
        db.prepare('INSERT OR IGNORE INTO pending_storage_deletes (r2_key) VALUES (?) RETURNING r2_key').bind(key),
        db.prepare('DELETE FROM brain_r2_intents WHERE r2_key = ?').bind(key),
      ]);
      await flushKeys(env, cleanup);
    }
    await flushKeys(env, results);
  } catch (err) {
    console.error('Memory sync failed:', err instanceof Error ? err.name : 'error');
    // Keep/promote the write-ahead intent so a timed-out write that landed on R2 is still reclaimed.
    await db
      .prepare(
        `UPDATE brain_r2_intents SET run_after = datetime('now') WHERE r2_key = ?
         AND NOT EXISTS (SELECT 1 FROM shared_memories WHERE index_key = ?)`
      )
      .bind(key, key)
      .run()
      .catch(() => {});
    await db
      .prepare("UPDATE shared_memories SET sync_state = 'failed', sync_error = ? WHERE id = ?")
      .bind('R2 への書き出しに失敗しました。再同期してください', m.id)
      .run();
  }
}

/**
 * Statements that move the shared project memories matching `cites` to their project's internal audience and revoke
 * those of AI connections, ending their copies outside D1. Run in the batch of the change that makes the original
 * internal, with `cites` guarded by that change, so a 409 conflict never moves a memory.
 */
function protectStatements(db: D1Database, cites: SQL): D1PreparedStatement[] {
  const now = nowSql();
  const later = sql`updated_at = CASE WHEN sm.updated_at >= ${now} THEN datetime(sm.updated_at, '+1 second') ELSE ${now} END`;
  return [
    ...retire(
      db,
      sql`${cites} AND sm.is_internal = 0 AND sm.scope_type = 'project'`,
      sql`is_internal = 1, scope_key = 'project-p' || sm.project_id || '-internal', scope_generation = sm.scope_generation + 1, ${later}`
    ),
    ...retire(
      db,
      sql`${cites} AND sm.is_internal = 0 AND sm.scope_type = 'bot' AND sm.status <> 'revoked'`,
      sql`status = 'revoked', revoked_at = ${now}, ${later}`
    ),
  ];
}

/** `protectStatements` for a Wiki page turning internal: the memories citing or linking it. */
export function protectWikiMemoryStatements(db: D1Database, projectId: number, wikiId: number, wikiGuard: SQL): D1PreparedStatement[] {
  return protectStatements(
    db,
    sql`sm.project_id = ${projectId} AND (sm.source_wiki_id = ${wikiId}
      OR sm.id IN (SELECT memory_id FROM shared_memory_links WHERE target_type = 'wiki' AND target_id = ${wikiId})) AND (${wikiGuard})`
  );
}

/** `protectStatements` for a comment turning internal: the memories taken from it, including approved AI drafts. */
export function protectCommentMemoryStatements(db: D1Database, commentId: number, guard: SQL): D1PreparedStatement[] {
  return protectStatements(
    db,
    sql`sm.origin IN ('source', 'ai') AND sm.id IN (SELECT memory_id FROM brain_sources WHERE source_type = 'comment' AND source_id = ${commentId})
      AND (${guard})`
  );
}

/** Post-commit follow-up for `protectStatements`: closes revoked revisions, withdraws promotions, flushes R2 keys, re-syncs internal copies. */
export async function finishProtectMemories(env: MemoryEnv, results: D1Result[]) {
  const movedKeys = results[0];
  const movedIds = (results[1].results as { id: number }[]).map((r) => r.id);
  const revokedKeys = results[2];
  const revokedIds = (results[3].results as { id: number }[]).map((r) => r.id);
  await flushKeys(env, [movedKeys]);
  await flushKeys(env, [revokedKeys]);
  if (revokedIds.length) await closeRevisions(env.DB, revokedIds, 'revoked');
  if (movedIds.length) await withdrawPromoted(env, movedIds);
  if (revokedIds.length) await withdrawPromoted(env, revokedIds);
  for (const id of movedIds) await syncMemory(env, id);
}

/**
 * Standalone helper for tests/callers: moves project memories citing an internal wiki to internal and revokes bot memories.
 */
export async function protectWikiMemories(env: MemoryEnv, projectId: number, wikiId: number) {
  const results = await env.DB.batch(protectWikiMemoryStatements(env.DB, projectId, wikiId, sql`1`));
  await finishProtectMemories(env, results);
}

/**
 * Statements to run with a change of a connection: revokes memories of that connection for projects it no longer shares,
 * guarantees `updated_at` advances past same-second optimistic locks, closes their current revision to `'revoked'`,
 * and queues their cloud copies for deletion in the same atomic batch.
 */
export function grantMemoryChanges(db: D1Database, grantId: number, userId: number, projectIds: string | null): D1PreparedStatement[] {
  const leaving =
    projectIds === null
      ? sql`sm.connector_grant_id = ${grantId}`
      : sql`sm.connector_grant_id = ${grantId} AND sm.project_id NOT IN (SELECT value FROM json_each(${projectIds}))`;
  const where = sql`${leaving} AND EXISTS (SELECT 1 FROM mcp_grants WHERE id = ${grantId} AND user_id = ${userId})`;
  const now = nowSql();
  return [
    ...retire(
      db,
      where,
      sql`status = 'revoked', revoked_at = ${now},
        updated_at = CASE WHEN sm.updated_at >= ${now} THEN datetime(sm.updated_at, '+1 second') ELSE ${now} END`
    ),
    statement(
      db,
      sql`UPDATE shared_memory_revisions SET status = 'revoked'
        WHERE memory_id IN (SELECT sm.id FROM shared_memories sm WHERE ${where})
          AND version = (SELECT sm.version FROM shared_memories sm WHERE sm.id = shared_memory_revisions.memory_id)`
    ),
  ];
}
