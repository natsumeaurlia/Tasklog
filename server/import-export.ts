import { parseImportedChecklists } from './checklists.ts';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES } from './db.ts';
import { isValidHexColor, nowSql, sanitizeProjectKey } from './http.ts';
import type { AuthUser, RequestBody, UserRole, UserRow } from './types.ts';
import { DEFAULT_THEME, isThemeId } from './themes.ts';
import { isIssueDate, isTimeOfDay } from './time-of-day.ts';
import { AVATAR_COLORS, validEmail } from './users.ts';

export interface ImportedProject {
  project: { id: number; project_key: string; name: string };
  counts: { issues: number; comments: number; wikis: number };
}

interface BatchStatement {
  stmt: D1PreparedStatement;
  bytes: number;
  returnsRows?: boolean;
}

export interface StagedImport extends ImportedProject {
  memberRows: unknown[][];
}

/** A person an export names. Its issues and comments point at them by `ref`, an id only the export uses. */
export interface BundleUser {
  ref: string;
  name: string;
  email: string;
  role: Exclude<UserRole, 'admin'>;
  /** Their role in the exported project; the import gives them the same role in the new one. */
  project_role?: UserRole | null;
}

/** The Tasklog user each bundle user stands for, and how many accounts the import added. */
export interface UserLinks {
  byBundle: Map<string, number>[];
  invited: number;
  invitedIds?: number[];
  reservedStagedIds?: number[];
}

/** Reads the `users` of one project bundle. Entries without a ref are dropped. */
export function parseBundleUsers(raw: unknown): BundleUser[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.flatMap((u: RequestBody | null) => {
    const ref = String(u?.ref ?? '').trim();
    if (!u || !ref || seen.has(ref)) return [];
    seen.add(ref);
    return [
      {
        ref,
        name: String(u.name || '').trim() || ref,
        email: String(u.email || '')
          .trim()
          .toLowerCase(),
        role: u.role === 'guest' ? 'guest' : 'member',
        project_role: u.project_role === null ? null : ['admin', 'member', 'guest'].includes(u.project_role) ? u.project_role : undefined,
      },
    ];
  });
}

/**
 * Decides the Tasklog user behind each bundle user. `choices` holds what the importer picked for a ref:
 * a user id, or null for no link. A ref without a choice links to the user with the same email address,
 * and gets an invite-pending account when there is none, but only a space admin's import adds accounts.
 */
export async function linkBundleUsers(
  db: D1Database,
  importer: AuthUser,
  groups: BundleUser[][],
  choices: Record<string, unknown> = {}
): Promise<UserLinks> {
  const byBundle = groups.map(() => new Map<string, number>());
  let invited = 0;
  const dedupedUsers = groups.flatMap((group, i) => {
    const seen = new Set<string>();
    return group.flatMap((u) => {
      if (seen.has(u.ref)) return [];
      seen.add(u.ref);
      return [{ ...u, byRef: byBundle[i] }];
    });
  });
  const choiceIds = new Set<number>();
  const lookupEmails = new Set<string>();
  for (const u of dedupedUsers) {
    const choice = choices[u.ref];
    if (choice === null) continue;
    if (typeof choice === 'number') choiceIds.add(choice);
    else if (u.email) lookupEmails.add(u.email);
  }

  const existingById = new Map<number, boolean>();
  const existingByEmail = new Map<string, { id: number; staged: boolean }>();
  const existingUserIds = new Set<string>();
  const stageFilter = importer.role === 'admin' ? '' : 'import_staging = 0 AND ';
  const loadStmts: BatchStatement[] = [
    ...chunkJsonArrays([...choiceIds]).map((idsJson) =>
      bindSql(
        db,
        `SELECT id, LOWER(email) AS email, import_staging FROM users WHERE ${stageFilter}id IN (SELECT value FROM json_each(?))`,
        [idsJson],
        true
      )
    ),
    ...chunkJsonArrays([...lookupEmails]).map((emailsJson) =>
      bindSql(
        db,
        `SELECT id, LOWER(email) AS email, import_staging FROM users WHERE ${stageFilter}LOWER(email) IN (SELECT value FROM json_each(?))`,
        [emailsJson],
        true
      )
    ),
  ];
  const loadUserIds = importer.role === 'admin' && lookupEmails.size > 0;
  if (loadUserIds) loadStmts.push(bindSql(db, 'SELECT user_id FROM users', [], true));
  const stagedCandidates = new Set<number>();
  if (loadStmts.length > 0) {
    const res = await runBatched(db, loadStmts);
    const lookupRes = loadUserIds ? res.slice(0, -1) : res;
    for (const r of lookupRes) {
      for (const row of r.results as { id: number; email: string; import_staging: number }[]) {
        const staged = row.import_staging > 0;
        existingById.set(row.id, staged);
        existingByEmail.set(row.email, { id: row.id, staged });
        if (staged) stagedCandidates.add(row.id);
      }
    }
    if (loadUserIds) {
      for (const r of res[res.length - 1].results as { user_id: string }[]) existingUserIds.add(r.user_id);
    }
  }

  const reservedStagedIds: number[] = [];
  const idByUserId = new Map<string, number>();
  try {
    if (stagedCandidates.size > 0) {
      const candidateIds = [...stagedCandidates];
      const observed = new Map<number, number>();
      for (const idsJson of chunkJsonArrays(candidateIds, 500_000)) {
        const [, selRes] = await db.batch([
          bindSql(
            db,
            "UPDATE users SET import_staging = import_staging + 1, updated_at = datetime('now') WHERE import_staging > 0 AND id IN (SELECT value FROM json_each(?))",
            [idsJson]
          ).stmt,
          bindSql(db, 'SELECT id, import_staging FROM users WHERE id IN (SELECT value FROM json_each(?))', [idsJson], true).stmt,
        ]);
        for (const row of selRes.results as { id: number; import_staging: number }[]) {
          observed.set(row.id, row.import_staging);
          if (row.import_staging > 0) reservedStagedIds.push(row.id);
        }
      }
      const vanishedIds = new Set<number>();
      for (const id of candidateIds) {
        if (!observed.has(id)) {
          vanishedIds.add(id);
          existingById.delete(id);
        }
      }
      if (vanishedIds.size > 0) {
        for (const [email, entry] of existingByEmail) {
          if (vanishedIds.has(entry.id)) existingByEmail.delete(email);
        }
      }
    }

    const toInvite: { userId: string; email: string; name: string; role: Exclude<UserRole, 'admin'>; color: string }[] = [];
    const pendingByEmail = new Map<string, number>();
    const pendingRefLinks: [Map<string, number>, string, number][] = [];
    for (const u of dedupedUsers) {
      const choice = choices[u.ref];
      if (choice === null) continue;
      if (typeof choice === 'number') {
        if (existingById.has(choice)) u.byRef.set(u.ref, choice);
        continue;
      }
      // Sign-in reads one field as an email address or a user ID, so an address with no `@` could shadow a user ID.
      const existing = existingByEmail.get(u.email);
      if (existing !== undefined) {
        u.byRef.set(u.ref, existing.id);
      } else if (importer.role === 'admin' && validEmail(u.email)) {
        let inviteIdx = pendingByEmail.get(u.email);
        if (inviteIdx === undefined) {
          const base =
            (u.email.split('@')[0] || '')
              .toLowerCase()
              .replace(/[^a-z0-9_.-]/g, '')
              .slice(0, 28) || 'user';
          let userId = base;
          for (let n = 2; existingUserIds.has(userId); n++) userId = `${base}${n}`;
          existingUserIds.add(userId);
          const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
          inviteIdx = toInvite.push({ userId, email: u.email, name: u.name, role: u.role, color }) - 1;
          pendingByEmail.set(u.email, inviteIdx);
        }
        pendingRefLinks.push([u.byRef, u.ref, inviteIdx]);
      }
    }

    if (toInvite.length > 0) {
      const inviteRows = toInvite.map((u) => [u.userId, u.email, u.name, '', u.role, 'invited', u.color, 1]);
      const stmts = buildMultiInsert(
        db,
        'users',
        ['user_id', 'email', 'name', 'password_hash', 'role', 'status', 'avatar_color', 'import_staging'],
        inviteRows,
        { returning: 'id, user_id' }
      );
      const inviteHeartbeat = createImportHeartbeat(
        db,
        () => [],
        () => [...idByUserId.values(), ...reservedStagedIds]
      );
      await runBatched(db, stmts, async (res) => {
        for (const r of res) {
          for (const row of r.results as { id: number; user_id: string }[]) idByUserId.set(row.user_id, row.id);
        }
        await inviteHeartbeat();
      });
      invited = idByUserId.size;
      for (const [byRef, ref, idx] of pendingRefLinks) {
        const uid = idByUserId.get(toInvite[idx].userId);
        if (uid !== undefined) byRef.set(ref, uid);
      }
    }
  } catch (err) {
    const stagedIds = [...idByUserId.values(), ...reservedStagedIds];
    try {
      await cleanupInvitedUsers(db, stagedIds);
    } catch (cleanupErr) {
      console.error('Failed to roll back invited users:', stagedIds, cleanupErr);
      throw new Error(`${(err as Error).message} (招待ユーザーの後始末に失敗: ${(cleanupErr as Error).message})`);
    }
    throw err;
  }
  return { byBundle, invited, invitedIds: [...idByUserId.values()], reservedStagedIds };
}

/** Deletes unreferenced invite-pending user rows created during a failed import, or releases shared reservations. */
export async function cleanupInvitedUsers(db: D1Database, userIds: readonly number[]): Promise<void> {
  if (userIds.length === 0) return;
  const deleteSql = `DELETE FROM users
     WHERE import_staging = 1
       AND status = 'invited'
       AND invite_token_hash IS NULL
       AND id IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM project_members pm WHERE pm.user_id = users.id)
       AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.created_by = users.id)
       AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.created_by = users.id)
       AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.updated_by = users.id)
       AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.assignee_id = users.id)
       AND NOT EXISTS (SELECT 1 FROM issue_comments cm WHERE cm.created_by = users.id)
       AND NOT EXISTS (SELECT 1 FROM wikis w WHERE w.created_by = users.id)
       AND NOT EXISTS (SELECT 1 FROM wikis w WHERE w.updated_by = users.id)`;
  const releaseSql = `UPDATE users
     SET import_staging = import_staging - 1
     WHERE import_staging > 1
       AND id IN (SELECT value FROM json_each(?))`;
  for (const idsJson of chunkJsonArrays(userIds, 500_000)) {
    await db.batch([bindSql(db, deleteSql, [idsJson]).stmt, bindSql(db, releaseSql, [idsJson]).stmt]);
  }
}

const D1_MAX_PARAMS = 100;
const MAX_INSERT_PAYLOAD_BYTES = 900_000;
const MAX_BATCH_STATEMENTS = 250;
const MAX_BATCH_PAYLOAD_BYTES = 1_500_000;
const STMT_JSON_FRAMING = 21;
const STALE_IMPORT_SECONDS = 300;
const utf8 = new TextEncoder();

const isRecord = (v: unknown): v is RequestBody => v !== null && typeof v === 'object' && !Array.isArray(v);
const isScalar = (v: unknown) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const hasName = (v: unknown): v is RequestBody => isRecord(v) && v.name !== undefined && v.name !== null && v.name !== '';

function paramBytes(v: unknown): number {
  if (v === null || v === undefined) return 4;
  if (typeof v === 'boolean') return v ? 4 : 5;
  if (typeof v === 'number') return String(v).length;
  if (typeof v === 'string') return v.length === 0 ? 2 : utf8.encode(JSON.stringify(v)).byteLength;
  return 16;
}

function chunkJsonArrays(values: readonly unknown[], maxBytes = MAX_INSERT_PAYLOAD_BYTES): string[] {
  const chunks: string[] = [];
  let parts: string[] = [];
  let size = 2;
  for (const value of values) {
    const encoded = JSON.stringify(value);
    const itemBytes = utf8.encode(encoded).byteLength;
    const sep = parts.length > 0 ? 1 : 0;
    if (parts.length > 0 && size + sep + itemBytes > maxBytes) {
      chunks.push(`[${parts.join(',')}]`);
      parts = [];
      size = 2;
    }
    parts.push(encoded);
    size += (parts.length > 1 ? 1 : 0) + itemBytes;
  }
  if (parts.length > 0) chunks.push(`[${parts.join(',')}]`);
  return chunks;
}

/** Rejects malformed or unknown `category_refs` before creating users or projects during JSON import. */
export function validateBundleCategories(bundle: RequestBody): void {
  // A category without a name is not created, as on main. A ref to it is known, and the issue goes in without it.
  const declaredRefs = new Set<string>();
  for (const cat of Array.isArray(bundle.categories) ? bundle.categories : []) {
    if (cat && cat.ref !== undefined && cat.ref !== null) declaredRefs.add(String(cat.ref));
  }
  for (const item of Array.isArray(bundle.issues) ? bundle.issues : []) {
    if (!item || item.category_refs === undefined) continue;
    if (!Array.isArray(item.category_refs)) {
      throw new Error('category_refs は配列で指定してください');
    }
    for (const rawRef of item.category_refs) {
      if ((typeof rawRef !== 'string' && typeof rawRef !== 'number') || !declaredRefs.has(String(rawRef))) {
        throw new Error(`不明なカテゴリー参照が含まれています: ${String(rawRef)}`);
      }
    }
  }
}

/** Validates bundle list shapes before creating a project or inviting users. */
export function bundleListsError(bundle: unknown): string | null {
  if (!isRecord(bundle)) return 'プロジェクトの内容がありません';
  for (const key of [
    'users',
    'issueTypes',
    'statuses',
    'categories',
    'milestones',
    'customFields',
    'issues',
    'relations',
    'wikis',
  ] as const) {
    const items = bundle[key];
    if (items !== undefined && !Array.isArray(items)) return `${key} は配列で指定してください`;
  }
  for (const key of ['issueTypes', 'statuses'] as const) {
    const items = bundle[key];
    if (!Array.isArray(items)) continue;
    if (items.some((it) => !isRecord(it) || it.name === undefined || it.name === null || !isScalar(it.name))) {
      return `${key} の項目には name が必要です`;
    }
  }
  for (const key of ['categories', 'milestones'] as const) {
    const items = bundle[key];
    if (!Array.isArray(items)) continue;
    const fields = key === 'milestones' ? ['name', 'description', 'start_date', 'release_due_date'] : ['name'];
    for (const it of items) {
      if (it === null || it === undefined) return `${key} に空の項目があります`;
      if (!hasName(it)) continue;
      if (fields.some((f) => it[f] !== undefined && !isScalar(it[f]))) return `${key} の項目に使えない値があります`;
    }
  }
  validateBundleCategories(bundle);
  if (Array.isArray(bundle.customFields)) {
    for (const f of bundle.customFields) {
      if (!isRecord(f) || f.options === undefined) continue;
      if (!Array.isArray(f.options) || !f.options.every(isScalar)) return 'options は値の配列で指定してください';
    }
  }
  if (Array.isArray(bundle.issues)) {
    for (const it of bundle.issues) {
      if (!isRecord(it)) continue;
      parseImportedChecklists(it.checklists);
      if (['summary', 'description', 'created_at'].some((key) => it[key] !== undefined && !isScalar(it[key])))
        return 'issues の項目に使えない値があります';
      if (Array.isArray(it.comments)) {
        for (const cm of it.comments) {
          if (!isRecord(cm)) continue;
          if (['content', 'created_at'].some((key) => cm[key] !== undefined && !isScalar(cm[key])))
            return 'comments の項目に使えない値があります';
          if (cm.change_log !== undefined && !Array.isArray(cm.change_log)) return 'change_log は配列で指定してください';
          if (Array.isArray(cm.change_log) && cm.change_log.some((ch) => !isRecord(ch))) {
            return 'change_log の項目に使えない値があります';
          }
        }
      }
    }
  }
  if (Array.isArray(bundle.wikis)) {
    for (const w of bundle.wikis) {
      if (isRecord(w) && w.tags !== undefined && !Array.isArray(w.tags)) return 'tags は配列で指定してください';
      if (!hasName(w)) continue;
      if ((w.created_at !== undefined && !isScalar(w.created_at)) || (w.updated_at !== undefined && !isScalar(w.updated_at))) {
        return 'wikis の項目に使えない値があります';
      }
    }
  }
  return null;
}

function bindSql(db: D1Database, sql: string, params: readonly unknown[], returnsRows = false): BatchStatement {
  let bytes = utf8.encode(JSON.stringify(sql)).byteLength + params.length + STMT_JSON_FRAMING;
  for (const p of params) bytes += paramBytes(p);
  return { stmt: db.prepare(sql).bind(...params), bytes, returnsRows };
}

/**
 * Builds multi-row `INSERT` statements staying within D1's 100-parameter and payload limits,
 * falling back to 1-row statements for oversized rows.
 */
function buildMultiInsert(
  db: D1Database,
  table: string,
  columns: readonly string[],
  rows: readonly unknown[][],
  { ignore = false, returning = '', rowExpr = '', paramsPerRow = 0 } = {}
): BatchStatement[] {
  if (rows.length === 0) return [];
  const rowParams = paramsPerRow || columns.length;
  const maxRows = Math.max(1, Math.floor(D1_MAX_PARAMS / rowParams));
  const rowPlaceholder = rowExpr || `(${Array(columns.length).fill('?').join(', ')})`;
  const prefix = `${ignore ? 'INSERT OR IGNORE INTO' : 'INSERT INTO'} ${table} (${columns.join(', ')}) VALUES `;
  const suffix = returning ? ` RETURNING ${returning}` : '';
  const stmts: BatchStatement[] = [];
  const prepCache = new Map<number, { prep: D1PreparedStatement; baseBytes: number }>();

  let chunk: unknown[][] = [];
  let chunkBytes = 0;
  const flush = () => {
    if (chunk.length === 0) return;
    let cached = prepCache.get(chunk.length);
    if (!cached) {
      const sql = `${prefix}${Array(chunk.length).fill(rowPlaceholder).join(', ')}${suffix}`;
      const paramCount = chunk.length * rowParams;
      cached = {
        prep: db.prepare(sql),
        baseBytes: utf8.encode(JSON.stringify(sql)).byteLength + paramCount + STMT_JSON_FRAMING,
      };
      prepCache.set(chunk.length, cached);
    }
    stmts.push({
      stmt: cached.prep.bind(...chunk.flat()),
      bytes: cached.baseBytes + chunkBytes,
      returnsRows: Boolean(returning),
    });
    chunk = [];
    chunkBytes = 0;
  };

  for (const row of rows) {
    let rowBytes = 0;
    for (const v of row) rowBytes += paramBytes(v);
    const nextCount = chunk.length + 1;
    if (chunk.length > 0 && (nextCount > maxRows || chunkBytes + rowBytes > MAX_INSERT_PAYLOAD_BYTES)) {
      flush();
    }
    chunk.push(row);
    chunkBytes += rowBytes;
  }
  flush();
  return stmts;
}

async function runBatched(
  db: D1Database,
  entries: readonly BatchStatement[],
  onBatch?: (batchRes: D1Result[]) => void | Promise<void>
): Promise<D1Result[]> {
  if (entries.length === 0) return [];
  const results: D1Result[] = [];
  let batch: D1PreparedStatement[] = [];
  let batchBytes = 2;
  const flush = async () => {
    if (batch.length === 0) return;
    const res = await db.batch(batch);
    await onBatch?.(res);
    results.push(...res);
    batch = [];
    batchBytes = 2;
  };
  for (const { stmt, bytes, returnsRows } of entries) {
    if (bytes + 2 > MAX_BATCH_PAYLOAD_BYTES) {
      await flush();
      const single = returnsRows ? await stmt.all() : await stmt.run();
      await onBatch?.([single]);
      results.push(single);
      continue;
    }
    if (batch.length > 0 && (batch.length >= MAX_BATCH_STATEMENTS || batchBytes + bytes > MAX_BATCH_PAYLOAD_BYTES)) {
      await flush();
    }
    batch.push(stmt);
    batchBytes += bytes;
  }
  await flush();
  return results;
}

/** Display name to user id, for exports whose comments name their author but carry no ref. Shared names are left out. */
async function usersByUniqueName(db: D1Database, allowedStagedIds: readonly number[] = []): Promise<Map<string, number>> {
  const stmts: BatchStatement[] = [
    bindSql(db, 'SELECT id, name FROM users WHERE import_staging = 0', [], true),
    ...chunkJsonArrays(allowedStagedIds).map((idsJson) =>
      bindSql(db, 'SELECT id, name FROM users WHERE import_staging > 0 AND id IN (SELECT value FROM json_each(?))', [idsJson], true)
    ),
  ];
  const res = await runBatched(db, stmts);
  const byName = new Map<string, number>();
  const shared = new Set<string>();
  const seenIds = new Set<number>();
  for (const r of res) {
    for (const row of r.results as Pick<UserRow, 'id' | 'name'>[]) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      if (byName.has(row.name)) shared.add(row.name);
      byName.set(row.name, row.id);
    }
  }
  for (const name of shared) byName.delete(name);
  return byName;
}

// The issues table is not STRICT, so SQLite stores non-numeric values as text.
function importedHours(value: unknown): number | null {
  if (typeof value === 'string') value = value.trim() ? Number(value) : null;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Deletes interrupted staged projects and their unreferenced staged users older than `maxAgeSeconds`. */
export async function cleanupStaleImports(db: D1Database, maxAgeSeconds = STALE_IMPORT_SECONDS): Promise<void> {
  const cutoff = `-${Math.max(0, Math.trunc(maxAgeSeconds))} seconds`;
  await db.batch([
    db.prepare("DELETE FROM projects WHERE importing = 1 AND updated_at <= datetime('now', ?)").bind(cutoff),
    db
      .prepare(
        `DELETE FROM users
         WHERE import_staging >= 1
           AND status = 'invited'
           AND invite_token_hash IS NULL
           AND updated_at <= datetime('now', ?)
           AND NOT EXISTS (SELECT 1 FROM project_members pm WHERE pm.user_id = users.id)
           AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.created_by = users.id)
           AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.created_by = users.id)
           AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.updated_by = users.id)
           AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.assignee_id = users.id)
           AND NOT EXISTS (SELECT 1 FROM issue_comments cm WHERE cm.created_by = users.id)
           AND NOT EXISTS (SELECT 1 FROM wikis w WHERE w.created_by = users.id)
           AND NOT EXISTS (SELECT 1 FROM wikis w WHERE w.updated_by = users.id)`
      )
      .bind(cutoff),
  ]);
}

export const MAX_IMPORT_PROJECTS = 20_000;

/** Refreshes staged import timestamps so active long imports are never reaped as stale. */
export async function touchImportStaging(db: D1Database, projectIds: readonly number[], userIds: readonly number[]): Promise<void> {
  const stmts: BatchStatement[] = [
    ...chunkJsonArrays(projectIds).map((idsJson) =>
      bindSql(db, "UPDATE projects SET updated_at = datetime('now') WHERE id IN (SELECT value FROM json_each(?)) AND importing = 1", [
        idsJson,
      ])
    ),
    ...chunkJsonArrays(userIds).map((idsJson) =>
      bindSql(db, "UPDATE users SET updated_at = datetime('now') WHERE id IN (SELECT value FROM json_each(?)) AND import_staging >= 1", [
        idsJson,
      ])
    ),
  ];
  if (stmts.length > 0) await runBatched(db, stmts);
}

export function createImportHeartbeat(
  db: D1Database,
  projectIds: () => readonly number[],
  userIds: readonly number[] | (() => readonly number[])
) {
  let lastTouch = Date.now();
  return async () => {
    if (Date.now() - lastTouch >= 60_000) {
      lastTouch = Date.now();
      await touchImportStaging(db, projectIds(), typeof userIds === 'function' ? userIds() : userIds);
    }
  };
}

export async function deleteImportedProjects(db: D1Database, projectIds: readonly number[], cause: unknown): Promise<void> {
  if (projectIds.length === 0) return;
  try {
    await runBatched(
      db,
      chunkJsonArrays(projectIds).map((idsJson) =>
        bindSql(db, 'DELETE FROM projects WHERE importing = 1 AND id IN (SELECT value FROM json_each(?))', [idsJson])
      )
    );
  } catch (cleanupErr) {
    console.error('Failed to roll back imported projects:', projectIds, cleanupErr);
    const causeMsg = cause instanceof Error ? cause.message : String(cause);
    const cleanupMsg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
    throw new Error(`${causeMsg} (プロジェクトの後始末に失敗: ${cleanupMsg})`);
  }
}

export async function finalizeProjectImports(
  db: D1Database,
  staged: readonly StagedImport[],
  invitedIds: readonly number[] = [],
  onHeartbeat?: () => void | Promise<void>
): Promise<void> {
  if (staged.length === 0) return;
  const memberStmts = buildMultiInsert(
    db,
    'project_members',
    ['project_id', 'user_id', 'role', 'pinned'],
    staged.flatMap((s) => s.memberRows),
    {
      rowExpr: "(?, ?, (SELECT CASE WHEN role = 'guest' AND ? = 'admin' THEN 'member' ELSE ? END FROM users WHERE id = ?), 0)",
      paramsPerRow: 5,
    }
  );
  const idsJson = JSON.stringify(staged.map((s) => s.project.id));
  const pairsJson = JSON.stringify(staged.map((s) => [s.project.id, s.memberRows.length]));
  const publishProjStmt = bindSql(
    db,
    `UPDATE projects
     SET importing = 0
     WHERE importing = 1
       AND id IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (
         SELECT 1 FROM json_each(?) j
         WHERE (SELECT COUNT(*) FROM project_members pm WHERE pm.project_id = CAST(json_extract(j.value, '$[0]') AS INTEGER))
            != CAST(json_extract(j.value, '$[1]') AS INTEGER)
       )
     RETURNING id`,
    [idsJson, pairsJson],
    true
  );
  const updateUserStmt = bindSql(
    db,
    `UPDATE users
     SET import_staging = 0
     WHERE import_staging >= 1
       AND id IN (SELECT user_id FROM project_members WHERE project_id IN (SELECT value FROM json_each(?)))
       AND NOT EXISTS (SELECT 1 FROM projects WHERE id IN (SELECT value FROM json_each(?)) AND importing = 1)`,
    [idsJson, idsJson]
  );
  const epochStmt = bindSql(
    db,
    'UPDATE space_settings SET import_epoch = import_epoch + 1 WHERE id = 1 AND (SELECT COUNT(*) FROM projects WHERE id IN (SELECT value FROM json_each(?)) AND importing = 0) = ?',
    [idsJson, staged.length]
  );
  const atomicPublishStmts = [publishProjStmt, updateUserStmt, epochStmt];
  const atomicBytes = 2 + atomicPublishStmts.reduce((sum, s) => sum + s.bytes, 0);
  if (atomicBytes > MAX_BATCH_PAYLOAD_BYTES) {
    throw new Error('一度に公開できるプロジェクト数の上限を超えています');
  }
  const combinedStmts = [...memberStmts, ...atomicPublishStmts];
  const combinedBytes = 2 + combinedStmts.reduce((sum, s) => sum + s.bytes, 0);

  const maybeTouch = onHeartbeat ?? createImportHeartbeat(db, () => staged.map((s) => s.project.id), invitedIds);
  let publishRes: D1Result[];
  try {
    if (combinedStmts.length <= MAX_BATCH_STATEMENTS && combinedBytes <= MAX_BATCH_PAYLOAD_BYTES) {
      const res = await db.batch(combinedStmts.map((s) => s.stmt));
      publishRes = [res[memberStmts.length]];
    } else {
      await runBatched(db, memberStmts, maybeTouch);
      const res = await db.batch(atomicPublishStmts.map((s) => s.stmt));
      publishRes = [res[0]];
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('project_members.role')) {
      throw new Error('リンク対象のユーザーが見つかりませんでした');
    }
    throw err;
  }
  if (publishRes[0].results.length !== staged.length) {
    throw new Error('リンク対象のユーザーが見つかりませんでした');
  }
}

// Each project yields the statements for the next phase. Batch those statements across projects
// so importing several small projects costs one round trip per phase, not per project.
export async function stageProjectImports(
  db: D1Database,
  importer: AuthUser,
  bundles: RequestBody[],
  links: UserLinks,
  activeIds: number[],
  maybeTouch: () => Promise<void>
): Promise<StagedImport[]> {
  const takenKeys = async () => {
    const keys = await db.prepare('SELECT UPPER(project_key) AS k FROM projects').all<{ k: string }>();
    return new Set(keys.results.map((row) => row.k));
  };
  let taken = await takenKeys();
  const nextSuffix = new Map<string, number>();
  const byName =
    importer.role === 'admin'
      ? await usersByUniqueName(db, [...(links.invitedIds ?? []), ...(links.reservedStagedIds ?? [])])
      : new Map<string, number>();
  const plan = (bundle: RequestBody) => {
    const p = isRecord(bundle.project) ? bundle.project : {};
    const key = sanitizeProjectKey(p.project_key || 'IMPORT');
    const base = key.length < 2 ? 'IMPORT' : key;
    let projectKey = base;
    let suffix = nextSuffix.get(base) ?? 2;
    while (taken.has(projectKey)) projectKey = `${base}_${suffix++}`;
    nextSuffix.set(base, suffix);
    taken.add(projectKey);
    const projName = String(p.name || projectKey);
    const flag = (v: unknown) => (v === 0 || v === false ? 0 : 1);
    const insert = bindSql(
      db,
      `INSERT INTO projects (project_key, name, description, icon_color, theme, chart_enabled, subtasking_enabled, wiki_enabled, files_enabled, git_enabled, importing, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        projectKey,
        projName,
        String(p.description || ''),
        typeof p.icon_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(p.icon_color) ? p.icon_color : '#4655C4',
        isThemeId(p.theme) ? p.theme : DEFAULT_THEME,
        flag(p.chart_enabled),
        flag(p.subtasking_enabled),
        flag(p.wiki_enabled),
        flag(p.files_enabled),
        flag(p.git_enabled),
        importer.id,
      ]
    );
    return { bundle, projectKey, projName, insert };
  };
  const plans = bundles.map(plan);
  for (let attempt = 0; ; attempt++) {
    try {
      await runBatched(
        db,
        plans.slice(activeIds.length).map((p) => p.insert),
        async (rows) => {
          for (const row of rows) activeIds.push(row.meta.last_row_id);
          await maybeTouch();
        }
      );
      break;
    } catch (err) {
      if (attempt >= 2 || !(err instanceof Error) || !/UNIQUE constraint failed: projects\.project_key\b/i.test(err.message)) throw err;
      // Each completed D1 batch has already recorded its ids. Replan only the unwritten suffix.
      taken = await takenKeys();
      nextSuffix.clear();
      for (let i = activeIds.length; i < plans.length; i++) plans[i] = plan(bundles[i]);
    }
  }
  const projects = plans.map(({ bundle, projectKey, projName }, i) =>
    populateImportedProject(db, importer, bundle, links.byBundle[i], activeIds[i], projectKey, projName, byName)
  );
  let steps = projects.map((project) => project.next());
  for (;;) {
    if (steps.every((step) => step.done === true)) return steps.map((step) => step.value);
    const rows = await runBatched(
      db,
      steps.flatMap((step) => (step.done ? [] : step.value)),
      maybeTouch
    );
    let offset = 0;
    steps = steps.map((step, i) => {
      if (step.done) return step;
      const start = offset;
      offset += step.value.length;
      return projects[i].next(rows.slice(start, offset));
    });
  }
}

function* populateImportedProject(
  db: D1Database,
  importer: AuthUser,
  bundle: RequestBody,
  byRef: Map<string, number>,
  projectId: number,
  projectKey: string,
  projName: string,
  byName: Map<string, number>
): Generator<BatchStatement[], StagedImport, D1Result[]> {
  const userId = importer.id;
  const linked = (ref: unknown) => (typeof ref === 'string' || typeof ref === 'number' ? byRef.get(String(ref)) : undefined);
  // A record says who wrote it. Only a space administrator's import may say that of other people; in anyone else's,
  // what the bundle gives to others is recorded as written by the importer.
  const author = (ref: unknown) => {
    const id = linked(ref);
    return importer.role === 'admin' || id === userId ? id : undefined;
  };

  const seenMemberIds = new Set<number>([userId]);
  const memberRows: unknown[][] = [
    [projectId, userId, 'admin', 'admin', userId],
    ...parseBundleUsers(bundle.users).flatMap((u) => {
      const memberId = linked(u.ref);
      if (memberId === undefined || u.project_role === null || seenMemberIds.has(memberId)) return [];
      seenMemberIds.add(memberId);
      const projRole = u.project_role === 'admin' || u.project_role === 'guest' ? u.project_role : 'member';
      return [[projectId, memberId, projRole, projRole, memberId]];
    }),
  ];
  const setupStmts: BatchStatement[] = [];

  const typesToCreate = Array.isArray(bundle.issueTypes) && bundle.issueTypes.length > 0 ? bundle.issueTypes : DEFAULT_ISSUE_TYPES;
  const statusesToCreate = Array.isArray(bundle.statuses) && bundle.statuses.length > 0 ? bundle.statuses : DEFAULT_STATUSES;
  const categoriesToCreate = (Array.isArray(bundle.categories) ? bundle.categories : []).filter(hasName);
  const milestonesToCreate = (Array.isArray(bundle.milestones) ? bundle.milestones : []).filter(hasName);
  const seenCfNames = new Set<string>();
  const customFieldsToCreate: RequestBody[] = (Array.isArray(bundle.customFields) ? bundle.customFields : []).filter(
    (f: unknown): f is RequestBody => {
      if (!hasName(f) || seenCfNames.has(String(f.name))) return false;
      seenCfNames.add(String(f.name));
      return true;
    }
  );

  const stageGroup = <T>(items: T[], build: (item: T, i: number) => BatchStatement, keyOf: (item: T) => string) => {
    const start = setupStmts.length;
    items.forEach((item, i) => setupStmts.push(build(item, i)));
    return () => new Map<string, number>(items.map((item, i) => [keyOf(item), setupRes[start + i].meta.last_row_id]));
  };

  const getTypeMap = stageGroup(
    typesToCreate,
    (t: { name: string; color?: string }, i) =>
      bindSql(db, 'INSERT INTO issue_types (project_id, name, color, display_order) VALUES (?, ?, ?, ?)', [
        projectId,
        t.name,
        isValidHexColor(t.color) ? t.color : '#1C7ED6',
        i + 1,
      ]),
    (t) => String(t.name)
  );
  const getStatusMap = stageGroup(
    statusesToCreate,
    (s: { name: string; color?: string; is_closed?: unknown }, i) =>
      bindSql(db, 'INSERT INTO statuses (project_id, name, color, display_order, is_closed) VALUES (?, ?, ?, ?, ?)', [
        projectId,
        s.name,
        isValidHexColor(s.color) ? s.color : '#3E63DD',
        i + 1,
        s.is_closed ? 1 : 0,
      ]),
    (s) => String(s.name)
  );
  const catStart = setupStmts.length;
  const getCategoryMap = stageGroup(
    categoriesToCreate,
    (c) => bindSql(db, 'INSERT INTO categories (project_id, name) VALUES (?, ?)', [projectId, c.name]),
    (c) => String(c.name)
  );
  const getMilestoneMap = stageGroup(
    milestonesToCreate,
    (m) =>
      bindSql(db, 'INSERT INTO milestones (project_id, name, description, start_date, release_due_date) VALUES (?, ?, ?, ?, ?)', [
        projectId,
        m.name,
        m.description || '',
        m.start_date || '',
        m.release_due_date || '',
      ]),
    (m) => String(m.name)
  );
  const getCustomFieldMap = stageGroup(
    customFieldsToCreate,
    (f, i) => {
      const fieldType = ['text', 'textarea', 'number', 'date', 'select'].includes(f.field_type) ? f.field_type : 'text';
      return bindSql(
        db,
        'INSERT INTO custom_fields (project_id, name, field_type, options_json, required, display_order) VALUES (?, ?, ?, ?, ?, ?)',
        [
          projectId,
          String(f.name),
          fieldType,
          JSON.stringify(Array.isArray(f.options) ? f.options.map(String) : []),
          f.required ? 1 : 0,
          i + 1,
        ]
      );
    },
    (f) => String(f.name)
  );

  const setupRes = yield setupStmts;
  const typeMap = getTypeMap();
  const statusMap = getStatusMap();
  const categoryMap = getCategoryMap();
  const categoryByRef = new Map<string, number>();
  categoriesToCreate.forEach((c, i) => {
    if (c.ref !== undefined && c.ref !== null) categoryByRef.set(String(c.ref), setupRes[catStart + i].meta.last_row_id);
  });

  const milestoneMap = getMilestoneMap();
  const customFieldIds = getCustomFieldMap();

  const customFieldValues = (raw: unknown) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(isRecord(raw) ? raw : {})
          .filter(([name]) => customFieldIds.has(name))
          .map(([name, value]) => [String(customFieldIds.get(name)), value])
      )
    );

  // Older bundles rely on JS property order, where integer names precede other names.
  const defaultTypeId = Object.values(Object.fromEntries(typeMap)).at(0) ?? null;
  const defaultStatusId = Object.values(Object.fromEntries(statusMap)).at(0) ?? null;

  // Issues & comments
  let maxKeyId = 0;
  const oldKeyToNewId = new Map<string, number>();
  const parentLinks: { issueId: number; parentKey: string }[] = [];
  const now = nowSql();

  const issueItems = (Array.isArray(bundle.issues) ? bundle.issues : []).filter(isRecord);
  const issueKeys = issueItems.map((item) => {
    const keyId = Number(item.key_id) || maxKeyId + 1;
    if (keyId > maxKeyId) maxKeyId = keyId;
    return { keyId, issueKey: `${projectKey}-${keyId}` };
  });
  const lookupName = (map: Map<string, number>, name: unknown, fallback: number | null) =>
    name !== undefined && name !== null ? (map.get(String(name)) ?? fallback) : fallback;
  const importedTime = (date: unknown, time: unknown) => (isIssueDate(date) && isTimeOfDay(time) ? time : '');
  const issueCategoryIds = issueItems.map((item) => {
    const ids = Array.isArray(item.category_refs)
      ? item.category_refs.map((ref: unknown) => categoryByRef.get(String(ref)))
      : [item.category_name, ...(Array.isArray(item.category_names) ? item.category_names : [])].map((name) =>
          typeof name === 'string' || typeof name === 'number' ? categoryMap.get(String(name)) : undefined
        );
    return [...new Set<number>(ids.filter((id: number | undefined) => id !== undefined))];
  });
  const issueRows = issueItems.map((item, i) => {
    const { keyId, issueKey } = issueKeys[i];
    const creatorId = author(item.created_by_ref) ?? userId;
    return [
      projectId,
      keyId,
      issueKey,
      lookupName(typeMap, item.issue_type_name, defaultTypeId),
      String(item.summary || '(件名なし)'),
      String(item.description || ''),
      lookupName(statusMap, item.status_name, defaultStatusId),
      Number(item.priority_id) || 3,
      issueCategoryIds[i].at(0) ?? null,
      lookupName(milestoneMap, item.milestone_name, null),
      linked(item.assignee_ref) ?? null,
      String(item.start_date || ''),
      String(item.due_date || ''),
      importedTime(item.start_date, item.start_time),
      importedTime(item.due_date, item.due_time),
      importedHours(item.estimated_hours),
      importedHours(item.actual_hours),
      [0, 1, 2, 3, 4].includes(item.resolution_id) ? item.resolution_id : null,
      customFieldValues(item.custom_fields),
      creatorId,
      creatorId,
      item.created_at || now,
      now,
    ];
  });
  const issueCols = [
    'project_id',
    'key_id',
    'issue_key',
    'issue_type_id',
    'summary',
    'description',
    'status_id',
    'priority_id',
    'category_id',
    'milestone_id',
    'assignee_id',
    'start_date',
    'due_date',
    'start_time',
    'due_time',
    'estimated_hours',
    'actual_hours',
    'resolution_id',
    'custom_fields_json',
    'created_by',
    'updated_by',
    'created_at',
    'updated_at',
  ] as const;
  const issueRes = yield buildMultiInsert(db, 'issues', issueCols, issueRows, { returning: 'id, issue_key' });
  const idByIssueKey = new Map<string, number>();
  for (const r of issueRes) {
    for (const row of r.results as { id: number; issue_key: string }[]) idByIssueKey.set(row.issue_key, row.id);
  }

  const categoryRows: number[][] = [];
  const checklistStmts: BatchStatement[] = [];
  const commentRows: unknown[][] = [];
  issueItems.forEach((item, idx) => {
    const newIssueId = idByIssueKey.get(issueKeys[idx].issueKey);
    if (newIssueId === undefined) throw new Error('課題の作成結果を取得できませんでした');
    for (const id of issueCategoryIds[idx].slice(1)) categoryRows.push([newIssueId, id]);
    if (item.issue_key) oldKeyToNewId.set(String(item.issue_key), newIssueId);
    oldKeyToNewId.set(issueKeys[idx].issueKey, newIssueId);
    if (item.parent_issue_key) parentLinks.push({ issueId: newIssueId, parentKey: String(item.parent_issue_key) });

    for (const cl of parseImportedChecklists(item.checklists)) {
      checklistStmts.push(
        bindSql(db, 'INSERT INTO issue_checklists (issue_id, title, position) VALUES (?, ?, ?)', [newIssueId, cl.title, cl.position])
      );
      for (const ci of cl.items) {
        checklistStmts.push(
          bindSql(
            db,
            `INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, start_date, due_date, start_time, due_time, position)
               VALUES ((SELECT MAX(id) FROM issue_checklists WHERE issue_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              newIssueId,
              ci.content,
              ci.checked,
              linked(ci.assignee_ref) ?? null,
              ci.start_date,
              ci.due_date,
              ci.start_time,
              ci.due_time,
              ci.position,
            ]
          )
        );
      }
    }
    for (const cm of Array.isArray(item.comments) ? item.comments : []) {
      if (!isRecord(cm)) continue;
      const changeLog = Array.isArray(cm.change_log) ? cm.change_log : [];
      if (!cm.content && changeLog.length === 0) continue;
      const hasAuthorRef = cm.author_ref !== null && cm.author_ref !== undefined && String(cm.author_ref).trim() !== '';
      const authorId = (hasAuthorRef ? author(cm.author_ref) : cm.author ? byName.get(String(cm.author)) : undefined) ?? userId;
      commentRows.push([
        newIssueId,
        String(cm.content || ''),
        JSON.stringify(changeLog),
        authorId,
        cm.created_at || now,
        cm.created_at || now,
      ]);
    }
  });

  const relationRows: unknown[][] = [];
  for (const rel of Array.isArray(bundle.relations) ? bundle.relations : []) {
    if (!isRecord(rel)) continue;
    const a = oldKeyToNewId.get(String(rel.issue_key));
    const b = oldKeyToNewId.get(String(rel.related_issue_key));
    if (a && b && a !== b) relationRows.push([a, b]);
  }

  const followUpStmts: BatchStatement[] = [
    ...checklistStmts,
    ...buildMultiInsert(db, 'issue_categories', ['issue_id', 'category_id'], categoryRows),
    ...buildMultiInsert(
      db,
      'issue_comments',
      ['issue_id', 'content', 'change_log_json', 'created_by', 'created_at', 'updated_at'],
      commentRows
    ),
    ...parentLinks.flatMap(({ issueId, parentKey }) => {
      const parentId = oldKeyToNewId.get(parentKey);
      return parentId && parentId !== issueId
        ? [bindSql(db, 'UPDATE issues SET parent_issue_id = ? WHERE id = ?', [parentId, issueId])]
        : [];
    }),
    ...buildMultiInsert(db, 'issue_relations', ['issue_id', 'related_issue_id'], relationRows, { ignore: true }),
    bindSql(db, 'UPDATE projects SET issue_seq = ? WHERE id = ?', [maxKeyId, projectId]),
  ];

  const wikiItems = (Array.isArray(bundle.wikis) ? bundle.wikis : []).filter(hasName);
  const wikiRows = wikiItems.map((w) => [
    projectId,
    String(w.name),
    String(w.content || ''),
    JSON.stringify(Array.isArray(w.tags) ? w.tags : []),
    1,
    userId,
    userId,
    w.created_at || now,
    w.updated_at || now,
  ]);
  const wikiRes = yield buildMultiInsert(
    db,
    'wikis',
    ['project_id', 'name', 'content', 'tags_json', 'version', 'created_by', 'updated_by', 'created_at', 'updated_at'],
    wikiRows,
    { ignore: true, returning: 'id, name, content' }
  );
  const insertedWikis = wikiRes.flatMap((r) => r.results as { id: number; name: string; content: string }[]);
  const revisionRows = insertedWikis.map((w) => [w.id, 1, w.name, w.content, userId, now]);
  followUpStmts.push(
    ...buildMultiInsert(db, 'wiki_revisions', ['wiki_id', 'version', 'name', 'content', 'updated_by', 'created_at'], revisionRows)
  );
  if (!wikiItems.some((w) => String(w.name) === 'Home')) {
    followUpStmts.push(
      bindSql(
        db,
        "INSERT OR IGNORE INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by) VALUES (?, 'Home', ?, '[]', 1, ?, ?)",
        [projectId, `# ${projName}\n\nインポートされたプロジェクトです。`, userId, userId]
      )
    );
  }
  yield followUpStmts;

  return {
    project: { id: projectId, project_key: projectKey, name: projName },
    counts: { issues: issueItems.length, comments: commentRows.length, wikis: insertedWikis.length },
    memberRows,
  };
}
