import { importReceipt } from '../importers/receipt.ts';
import { parseImportedChecklists } from './checklists.ts';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES } from './db.ts';
import { isValidHexColor, nowSql, sanitizeProjectKey } from './http.ts';
import { parseBoolFlag } from './projects.ts';
import type { AuthUser, RequestBody, UserRole, UserRow } from './types.ts';
import { DEFAULT_THEME, isThemeId } from './themes.ts';
import { isIssueDate, isTimeOfDay } from './time-of-day.ts';
import { AVATAR_COLORS, validEmail } from './users.ts';

export interface ImportedProject {
  project: { id: number; project_key: string; name: string };
  counts: { issues: number; comments: number; wikis: number };
}

/** A person an export names. Its issues and comments point at them by `ref`, an id only the export uses. */
export interface BundleUser {
  ref: string;
  name: string;
  email: string;
  role: Exclude<UserRole, 'admin'>;
  /** Their role in the exported project (`'none'` when not a `project_members` row). */
  project_role?: UserRole | 'none';
  /** True when exported for a space admin without a `project_members` row. */
  space_admin?: boolean;
  /** True when listed in `authors` only: named for what they wrote, with nothing said of their place in the project. */
  author_only?: boolean;
  /** True when a Tasklog export says they were a guest of its space. */
  space_guest?: boolean;
}

export interface ImportBundleResult {
  projects: ImportedProject[];
  users: { linked: number; invited: number };
}

interface BatchStatement {
  stmt: D1PreparedStatement;
  bytes: number;
  returnsRows?: boolean;
}

export interface StagedImport extends ImportedProject {
  fallbackIds: number[];
  memberRows: unknown[][];
}

export interface UserLinks {
  byRef: Map<string, number>;
  explicitChoiceRefs: Set<string>;
  existingAdminIds: Set<number>;
  invitedIds: number[];
  reservedStagedIds: number[];
  guards: BatchStatement[];
}
const abortedMsg = 'インポート実行者またはリンクされたユーザーが取り込み中に削除または変更されたためインポートを中止しました';
function sameBundlePerson(a: BundleUser, b: BundleUser): boolean {
  return a.name === b.name && a.email === b.email && a.role === b.role;
}

function effectiveProjectRole(role: BundleUser['project_role']): UserRole | 'none' {
  return role ?? 'member';
}

function effectiveImportedRole(u: BundleUser, explicitLink: boolean): UserRole | 'none' {
  const role = effectiveProjectRole(u.project_role);
  // A guest of the exporting space stays a guest of the project when linked by email, unless a link was picked for them.
  // `role: 'guest'` alone does not say so: the Backlog CLI sets it on project members, as the role to invite them with.
  if (!explicitLink && u.space_guest && role !== 'none') return 'guest';
  return role;
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(?: ?([Zz]|[+-]\d{2}:?\d{2}))?)?$/;

/** Validates and normalizes an imported timestamp to UTC SQL format, rejecting invalid or future dates. */
function importedTimestamp(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const m = DATETIME_RE.exec(value.trim());
  if (!m) return fallback;
  const [, y, mo, da, h, mi, s, ms, tz] = m;
  const [hrStr, minStr, secStr] = [h || '00', mi || '00', s || '00'];
  const [yr, mon, day, hr, min, sec] = [Number(y), Number(mo), Number(da), Number(hrStr), Number(minStr), Number(secStr)];
  const check = new Date(Date.UTC(yr, mon - 1, day, hr, min, sec));
  if (
    check.getUTCFullYear() !== yr ||
    check.getUTCMonth() !== mon - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hr ||
    check.getUTCMinutes() !== min ||
    check.getUTCSeconds() !== sec
  ) {
    return fallback;
  }
  const normTz = tz ? (tz.toUpperCase() === 'Z' ? 'Z' : tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`) : 'Z';
  const parsedMs = Date.parse(`${y}-${mo}-${da}T${hrStr}:${minStr}:${secStr}${ms ? ms.slice(0, 4) : ''}${normTz}`);
  if (Number.isNaN(parsedMs) || parsedMs > Date.now()) return fallback;
  const formatted = new Date(parsedMs).toISOString().replace('T', ' ');
  return ms ? formatted.slice(0, 23) : formatted.slice(0, 19);
}

/**
 * Reads `users`, optional `space_admins` (non-member space admins), and optional `authors` (non-member creators)
 * from a project bundle. Entries without a ref are dropped.
 */
export function parseBundleUsers(raw: unknown, rawAuthors?: unknown, rawSpaceAdmins?: unknown): BundleUser[] {
  const rawEntries: { item: RequestBody | null; source: 'users' | 'authors' | 'space_admins' }[] = [
    ...(Array.isArray(raw) ? (raw as (RequestBody | null)[]).map((item) => ({ item, source: 'users' as const })) : []),
    ...(Array.isArray(rawSpaceAdmins)
      ? (rawSpaceAdmins as (RequestBody | null)[]).map((item) => ({ item, source: 'space_admins' as const }))
      : []),
    ...(Array.isArray(rawAuthors) ? (rawAuthors as (RequestBody | null)[]).map((item) => ({ item, source: 'authors' as const })) : []),
  ];
  if (rawEntries.length === 0) return [];
  const parsed: BundleUser[] = [];
  const seenByRef = new Map<string, BundleUser>();
  for (const { item: u, source } of rawEntries) {
    const ref = String(u?.ref ?? '').trim();
    if (!u || !ref) continue;
    const isSpaceAdmin = source === 'space_admins' || (source === 'users' && u.space_admin === true);
    const projectRole =
      source === 'users' && ['admin', 'member', 'guest', 'none'].includes(u.project_role)
        ? (u.project_role as BundleUser['project_role'])
        : source === 'users' && u.project_role !== null
          ? undefined
          : 'none';
    const entry: BundleUser = {
      ref,
      name: String(u.name || '').trim() || ref,
      email: String(u.email || '')
        .trim()
        .toLowerCase(),
      role: u.role === 'guest' ? 'guest' : 'member',
      project_role: projectRole,
      ...(isSpaceAdmin ? { space_admin: true } : {}),
      ...(source === 'authors' ? { author_only: true } : {}),
      ...(u.space_guest === true ? { space_guest: true } : {}),
    };
    const effRole = effectiveProjectRole(entry.project_role);
    if (source === 'users' && u.space_admin === true && effRole !== 'none') {
      throw new Error(`users の ${entry.name} で project_role と space_admin が矛盾しています`);
    }
    const prev = seenByRef.get(ref);
    if (prev) {
      if (
        !sameBundlePerson(prev, entry) ||
        Boolean(prev.space_admin) !== Boolean(entry.space_admin) ||
        effectiveProjectRole(prev.project_role) !== effRole
      ) {
        throw new Error(`users の ref が矛盾しています: ${ref}`);
      }
      continue;
    }
    seenByRef.set(ref, entry);
    parsed.push(entry);
  }
  return parsed;
}

function normalizeChoiceMap(raw: Record<string, unknown>): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [k, v] of Object.entries(raw)) {
    const trimmed = k.trim();
    if (trimmed && !map.has(trimmed)) map.set(trimmed, v);
  }
  for (const [k, v] of Object.entries(raw)) map.set(k, v);
  return map;
}

function parseOverrideRefs(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) throw new Error('override_user_links の指定が不正です');
  const refs = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error('override_user_links の指定が不正です');
    }
    refs.add(entry.trim());
  }
  return refs;
}

export async function linkBundleUsers(
  db: D1Database,
  importer: AuthUser,
  bundleGroups: BundleUser[][],
  choices: Record<string, unknown> = {},
  expectedChoices: Record<string, unknown> = {},
  overrideRefs: ReadonlySet<string> = new Set()
): Promise<UserLinks> {
  const users = bundleGroups.flat();
  // Normalize padded keys (preserving exact-key priority) in a Map so `__proto__` refs never touch prototype keys.
  const resolvedChoices = normalizeChoiceMap(choices);
  const resolvedExpectedChoices = normalizeChoiceMap(expectedChoices);
  for (const v of resolvedExpectedChoices.values()) {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
      throw new Error('expected_user_links の指定が不正です');
    }
  }

  const choiceIds = new Set<number>([importer.id]);
  const lookupEmails = new Set<string>();
  for (const u of users) {
    const choice = resolvedChoices.get(u.ref);
    if (choice === null) continue;
    if (typeof choice === 'number') choiceIds.add(choice);
    else if (u.email) lookupEmails.add(u.email);
  }

  const existingById = new Set<number>();
  const existingByEmail = new Map<string, number>();
  const existingAdminIds = new Set<number>();
  const existingUserIds = new Set<string>();
  const stageFilter = importer.role === 'admin' ? '' : 'import_staging = 0 AND ';
  const loadStmts: BatchStatement[] = [
    ...chunkJsonArrays([...choiceIds]).map((idsJson) =>
      bindSql(
        db,
        `SELECT id, LOWER(email) AS email, role, import_staging FROM users WHERE ${stageFilter}id IN (SELECT value FROM json_each(?))`,
        [idsJson],
        true
      )
    ),
    ...chunkJsonArrays([...lookupEmails]).map((emailsJson) =>
      bindSql(
        db,
        `SELECT id, LOWER(email) AS email, role, import_staging FROM users WHERE ${stageFilter}LOWER(email) IN (SELECT value FROM json_each(?))`,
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
      for (const row of r.results as { id: number; email: string; role: UserRole; import_staging: number }[]) {
        const staged = row.import_staging > 0;
        existingById.add(row.id);
        if (row.role === 'admin') existingAdminIds.add(row.id);
        existingByEmail.set(row.email, row.id);
        if (staged) stagedCandidates.add(row.id);
      }
    }
    if (loadUserIds) {
      for (const r of res[res.length - 1].results as { user_id: string }[]) existingUserIds.add(r.user_id);
    }
  }

  const byRef = new Map<string, number>();
  const pending = new Map<string, string>();
  const explicitChoiceRefs = new Set<string>();
  const autoEmailPairs = new Map<number, string>();
  const seenRefs = new Map<string, BundleUser>();
  const targetByRef = new Map<string, { key: string; isAdmin: boolean }>();
  const toInvite: { userId: string; email: string; name: string; role: Exclude<UserRole, 'admin'>; color: string }[] = [];
  const pendingByEmail = new Map<string, (typeof toInvite)[number]>();
  const existingIds = new Set<number>([importer.id]);

  for (const u of users) {
    const prev = seenRefs.get(u.ref);
    if (prev) {
      if (!sameBundlePerson(prev, u)) {
        throw new Error(`users の ref が別のユーザーと重複しています: ${u.ref}`);
      }
      continue;
    }
    seenRefs.set(u.ref, u);
    const choice = resolvedChoices.get(u.ref);
    if (choice === null) continue;
    if (typeof choice === 'number') {
      if (existingById.has(choice)) {
        byRef.set(u.ref, choice);
        const isExplicit = overrideRefs.has(u.ref) || !validEmail(u.email) || existingByEmail.get(u.email) !== choice;
        if (isExplicit) explicitChoiceRefs.add(u.ref);
        existingIds.add(choice);
        targetByRef.set(u.ref, { key: `id:${choice}`, isAdmin: existingAdminIds.has(choice) });
      } else if (overrideRefs.has(u.ref)) {
        throw new Error('リンク先に指定されたユーザーが見つからないためインポートを中止しました');
      }
      continue;
    }
    const expectedChoice = resolvedExpectedChoices.get(u.ref);
    // Sign-in reads one field as an email address or a user ID, so an address with no `@` could shadow a user ID.
    const existing = existingByEmail.get(u.email);
    if (typeof expectedChoice === 'number' && existing !== expectedChoice) {
      throw new Error('表示されたメールアドレスの一致先が変更されたためインポートを中止しました');
    }
    if (existing !== undefined) {
      byRef.set(u.ref, existing);
      autoEmailPairs.set(existing, u.email);
      existingIds.add(existing);
      targetByRef.set(u.ref, { key: `id:${existing}`, isAdmin: existingAdminIds.has(existing) });
    } else if (importer.role === 'admin' && validEmail(u.email)) {
      targetByRef.set(u.ref, { key: `email:${u.email}`, isAdmin: false });
      let invite = pendingByEmail.get(u.email);
      if (invite === undefined) {
        const base =
          (u.email.split('@')[0] || '')
            .toLowerCase()
            .replace(/[^a-z0-9_.-]/g, '')
            .slice(0, 28) || 'user';
        let userId = base;
        for (let n = 2; existingUserIds.has(userId); n++) userId = `${base}${n}`;
        existingUserIds.add(userId);
        const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
        invite = { userId, email: u.email, name: u.name, role: u.role, color };
        toInvite.push(invite);
        pendingByEmail.set(u.email, invite);
      } else if (invite.role !== u.role) {
        throw new Error(`users のメール ${u.email} に異なるロールが指定されています`);
      }
      pending.set(u.ref, invite.userId);
    }
  }

  const expectedAdminIds = new Set<number>();
  for (const group of bundleGroups) {
    const claimByTarget = new Map<string, string>();
    const plainNoneTargets = new Set<string>();
    for (const u of group) {
      const target = targetByRef.get(u.ref);
      if (!target || u.author_only) continue;
      const role = effectiveImportedRole(u, explicitChoiceRefs.has(u.ref));
      if (role === 'none' && !u.space_admin) {
        plainNoneTargets.add(target.key);
        if (claimByTarget.get(target.key) === 'space_admin') {
          throw new Error(`ユーザー ${u.name} に異なるプロジェクト権限が指定されています`);
        }
        continue;
      }
      if (role === 'none' && u.space_admin && target.isAdmin) {
        const binding = byRef.get(u.ref);
        if (binding !== undefined) expectedAdminIds.add(binding);
      }
      const claim = role !== 'none' ? role : 'space_admin';
      if (claim === 'space_admin' && plainNoneTargets.has(target.key)) {
        throw new Error(`ユーザー ${u.name} に異なるプロジェクト権限が指定されています`);
      }
      const prev = claimByTarget.get(target.key);
      if (prev && prev !== claim) {
        throw new Error(`ユーザー ${u.name} に異なるプロジェクト権限が指定されています`);
      }
      claimByTarget.set(target.key, claim);
    }
  }

  const reservedStagedIds: number[] = [];
  const idByUserId = new Map<string, number>();
  try {
    if (stagedCandidates.size > 0) {
      const candidateIds = [...stagedCandidates].filter((id) => existingIds.has(id));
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

      if (observed.size !== candidateIds.length) throw new Error(abortedMsg);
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

      for (const [ref, userId] of pending) {
        const id = idByUserId.get(userId);
        if (id === undefined) throw new Error(abortedMsg);
        byRef.set(ref, id);
      }
    }
    // Check the chosen IDs and automatic email links again in the transaction that publishes the projects.
    const guards = [
      bindSql(
        db,
        `INSERT INTO rate_limits (bucket_key, count, reset_at)
      SELECT 'import-verify', 0, NULL WHERE NOT EXISTS (
        SELECT 1 FROM users WHERE id = ? AND status = 'active'
          AND (CASE WHEN ? = 'admin' THEN role = 'admin' ELSE role IN ('admin','member') END)
      )`,
        [importer.id, importer.role]
      ),
    ];
    for (const invite of toInvite) {
      const id = idByUserId.get(invite.userId);
      if (id === undefined) throw new Error(abortedMsg);
      existingIds.add(id);
      autoEmailPairs.set(id, invite.email);
    }
    const targets = [...existingIds].map((id) => [id, autoEmailPairs.get(id) ?? null, expectedAdminIds.has(id) ? 1 : 0]);
    for (const rows of chunkJsonArrays(targets)) {
      guards.push(
        bindSql(
          db,
          `INSERT INTO rate_limits (bucket_key, count, reset_at)
        SELECT 'import-verify', 0, NULL WHERE EXISTS (
          SELECT 1 FROM json_each(?) j LEFT JOIN users u ON u.id = j.value ->> 0
          WHERE u.id IS NULL OR ((j.value ->> 1) IS NOT NULL AND LOWER(u.email) IS NOT (j.value ->> 1))
            OR ((j.value ->> 2) = 1 AND u.role != 'admin')
        )`,
          [rows]
        )
      );
    }
    return { byRef, explicitChoiceRefs, existingAdminIds, invitedIds: [...idByUserId.values()], reservedStagedIds, guards };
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
}

const UNREFERENCED_INVITEE = `NOT EXISTS (SELECT 1 FROM project_members pm WHERE pm.user_id = users.id)
  AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.created_by = users.id)
  AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.created_by = users.id)
  AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.updated_by = users.id)
  AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.assignee_id = users.id)
  AND NOT EXISTS (SELECT 1 FROM issue_assignees a WHERE a.user_id = users.id)
  AND NOT EXISTS (SELECT 1 FROM issue_watchers w WHERE w.user_id = users.id)
  AND NOT EXISTS (SELECT 1 FROM issue_ball_holders b WHERE b.user_id = users.id)
  AND NOT EXISTS (SELECT 1 FROM issue_checklist_items ci WHERE ci.assignee_id = users.id)
  AND NOT EXISTS (SELECT 1 FROM issue_comments cm WHERE cm.created_by = users.id)
  AND NOT EXISTS (SELECT 1 FROM wikis w WHERE w.created_by = users.id)
  AND NOT EXISTS (SELECT 1 FROM wikis w WHERE w.updated_by = users.id)`;

/** Deletes unreferenced invite-pending user rows created during a failed import, or releases shared reservations. */
export async function cleanupInvitedUsers(db: D1Database, userIds: readonly number[]): Promise<void> {
  if (userIds.length === 0) return;
  const deleteSql = `DELETE FROM users
     WHERE import_staging = 1
       AND status = 'invited'
       AND invite_token_hash IS NULL
       AND id IN (SELECT value FROM json_each(?))
       AND ${UNREFERENCED_INVITEE}`;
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
  const requestId = bundle.import_request_id;
  if (
    requestId !== undefined &&
    (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))
  ) {
    return 'import_request_id は UUID v4 で指定してください';
  }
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
      if (!isRecord(it)) return 'issues の項目にはオブジェクトが必要です';
      parseImportedChecklists(it.checklists);
      if (['summary', 'description', 'created_at'].some((key) => it[key] !== undefined && !isScalar(it[key])))
        return 'issues の項目に使えない値があります';
      if (Array.isArray(it.comments)) {
        for (const cm of it.comments) {
          if (!isRecord(cm)) continue;
          if (['content', 'created_at'].some((key) => cm[key] !== undefined && !isScalar(cm[key])))
            return 'comments の項目に使えない値があります';
          if (cm.change_log !== undefined && !Array.isArray(cm.change_log)) return 'change_log は配列で指定してください';
          if (
            Array.isArray(cm.change_log) &&
            cm.change_log.length &&
            (!cm.change_log.some(isRecord) || cm.change_log.some((ch) => ch === null || Array.isArray(ch)))
          ) {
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
           AND ${UNREFERENCED_INVITEE}`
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
  onHeartbeat?: () => void | Promise<void>,
  guards: readonly BatchStatement[] = []
): Promise<number> {
  if (staged.length === 0) return 0;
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

  const verifyMembers = bindSql(
    db,
    `INSERT INTO rate_limits (bucket_key, count, reset_at)
    SELECT 'import-verify', 0, NULL WHERE EXISTS (
      SELECT 1 FROM json_each(?) j LEFT JOIN projects p ON p.id = j.value ->> 0
      WHERE p.importing IS NOT 1 OR (SELECT COUNT(*) FROM project_members pm WHERE pm.project_id = p.id) != j.value ->> 1
    )`,
    [pairsJson]
  );
  const fallback = staged.flatMap((s) => s.fallbackIds.map((id) => [s.project.id, id]));
  const publishUsers = chunkJsonArrays(invitedIds).map((rows) =>
    bindSql(db, 'UPDATE users SET import_staging = 0 WHERE import_staging > 0 AND id IN (SELECT value FROM json_each(?))', [rows])
  );
  const publish = [
    ...guards,
    verifyMembers,
    ...chunkJsonArrays(fallback).map((rows) =>
      bindSql(
        db,
        `DELETE FROM project_members
      WHERE (project_id, user_id) IN (SELECT j.value ->> 0, u.id FROM json_each(?) j JOIN users u ON u.id = j.value ->> 1 WHERE u.role = 'admin')`,
        [rows]
      )
    ),
    bindSql(db, 'UPDATE projects SET importing = 0 WHERE id IN (SELECT value FROM json_each(?))', [idsJson]),
    ...publishUsers,
    bindSql(db, 'UPDATE space_settings SET import_epoch = import_epoch + 1 WHERE id = 1', []),
  ];
  const bytes = (items: BatchStatement[]) => 2 + items.reduce((sum, s) => sum + s.bytes, 0);
  if (publish.length > MAX_BATCH_STATEMENTS || bytes(publish) > MAX_BATCH_PAYLOAD_BYTES) {
    throw new Error('一度に公開できるプロジェクト数の上限を超えています');
  }
  const combined = [...memberStmts, ...publish];
  const split = combined.length > MAX_BATCH_STATEMENTS || bytes(combined) > MAX_BATCH_PAYLOAD_BYTES;
  if (split) await runBatched(db, memberStmts, onHeartbeat ?? createImportHeartbeat(db, () => staged.map((s) => s.project.id), invitedIds));
  const batch = split ? publish : combined;
  const results = await db.batch(batch.map((s) => s.stmt));
  // Two imports can reserve the same invitation. Only the one that publishes it counts it.
  return publishUsers.reduce((count, stmt) => count + results[batch.indexOf(stmt)].meta.changes, 0);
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
      `INSERT INTO projects (project_key, name, description, icon_color, theme, chart_enabled, subtasking_enabled, wiki_enabled, files_enabled, git_enabled, archived, importing, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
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
        parseBoolFlag(p.archived) ? 1 : 0,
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
      if (!(err instanceof Error) || !/UNIQUE constraint failed: projects\.project_key\b/i.test(err.message)) throw err;
      if (attempt >= 2) throw new Error('競合が解消されなかったためインポートを中止しました');
      // Each completed D1 batch has already recorded its ids. Replan only the unwritten suffix.
      taken = await takenKeys();
      nextSuffix.clear();
      for (let i = activeIds.length; i < plans.length; i++) plans[i] = plan(bundles[i]);
    }
  }
  const byName =
    importer.role === 'admin' ? await usersByUniqueName(db, [...links.invitedIds, ...links.reservedStagedIds]) : new Map<string, number>();
  const projects = await Promise.all(
    plans.map(async ({ bundle, projectKey, projName }, i) => {
      const projectId = activeIds[i];
      const receipt = typeof bundle.import_request_id === 'string' ? await importReceipt(bundle.import_request_id, projectId) : null;
      return populateImportedProject(db, importer, bundle, links, projectId, projectKey, projName, byName, receipt);
    })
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
  links: UserLinks,
  projectId: number,
  projectKey: string,
  projName: string,
  byName: Map<string, number>,
  receipt: string | null
): Generator<BatchStatement[], StagedImport, D1Result[]> {
  const userId = importer.id;

  const users = parseBundleUsers(bundle.users, bundle.authors, bundle.space_admins);
  const resolve = (ref: unknown, allowed?: Set<string>) => {
    if (typeof ref !== 'string' && typeof ref !== 'number') return;
    const key = String(ref).trim();
    if (!allowed || allowed.has(key)) return links.byRef.get(key);
  };
  const local = new Set(users.map((u) => u.ref));
  const linked = (ref: unknown) => resolve(ref, local);
  const author = (ref: unknown) => {
    const id = resolve(ref);
    return importer.role === 'admin' || id === userId ? id : undefined;
  };
  const members = new Map<number, UserRole>();
  const participantRefs = new Set<string>();
  const fallback = new Set<number>();
  const fallbackIds = new Set<number>();
  const skipImporter =
    importer.role === 'admin' &&
    users.some((u) => linked(u.ref) === userId && u.space_admin) &&
    !users.some((u) => linked(u.ref) === userId && effectiveProjectRole(u.project_role) !== 'none');
  if (!skipImporter) members.set(userId, 'admin');
  for (const u of users) {
    const id = linked(u.ref);
    if (id === undefined) continue;
    const role = effectiveImportedRole(u, links.explicitChoiceRefs.has(u.ref));
    if (role !== 'none') {
      participantRefs.add(u.ref);
      if (!members.has(id)) members.set(id, role);
    } else if (u.space_admin) {
      participantRefs.add(u.ref);
      if (!links.existingAdminIds.has(id)) fallback.add(id);
    }
  }
  const participants = (refs: unknown[]) => {
    const ids = new Set<number>();
    for (const ref of refs) {
      const id = resolve(ref, participantRefs);
      if (id !== undefined) ids.add(id);
    }
    return [...ids];
  };
  const grant = (id: number) => {
    if (fallback.has(id) && !members.has(id)) {
      members.set(id, 'member');
      fallbackIds.add(id);
    }
  };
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
  const statusStart = setupStmts.length;
  const getStatusMap = stageGroup(
    statusesToCreate,
    (s: { name: string; color?: string; is_closed?: unknown; hidden_on_board?: unknown }, i) =>
      bindSql(db, 'INSERT INTO statuses (project_id, name, color, display_order, is_closed, hidden_on_board) VALUES (?, ?, ?, ?, ?, ?)', [
        projectId,
        s.name,
        isValidHexColor(s.color) ? s.color : '#3E63DD',
        i + 1,
        s.is_closed ? 1 : 0,
        parseBoolFlag(s.hidden_on_board) ? 1 : 0,
      ]),
    (s) => String(s.name)
  );
  const catStart = setupStmts.length;
  const getCategoryMap = stageGroup(
    categoriesToCreate,
    (c) =>
      bindSql(db, 'INSERT INTO categories (project_id,name,color,display_order) VALUES (?,?,?,?)', [
        projectId,
        c.name,
        isValidHexColor(c.color) ? c.color : '',
        Number.isSafeInteger(c.display_order) && c.display_order >= 0 ? c.display_order : 0,
      ]),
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
  const statusRefs = new Map<string, number>();
  statusesToCreate.forEach((status: RequestBody, i: number) => {
    if (status.ref != null) statusRefs.set(String(status.ref), setupRes[statusStart + i].meta.last_row_id);
  });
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

  const issueItems: RequestBody[] = bundle.issues ?? [];
  const issueKeys = issueItems.map((item) => {
    const keyId = Number(item.key_id) || maxKeyId + 1;
    if (keyId > maxKeyId) maxKeyId = keyId;
    return { keyId, issueKey: `${projectKey}-${keyId}` };
  });
  const lookupName = (map: Map<string, number>, name: unknown, fallback: number | null) =>
    typeof name === 'string' || typeof name === 'number' ? (map.get(String(name)) ?? fallback) : fallback;
  const importedTime = (date: unknown, time: unknown) => (isIssueDate(date) && isTimeOfDay(time) ? time : '');
  const issueCategoryIds = issueItems.map((item) => {
    const primary = item.category_ref != null ? categoryByRef.get(String(item.category_ref)) : undefined;
    const ids = Array.isArray(item.category_refs)
      ? item.category_refs.map((ref: unknown) => categoryByRef.get(String(ref)))
      : primary !== undefined
        ? [primary]
        : [item.category_name, ...(Array.isArray(item.category_names) ? item.category_names : [])].map((name) =>
            typeof name === 'string' || typeof name === 'number' ? categoryMap.get(String(name)) : undefined
          );
    return [...new Set<number>(ids.filter((id: number | undefined) => id !== undefined))];
  });
  const assignees = issueItems.map((item) => participants([item.assignee_ref, ...list(item.assignee_refs)]));
  const issueRows = issueItems.map((item, i) => {
    const { keyId, issueKey } = issueKeys[i];
    const creatorId = author(item.created_by_ref) ?? userId;
    const updatedAt = importedTimestamp(item.updated_at, now);
    return [
      projectId,
      keyId,
      issueKey,
      lookupName(typeMap, item.issue_type_name, defaultTypeId),
      String(item.summary || '(件名なし)'),
      String(item.description || ''),
      (item.status_ref != null && statusRefs.get(String(item.status_ref))) || lookupName(statusMap, item.status_name, defaultStatusId),
      Number(item.priority_id) || 3,
      issueCategoryIds[i].at(0) ?? null,
      lookupName(milestoneMap, item.milestone_name, null),
      assignees[i][0] ?? null,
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
      importedTimestamp(item.created_at, updatedAt),
      updatedAt,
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
  const roleRows: unknown[][] = [];
  const ballRows: unknown[][] = [];
  const watcherRows: unknown[][] = [];
  const checklistStmts: BatchStatement[] = [];
  const commentRows: unknown[][] = [];
  issueItems.forEach((item, idx) => {
    const newIssueId = idByIssueKey.get(issueKeys[idx].issueKey);
    if (newIssueId === undefined) throw new Error('課題の作成結果を取得できませんでした');
    for (const id of issueCategoryIds[idx].slice(1)) categoryRows.push([newIssueId, id]);
    if (item.issue_key) oldKeyToNewId.set(String(item.issue_key), newIssueId);
    oldKeyToNewId.set(issueKeys[idx].issueKey, newIssueId);
    if (item.parent_issue_key) parentLinks.push({ issueId: newIssueId, parentKey: String(item.parent_issue_key) });

    for (const [role, ids] of [
      ['assignee', assignees[idx]],
      ['reviewer', participants(list(item.reviewer_refs))],
    ] as const) {
      for (const id of ids) {
        grant(id);
        roleRows.push([newIssueId, id, role, now]);
      }
    }
    for (const id of participants([item.ball_ref])) {
      grant(id);
      ballRows.push([newIssueId, id, now]);
    }
    for (const id of participants(list(item.watcher_refs))) {
      if (importer.role !== 'admin' && id !== userId) continue;
      grant(id);
      watcherRows.push([newIssueId, id, now]);
    }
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
      const mappedLog = changeLog.map((value: unknown) => {
        if (!isRecord(value) || value.field !== 'status_id') return value;
        const entry = { ...value };
        for (const key of ['old_id', 'new_id']) {
          const ref = entry[key];
          if (ref == null) continue;
          const id = typeof ref === 'string' || typeof ref === 'number' ? statusRefs.get(String(ref)) : undefined;
          if (id === undefined) delete entry[key];
          else entry[key] = id;
        }
        return entry;
      });
      const hasAuthorRef = Object.hasOwn(cm, 'author_ref');
      const authorId = (hasAuthorRef ? author(cm.author_ref) : cm.author ? byName.get(String(cm.author)) : undefined) ?? userId;
      const createdAt = importedTimestamp(cm.created_at, now);
      commentRows.push([
        newIssueId,
        String(cm.content || ''),
        JSON.stringify(mappedLog),
        parseBoolFlag(cm.is_internal) ? 1 : 0,
        authorId,
        createdAt,
        createdAt,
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
    ...buildMultiInsert(db, 'issue_assignees', ['issue_id', 'user_id', 'role', 'created_at'], roleRows),
    ...buildMultiInsert(db, 'issue_ball_holders', ['issue_id', 'user_id', 'updated_at'], ballRows),
    ...buildMultiInsert(db, 'issue_watchers', ['issue_id', 'user_id', 'created_at'], watcherRows),
    ...buildMultiInsert(db, 'issue_categories', ['issue_id', 'category_id'], categoryRows),
    ...buildMultiInsert(
      db,
      'issue_comments',
      ['issue_id', 'content', 'change_log_json', 'is_internal', 'created_by', 'created_at', 'updated_at'],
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
  const receiptLine = receipt ? `\n\n---\n\n${receipt}` : '';
  const wikiRows = wikiItems.map((w) => [
    projectId,
    String(w.name),
    String(w.content || '') + (w.name === 'Home' ? receiptLine : ''),
    JSON.stringify(Array.isArray(w.tags) ? w.tags : []),
    1,
    parseBoolFlag(w.is_internal) ? 1 : 0,
    userId,
    userId,
    w.created_at || now,
    w.updated_at || now,
  ]);
  const wikiRes = yield buildMultiInsert(
    db,
    'wikis',
    ['project_id', 'name', 'content', 'tags_json', 'version', 'is_internal', 'created_by', 'updated_by', 'created_at', 'updated_at'],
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
        [projectId, `# ${projName}\n\nインポートされたプロジェクトです。${receiptLine}`, userId, userId]
      )
    );
  }
  yield followUpStmts;

  return {
    project: { id: projectId, project_key: projectKey, name: projName },
    counts: { issues: issueItems.length, comments: commentRows.length, wikis: insertedWikis.length },
    memberRows: [...members].map(([id, role]) => [projectId, id, role, role, id]),
    fallbackIds: [...fallbackIds],
  };
}

export async function importTasklogBundles(
  db: D1Database,
  importer: AuthUser,
  bundles: RequestBody[],
  choices: Record<string, unknown> = {},
  expectedChoices: unknown = {},
  overrideChoices: unknown = []
): Promise<ImportBundleResult> {
  if (typeof expectedChoices !== 'object' || expectedChoices === null || Array.isArray(expectedChoices)) {
    throw new Error('expected_user_links の指定が不正です');
  }
  const expectedChoicesRecord = expectedChoices as Record<string, unknown>;

  if (bundles.length > MAX_IMPORT_PROJECTS) throw new Error('一度にインポートできるプロジェクト数の上限を超えています');
  for (const bundle of bundles) {
    const problem = bundleListsError(bundle);
    if (problem) throw new Error(problem);
  }
  const overrideRefs = parseOverrideRefs(overrideChoices);
  const groups = bundles.map((b) => parseBundleUsers(b.users, b.authors, b.space_admins));
  if (importer.role === 'admin') await cleanupStaleImports(db);
  const links = await linkBundleUsers(db, importer, groups, choices, expectedChoicesRecord, overrideRefs);
  const activeIds: number[] = [];
  const stagedIds = [...links.invitedIds, ...links.reservedStagedIds];
  const heartbeat = createImportHeartbeat(db, () => activeIds, stagedIds);
  try {
    const staged = await stageProjectImports(db, importer, bundles, links, activeIds, heartbeat);
    const invited = await finalizeProjectImports(db, staged, stagedIds, heartbeat, links.guards);
    return {
      projects: staged.map(({ project, counts }) => ({ project, counts })),
      users: { linked: links.byRef.size, invited },
    };
  } catch (cause) {
    let err = cause;
    try {
      await deleteImportedProjects(db, activeIds, cause);
    } catch (cleanupError) {
      err = cleanupError;
    }
    await cleanupInvitedUsers(db, stagedIds);
    if (err instanceof Error && /rate_limits.reset_at|project_members.role|FOREIGN KEY constraint failed/.test(err.message))
      throw new Error(abortedMsg);
    throw err;
  }
}
