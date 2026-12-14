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

type UserBinding = { kind: 'existing'; id: number } | { kind: 'invited'; userId: string };

interface PlannedUsers {
  byRef: Map<string, UserBinding>;
  byName: Map<string, UserBinding>;
  explicitChoiceRefs: Set<string>;
  autoEmailPairs: Map<number, string>;
  existingAdminIds: Set<number>;
  existingIds: Set<number>;
  expectedAdminIds: Set<number>;
  invitedCount: number;
  inviteStmts: D1PreparedStatement[];
}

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

const bindingKey = (b: UserBinding) => (b.kind === 'existing' ? `e:${b.id}` : `i:${b.userId}`);

const userSqlExpr = (b: UserBinding): { sql: string; params: unknown[] } =>
  b.kind === 'existing' ? { sql: '?', params: [b.id] } : { sql: '(SELECT id FROM users WHERE user_id = ?)', params: [b.userId] };

const RETRYABLE_UNIQUE_RE = /UNIQUE constraint failed:\s*(?:projects\.project_key|users\.(?:email|user_id))/i;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

// The issues table is not STRICT, so SQLite stores non-numeric values as text.
function importedHours(value: unknown): number | null {
  if (typeof value === 'string') value = value.trim() ? Number(value) : null;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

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

/** Resolves all bundle users and validates cross-project role consistency before any database write. */
async function planBundleUsers(
  db: D1Database,
  importer: AuthUser,
  users: BundleUser[],
  choices: Record<string, unknown>,
  bundleGroups: BundleUser[][],
  expectedChoices: Record<string, unknown>,
  overrideRefs: ReadonlySet<string>,
  lockedOverrideDecisions: ReadonlyMap<string, boolean>
): Promise<{ planned: PlannedUsers; takenKeys: Set<string> }> {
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

  const preflightStmts: D1PreparedStatement[] = [
    db
      .prepare(
        'SELECT id, LOWER(email) AS email, role FROM users WHERE id IN (SELECT value FROM json_each(?)) OR LOWER(email) IN (SELECT value FROM json_each(?))'
      )
      .bind(JSON.stringify([...choiceIds]), JSON.stringify([...lookupEmails])),
    db.prepare('SELECT UPPER(project_key) AS k FROM projects'),
  ];
  if (importer.role === 'admin') {
    preflightStmts.push(db.prepare('SELECT id, user_id, name FROM users'));
  }
  const preflightRes = await db.batch(preflightStmts);

  const existingById = new Set<number>();
  const existingByEmail = new Map<string, number>();
  const existingAdminIds = new Set<number>();
  for (const r of preflightRes[0].results as { id: number; email: string; role: UserRole }[]) {
    existingById.add(r.id);
    existingByEmail.set(r.email, r.id);
    if (r.role === 'admin') existingAdminIds.add(r.id);
  }
  const takenKeys = new Set<string>((preflightRes[1].results as { k: string }[]).map((r) => r.k));

  const existingUserIds = new Set<string>();
  const nameEntries: { binding: UserBinding; name: string }[] = [];
  if (importer.role === 'admin') {
    for (const r of preflightRes[2].results as Pick<UserRow, 'id' | 'user_id' | 'name'>[]) {
      existingUserIds.add(r.user_id);
      nameEntries.push({ binding: { kind: 'existing', id: r.id }, name: r.name });
    }
  }

  const byRef = new Map<string, UserBinding>();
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
        byRef.set(u.ref, { kind: 'existing', id: choice });
        // Selecting an account in the dialog or picking a different account server-side counts as an explicit role
        // override, and attempt-0 override decisions stay locked across retries even if emails later change.
        const locked = lockedOverrideDecisions.get(u.ref);
        const isExplicit =
          locked !== undefined ? locked : overrideRefs.has(u.ref) || !validEmail(u.email) || existingByEmail.get(u.email) !== choice;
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
      byRef.set(u.ref, { kind: 'existing', id: existing });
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
        nameEntries.push({ binding: { kind: 'invited', userId }, name: u.name });
      } else if (invite.role !== u.role) {
        throw new Error(`users のメール ${u.email} に異なるロールが指定されています`);
      }
      byRef.set(u.ref, { kind: 'invited', userId: invite.userId });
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
        if (binding?.kind === 'existing') expectedAdminIds.add(binding.id);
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

  const byName = new Map<string, UserBinding>();
  const shared = new Set<string>();
  for (const entry of nameEntries) {
    if (byName.has(entry.name)) shared.add(entry.name);
    byName.set(entry.name, entry.binding);
  }
  for (const name of shared) byName.delete(name);

  const inviteStmts = toInvite.map((u) =>
    db
      .prepare("INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES (?, ?, ?, '', ?, 'invited', ?)")
      .bind(u.userId, u.email, u.name, u.role, u.color)
  );

  return {
    planned: {
      byRef,
      byName,
      explicitChoiceRefs,
      autoEmailPairs,
      existingAdminIds,
      existingIds,
      expectedAdminIds,
      invitedCount: toInvite.length,
      inviteStmts,
    },
    takenKeys,
  };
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

/** Appends all SQL statements needed to insert one project bundle atomically inside a single `db.batch`. */
function queueProjectStatements(
  db: D1Database,
  importer: AuthUser,
  bundle: RequestBody,
  planned: PlannedUsers,
  takenKeys: Set<string>,
  stmts: D1PreparedStatement[]
): { projectStmtIdx: number; result: Omit<ImportedProject, 'project'> & { project_key: string; name: string } } {
  const userId = importer.id;
  const bundleUsers = parseBundleUsers(bundle.users, bundle.authors, bundle.space_admins);
  const projectRefSet = new Set(bundleUsers.map((u) => u.ref));
  const refOf = (ref: unknown) => (typeof ref === 'string' || typeof ref === 'number' ? String(ref).trim() : null);
  const linked = (ref: unknown): UserBinding | undefined => {
    const key = refOf(ref);
    return key !== null && projectRefSet.has(key) ? planned.byRef.get(key) : undefined;
  };
  const matchesUser = (b: UserBinding | undefined, targetId: number) => b?.kind === 'existing' && b.id === targetId;

  // Decide each user's project membership before writing any rows so conflicting role links fail cleanly.
  const membershipByUser = new Map<string, { binding: UserBinding; role: UserRole; fallbackForNonAdmin?: boolean }>();
  const importerBinding: UserBinding = { kind: 'existing', id: userId };
  const skipImporterMembership =
    importer.role === 'admin' &&
    bundleUsers.some((u) => matchesUser(linked(u.ref), userId) && effectiveProjectRole(u.project_role) === 'none' && u.space_admin) &&
    !bundleUsers.some((u) => matchesUser(linked(u.ref), userId) && effectiveProjectRole(u.project_role) !== 'none');
  if (!skipImporterMembership) {
    membershipByUser.set(bindingKey(importerBinding), { binding: importerBinding, role: 'admin' });
  }

  const participantRefs = new Set<string>();
  const fallbackSpaceAdminKeys = new Set<string>();
  const grantParticipantMembership = (b: UserBinding) => {
    const key = bindingKey(b);
    if (fallbackSpaceAdminKeys.has(key) && !membershipByUser.has(key)) {
      membershipByUser.set(key, { binding: b, role: 'member', fallbackForNonAdmin: true });
    }
  };
  for (const u of bundleUsers) {
    const role = effectiveImportedRole(u, planned.explicitChoiceRefs.has(u.ref));
    const binding = linked(u.ref);
    if (role !== 'none') {
      participantRefs.add(u.ref);
      if (binding) {
        const key = bindingKey(binding);
        if (!membershipByUser.has(key)) membershipByUser.set(key, { binding, role });
      }
      continue;
    }
    if (u.space_admin) {
      participantRefs.add(u.ref);
      if (binding && (binding.kind !== 'existing' || !planned.existingAdminIds.has(binding.id))) {
        fallbackSpaceAdminKeys.add(bindingKey(binding));
      }
    }
  }

  const participant = (ref: unknown): UserBinding | undefined => {
    const key = refOf(ref);
    return key !== null && participantRefs.has(key) ? planned.byRef.get(key) : undefined;
  };
  const uniqueParticipants = (refs: unknown[]): UserBinding[] => {
    const seen = new Set<string>();
    const out: UserBinding[] = [];
    for (const ref of refs) {
      const b = participant(ref);
      if (!b) continue;
      const key = bindingKey(b);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(b);
    }
    return out;
  };
  // A record says who wrote it. Only a space administrator's import may say that of other people; in anyone else's,
  // what the bundle gives to others is recorded as written by the importer. The author may be someone only another
  // project of the bundle lists: writing a record takes no place in this project, and older bundles name them so.
  const author = (ref: unknown): UserBinding | undefined => {
    const key = refOf(ref);
    const b = key === null ? undefined : planned.byRef.get(key);
    return importer.role === 'admin' || matchesUser(b, userId) ? b : undefined;
  };

  let projectKey = sanitizeProjectKey(bundle.project?.project_key || 'IMPORT');
  if (projectKey.length < 2) projectKey = 'IMPORT';
  let candidateKey = projectKey;
  for (let suffix = 2; takenKeys.has(candidateKey); suffix++) candidateKey = `${projectKey}_${suffix}`;
  projectKey = candidateKey;
  takenKeys.add(projectKey);

  const issueItems: RequestBody[] = Array.isArray(bundle.issues) ? bundle.issues : [];
  let maxKeyId = 0;
  const issueKeys = issueItems.map((item) => {
    const keyId = Number(item.key_id) || maxKeyId + 1;
    if (keyId > maxKeyId) maxKeyId = keyId;
    return { keyId, issueKey: `${projectKey}-${keyId}` };
  });

  const projName = String(bundle.project?.name || projectKey);
  const p = bundle.project || {};
  const flag = (v: unknown) => (v === 0 || v === false ? 0 : 1);
  const now = nowSql();
  const projectIdSql = '(SELECT id FROM projects WHERE project_key = ?)';

  const projectStmtIdx = stmts.length;
  stmts.push(
    db
      .prepare(
        `INSERT INTO projects (
           project_key, name, description, icon_color, theme, chart_enabled, subtasking_enabled,
           wiki_enabled, files_enabled, git_enabled, issue_seq, archived, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`
      )
      .bind(
        projectKey,
        projName,
        String(p.description || ''),
        /^#[0-9a-fA-F]{6}$/.test(String(p.icon_color)) ? p.icon_color : '#4655C4',
        isThemeId(p.theme) ? p.theme : DEFAULT_THEME,
        flag(p.chart_enabled),
        flag(p.subtasking_enabled),
        flag(p.wiki_enabled),
        flag(p.files_enabled),
        flag(p.git_enabled),
        maxKeyId,
        parseBoolFlag(p.archived) ? 1 : 0,
        userId,
        now,
        now
      )
  );

  const typesToCreate = Array.isArray(bundle.issueTypes) && bundle.issueTypes.length > 0 ? bundle.issueTypes : DEFAULT_ISSUE_TYPES;
  const statusesToCreate = Array.isArray(bundle.statuses) && bundle.statuses.length > 0 ? bundle.statuses : DEFAULT_STATUSES;
  const categoriesToCreate: RequestBody[] = (bundle.categories || []).filter((c: RequestBody) => Boolean(c.name));
  // Insert order identifies same-name categories before the batch has returned their new ids.
  const categoryByRef = new Map<string, number>();
  const categoryByName = new Map<string, number>();
  categoriesToCreate.forEach((c, index) => {
    categoryByName.set(c.name, index);
    if (c.ref != null) categoryByRef.set(String(c.ref), index);
  });
  const milestonesToCreate = (bundle.milestones || []).filter((m: { name?: unknown }) => Boolean(m.name));
  const seenCfNames = new Set<string>();
  const customFieldsToCreate: RequestBody[] = (Array.isArray(bundle.customFields) ? bundle.customFields : []).filter(
    (f: RequestBody | null) => {
      if (!f?.name || seenCfNames.has(String(f.name))) return false;
      seenCfNames.add(String(f.name));
      return true;
    }
  );

  typesToCreate.forEach((t: { name: string; color?: string }, i: number) =>
    stmts.push(
      db
        .prepare(`INSERT INTO issue_types (project_id, name, color, display_order) VALUES (${projectIdSql}, ?, ?, ?)`)
        .bind(projectKey, String(t.name), isValidHexColor(t.color) ? t.color : '#1C7ED6', i + 1)
    )
  );
  // The new IDs are assigned inside the batch. Use the inserted order to resolve duplicate status names.
  const statusOrder = new Map<string, number>();
  statusesToCreate.forEach((s: RequestBody, i: number) => {
    if (s.ref != null) statusOrder.set(String(s.ref), i + 1);
    stmts.push(
      db
        .prepare(
          `INSERT INTO statuses (project_id, name, color, display_order, is_closed, hidden_on_board) VALUES (${projectIdSql}, ?, ?, ?, ?, ?)`
        )
        .bind(
          projectKey,
          String(s.name),
          isValidHexColor(s.color) ? s.color : '#3E63DD',
          i + 1,
          s.is_closed ? 1 : 0,
          parseBoolFlag(s.hidden_on_board) ? 1 : 0
        )
    );
  });
  categoriesToCreate.forEach((c) =>
    stmts.push(
      db
        .prepare(`INSERT INTO categories (project_id, name, color, display_order) VALUES (${projectIdSql}, ?, ?, ?)`)
        .bind(
          projectKey,
          String(c.name),
          isValidHexColor(c.color) ? c.color : '',
          Number.isSafeInteger(c.display_order) && c.display_order >= 0 ? c.display_order : 0
        )
    )
  );
  milestonesToCreate.forEach((m: { name: string; description?: string; start_date?: string; release_due_date?: string }) =>
    stmts.push(
      db
        .prepare(
          `INSERT INTO milestones (project_id, name, description, start_date, release_due_date) VALUES (${projectIdSql}, ?, ?, ?, ?)`
        )
        .bind(projectKey, String(m.name), m.description || '', m.start_date || '', m.release_due_date || '')
    )
  );
  customFieldsToCreate.forEach((f, i) => {
    const fieldType = ['text', 'textarea', 'number', 'date', 'select'].includes(f.field_type) ? f.field_type : 'text';
    stmts.push(
      db
        .prepare(
          `INSERT INTO custom_fields (project_id, name, field_type, options_json, required, display_order) VALUES (${projectIdSql}, ?, ?, ?, ?, ?)`
        )
        .bind(
          projectKey,
          String(f.name),
          fieldType,
          JSON.stringify(Array.isArray(f.options) ? f.options.map(String) : []),
          f.required ? 1 : 0,
          i + 1
        )
    );
  });

  const oldKeyToNewKey: Record<string, string> = {};
  const parentLinks: { issueKey: string; parentKey: string }[] = [];
  // Keep `assignee_ref` leading so older bundles without `assignee_refs` (or with an empty list) preserve primary assignee.
  const issueAssignees = issueItems.map((item) => uniqueParticipants([item.assignee_ref, ...list(item.assignee_refs)]));

  const customFieldsSql =
    customFieldsToCreate.length > 0
      ? `COALESCE(NULLIF((
           SELECT json_group_object(
             CAST(cf.id AS TEXT),
             CASE j.type
               WHEN 'true' THEN json('true')
               WHEN 'false' THEN json('false')
               WHEN 'null' THEN json('null')
               WHEN 'array' THEN json(j.value)
               WHEN 'object' THEN json(j.value)
               ELSE j.value
             END
           )
           FROM custom_fields cf
           JOIN json_each(?) j ON j.key = cf.name
           WHERE cf.project_id = ${projectIdSql}
         ), '{}'), '{}')`
      : null;

  issueItems.forEach((item, i) => {
    const { keyId, issueKey } = issueKeys[i];
    if (item.issue_key) oldKeyToNewKey[item.issue_key] = issueKey;
    oldKeyToNewKey[issueKey] = issueKey;
    if (item.parent_issue_key) parentLinks.push({ issueKey, parentKey: item.parent_issue_key });

    const creatorExpr = userSqlExpr(author(item.created_by_ref) ?? importerBinding);
    const primaryAssignee = issueAssignees[i].at(0);
    const assigneeExpr = primaryAssignee ? userSqlExpr(primaryAssignee) : { sql: '?', params: [null] };
    const updatedAt = importedTimestamp(item.updated_at, now);
    const createdAt = importedTimestamp(item.created_at, updatedAt);

    const typeExpr = item.issue_type_name
      ? {
          sql: `COALESCE(
            (SELECT id FROM issue_types WHERE project_id = ${projectIdSql} AND name = ? ORDER BY id DESC LIMIT 1),
            (SELECT id FROM issue_types WHERE project_id = ${projectIdSql} ORDER BY id ASC LIMIT 1)
          )`,
          params: [projectKey, String(item.issue_type_name), projectKey],
        }
      : {
          sql: `(SELECT id FROM issue_types WHERE project_id = ${projectIdSql} ORDER BY id ASC LIMIT 1)`,
          params: [projectKey],
        };
    const order = item.status_ref != null ? statusOrder.get(String(item.status_ref)) : undefined;
    const statusExpr =
      order !== undefined
        ? { sql: `(SELECT id FROM statuses WHERE project_id = ${projectIdSql} AND display_order = ?)`, params: [projectKey, order] }
        : item.status_name
          ? {
              sql: `COALESCE(
            (SELECT id FROM statuses WHERE project_id = ${projectIdSql} AND name = ? ORDER BY id DESC LIMIT 1),
            (SELECT id FROM statuses WHERE project_id = ${projectIdSql} ORDER BY id ASC LIMIT 1)
          )`,
              params: [projectKey, String(item.status_name), projectKey],
            }
          : {
              sql: `(SELECT id FROM statuses WHERE project_id = ${projectIdSql} ORDER BY id ASC LIMIT 1)`,
              params: [projectKey],
            };
    const category = item.category_ref != null ? categoryByRef.get(String(item.category_ref)) : undefined;
    const indices = Array.isArray(item.category_refs)
      ? item.category_refs.map((r: unknown) => categoryByRef.get(String(r)))
      : category !== undefined
        ? [category]
        : [item.category_name, ...list(item.category_names)].map((name) => categoryByName.get(name));
    const others = [...new Set<number>(indices.filter((n: number | undefined) => n !== undefined))];
    const primary = others.shift();
    const categoryExpr =
      primary === undefined
        ? { sql: '?', params: [null] }
        : {
            sql: `(SELECT id FROM categories WHERE project_id = ${projectIdSql} ORDER BY id LIMIT 1 OFFSET ?)`,
            params: [projectKey, primary],
          };
    const milestoneExpr = item.milestone_name
      ? {
          sql: `(SELECT id FROM milestones WHERE project_id = ${projectIdSql} AND name = ? ORDER BY id DESC LIMIT 1)`,
          params: [projectKey, String(item.milestone_name)],
        }
      : { sql: '?', params: [null] };
    const cfRaw =
      item.custom_fields && typeof item.custom_fields === 'object' && !Array.isArray(item.custom_fields) ? item.custom_fields : null;
    const cfExpr =
      customFieldsSql && cfRaw ? { sql: customFieldsSql, params: [JSON.stringify(cfRaw), projectKey] } : { sql: '?', params: ['{}'] };

    stmts.push(
      db
        .prepare(
          `INSERT INTO issues (
             project_id, key_id, issue_key, issue_type_id, summary, description,
             status_id, priority_id, category_id, milestone_id, assignee_id, start_date, due_date, start_time, due_time,
             estimated_hours, actual_hours, resolution_id, custom_fields_json, created_by, updated_by, created_at, updated_at
           ) VALUES (
             ${projectIdSql}, ?, ?, ${typeExpr.sql}, ?, ?,
             ${statusExpr.sql}, ?, ${categoryExpr.sql}, ${milestoneExpr.sql}, ${assigneeExpr.sql}, ?, ?, ?, ?,
             ?, ?, ?, ${cfExpr.sql}, ${creatorExpr.sql}, ${creatorExpr.sql}, ?, ?
           )`
        )
        .bind(
          projectKey,
          keyId,
          issueKey,
          ...typeExpr.params,
          String(item.summary || '(件名なし)'),
          String(item.description || ''),
          ...statusExpr.params,
          Number(item.priority_id) || 3,
          ...categoryExpr.params,
          ...milestoneExpr.params,
          ...assigneeExpr.params,
          String(item.start_date || ''),
          String(item.due_date || ''),
          isIssueDate(item.start_date) && isTimeOfDay(item.start_time) ? item.start_time : '',
          isIssueDate(item.due_date) && isTimeOfDay(item.due_time) ? item.due_time : '',
          importedHours(item.estimated_hours),
          importedHours(item.actual_hours),
          [0, 1, 2, 3, 4].includes(item.resolution_id) ? item.resolution_id : null,
          ...cfExpr.params,
          ...creatorExpr.params,
          ...creatorExpr.params,
          createdAt,
          updatedAt
        )
    );
    if (others.length) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO issue_categories (issue_id, category_id)
         SELECT (SELECT id FROM issues WHERE issue_key = ?), id
         FROM (SELECT id, row_number() OVER (ORDER BY id) - 1 AS idx FROM categories WHERE project_id = ${projectIdSql})
         WHERE idx IN (SELECT value FROM json_each(?))`
          )
          .bind(issueKey, projectKey, JSON.stringify(others))
      );
    }
  });

  const issueIdSql = '(SELECT id FROM issues WHERE issue_key = ?)';
  let importedComments = 0;
  const pushRoleRows = (issueKey: string, bindings: UserBinding[], role: 'assignee' | 'reviewer') => {
    for (const b of bindings) {
      grantParticipantMembership(b);
      const expr = userSqlExpr(b);
      stmts.push(
        db
          .prepare(`INSERT INTO issue_assignees (issue_id, user_id, role, created_at) VALUES (${issueIdSql}, ${expr.sql}, ?, ?)`)
          .bind(issueKey, ...expr.params, role, now)
      );
    }
  };

  issueItems.forEach((item, idx) => {
    const issueKey = issueKeys[idx].issueKey;
    for (const cl of parseImportedChecklists(item.checklists)) {
      stmts.push(
        db
          .prepare(`INSERT INTO issue_checklists (issue_id, title, position) VALUES (${issueIdSql}, ?, ?)`)
          .bind(issueKey, cl.title, cl.position)
      );
      // Statements run in order. The newest list belongs to this newly inserted issue even when positions repeat.
      for (const ci of cl.items) {
        const assignee = linked(ci.assignee_ref);
        const expr = assignee ? userSqlExpr(assignee) : { sql: '?', params: [null] };
        stmts.push(
          db
            .prepare(
              `INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, start_date, due_date, start_time, due_time, position)
             VALUES ((SELECT MAX(id) FROM issue_checklists WHERE issue_id = ${issueIdSql}), ?, ?, ${expr.sql}, ?, ?, ?, ?, ?)`
            )
            .bind(issueKey, ci.content, ci.checked, ...expr.params, ci.start_date, ci.due_date, ci.start_time, ci.due_time, ci.position)
        );
      }
    }
    pushRoleRows(issueKey, issueAssignees[idx], 'assignee');
    pushRoleRows(issueKey, uniqueParticipants(list(item.reviewer_refs)), 'reviewer');

    const ballHolder = participant(item.ball_ref);
    if (ballHolder) {
      grantParticipantMembership(ballHolder);
      const expr = userSqlExpr(ballHolder);
      stmts.push(
        db
          .prepare(`INSERT INTO issue_ball_holders (issue_id, user_id, updated_at) VALUES (${issueIdSql}, ${expr.sql}, ?)`)
          .bind(issueKey, ...expr.params, now)
      );
    }
    for (const b of uniqueParticipants(list(item.watcher_refs))) {
      // Only a space admin may subscribe other users to issues; a member restores only their own watches.
      if (importer.role !== 'admin' && !matchesUser(b, userId)) continue;
      grantParticipantMembership(b);
      const expr = userSqlExpr(b);
      stmts.push(
        db
          .prepare(`INSERT INTO issue_watchers (issue_id, user_id, created_at) VALUES (${issueIdSql}, ${expr.sql}, ?)`)
          .bind(issueKey, ...expr.params, now)
      );
    }

    for (const cm of item.comments || []) {
      if (!cm || typeof cm !== 'object') continue;
      const changeLog = Array.isArray(cm.change_log) ? cm.change_log : [];
      if (!cm.content && changeLog.length === 0) continue;
      // Resolve only status changes. Keep missing and explicit null IDs distinct.
      let remap = false;
      const mappedLog = [...changeLog];
      for (const [i, value] of changeLog.entries()) {
        if (value?.field !== 'status_id') continue;
        const entry = { ...value };
        for (const key of ['old_id', 'new_id']) {
          const ref = entry[key];
          if (ref == null) continue;
          const order = typeof ref === 'number' || typeof ref === 'string' ? statusOrder.get(String(ref)) : undefined;
          if (order === undefined) delete entry[key];
          else {
            entry[key] = order;
            remap = true;
          }
        }
        mappedLog[i] = entry;
      }
      const logJson = JSON.stringify(mappedLog);
      const logExpr = remap
        ? {
            sql: `(WITH log(data) AS (VALUES (?)), ids AS (SELECT id, display_order FROM statuses WHERE project_id = ${projectIdSql})
          SELECT json_group_array(json(CASE WHEN data -> j.key ->> 'field' = 'status_id' THEN
            json_replace(j.value,
              '$.old_id', (SELECT id FROM ids WHERE display_order = j.value ->> 'old_id'),
              '$.new_id', (SELECT id FROM ids WHERE display_order = j.value ->> 'new_id'))
            ELSE data -> j.key END))
          FROM log, json_each(data) j)`,
            params: [logJson, projectKey],
          }
        : { sql: '?', params: [logJson] };
      const hasAuthorRef = Object.hasOwn(cm, 'author_ref');
      const authorBinding = hasAuthorRef ? author(cm.author_ref) : cm.author ? planned.byName.get(String(cm.author)) : undefined;
      const creatorExpr =
        !hasAuthorRef && authorBinding?.kind === 'existing'
          ? { sql: 'COALESCE((SELECT id FROM users WHERE id = ?), ?)', params: [authorBinding.id, userId] }
          : userSqlExpr(authorBinding ?? importerBinding);
      const commentTime = importedTimestamp(cm.created_at, now);
      stmts.push(
        db
          .prepare(
            `INSERT INTO issue_comments (issue_id, content, change_log_json, is_internal, created_by, created_at, updated_at) VALUES (${issueIdSql}, ?, ${logExpr.sql}, ?, ${creatorExpr.sql}, ?, ?)`
          )
          .bind(
            issueKey,
            String(cm.content || ''),
            ...logExpr.params,
            parseBoolFlag(cm.is_internal) ? 1 : 0,
            ...creatorExpr.params,
            commentTime,
            commentTime
          )
      );
      importedComments++;
    }
  });

  for (const link of parentLinks) {
    const parentKey = oldKeyToNewKey[link.parentKey];
    if (parentKey) {
      stmts.push(db.prepare(`UPDATE issues SET parent_issue_id = ${issueIdSql} WHERE issue_key = ?`).bind(parentKey, link.issueKey));
    }
  }
  const seenRelations = new Set<string>();
  for (const rel of Array.isArray(bundle.relations) ? bundle.relations : []) {
    const aKey = oldKeyToNewKey[String(rel?.issue_key)];
    const bKey = oldKeyToNewKey[String(rel?.related_issue_key)];
    const pair = `${aKey}:${bKey}`;
    if (aKey && bKey && aKey !== bKey && !seenRelations.has(pair)) {
      seenRelations.add(pair);
      stmts.push(
        db
          .prepare(`INSERT OR IGNORE INTO issue_relations (issue_id, related_issue_id) VALUES (${issueIdSql}, ${issueIdSql})`)
          .bind(aKey, bKey)
      );
    }
  }

  const seenWikiNames = new Set<string>();
  const wikiItems: RequestBody[] = [];
  for (const w of Array.isArray(bundle.wikis) ? bundle.wikis : []) {
    if (!w || typeof w !== 'object' || !w.name) continue;
    const name = String(w.name);
    if (seenWikiNames.has(name)) continue;
    seenWikiNames.add(name);
    wikiItems.push(w);
  }
  for (const w of wikiItems) {
    const name = String(w.name);
    const content = String(w.content || '');
    stmts.push(
      db
        .prepare(
          `INSERT INTO wikis (project_id, name, content, tags_json, version, is_internal, created_by, updated_by, created_at, updated_at) VALUES (${projectIdSql}, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
        )
        .bind(
          projectKey,
          name,
          content,
          JSON.stringify(Array.isArray(w.tags) ? w.tags : []),
          parseBoolFlag(w.is_internal) ? 1 : 0,
          userId,
          userId,
          w.created_at || now,
          w.updated_at || now
        ),
      db
        .prepare(
          `INSERT INTO wiki_revisions (wiki_id, version, name, content, updated_by, created_at)
           VALUES ((SELECT id FROM wikis WHERE project_id = ${projectIdSql} AND name = ?), 1, ?, ?, ?, ?)`
        )
        .bind(projectKey, name, name, content, userId, now)
    );
  }
  if (!seenWikiNames.has('Home')) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by) VALUES (${projectIdSql}, 'Home', ?, '[]', 1, ?, ?)`
        )
        .bind(projectKey, `# ${projName}\n\nインポートされたプロジェクトです。`, userId, userId)
    );
  }

  for (const { binding, role, fallbackForNonAdmin } of membershipByUser.values()) {
    const userExpr = userSqlExpr(binding);
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned)
           SELECT ${projectIdSql}, id, CASE WHEN role = 'guest' AND ? = 'admin' THEN 'member' ELSE ? END, 0
           FROM users WHERE id = ${userExpr.sql}${fallbackForNonAdmin ? " AND role != 'admin'" : ''}`
        )
        .bind(projectKey, role, role, ...userExpr.params)
    );
  }

  return {
    projectStmtIdx,
    result: {
      project_key: projectKey,
      name: projName,
      counts: { issues: issueItems.length, comments: importedComments, wikis: wikiItems.length },
    },
  };
}

/**
 * Imports one or more project bundles atomically inside a single `db.batch` transaction.
 * Retries automatically if a concurrent request claims the same project key, user ID, or email before commit.
 */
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
  for (const bundle of bundles) validateBundleCategories(bundle);
  const overrideRefs = parseOverrideRefs(overrideChoices);
  const parsedBundles = bundles.map((b) => parseBundleUsers(b.users, b.authors, b.space_admins));
  const flatUsers = parsedBundles.flat();

  const requiredExistingIds = new Set<number>();
  const requiredAdminIds = new Set<number>();
  const requiredRefTargets = new Map<string, number>();
  const requiredAutoEmailPairs = new Map<number, string>();
  const lockedOverrideDecisions = new Map<string, boolean>();
  const abortedMsg = 'インポート実行者またはリンクされたユーザーが取り込み中に削除または変更されたためインポートを中止しました';

  for (let attempt = 0; attempt < 3; attempt++) {
    const { planned, takenKeys } = await planBundleUsers(
      db,
      importer,
      flatUsers,
      choices,
      parsedBundles,
      expectedChoicesRecord,
      overrideRefs,
      lockedOverrideDecisions
    );
    for (const id of requiredExistingIds) {
      if (!planned.existingIds.has(id)) throw new Error(abortedMsg);
    }
    for (const id of requiredAdminIds) {
      if (!planned.expectedAdminIds.has(id)) throw new Error(abortedMsg);
    }
    for (const [ref, expectedId] of requiredRefTargets) {
      const current = planned.byRef.get(ref);
      if (current?.kind !== 'existing' || current.id !== expectedId) throw new Error(abortedMsg);
    }
    for (const [id, email] of requiredAutoEmailPairs) {
      if (planned.autoEmailPairs.get(id) !== email) throw new Error(abortedMsg);
    }
    for (const id of planned.existingIds) requiredExistingIds.add(id);
    for (const id of planned.expectedAdminIds) requiredAdminIds.add(id);
    for (const [ref, binding] of planned.byRef) {
      if (binding.kind === 'existing') {
        requiredRefTargets.set(ref, binding.id);
        if (!lockedOverrideDecisions.has(ref)) {
          lockedOverrideDecisions.set(ref, planned.explicitChoiceRefs.has(ref));
        }
      }
    }
    for (const [id, email] of planned.autoEmailPairs) requiredAutoEmailPairs.set(id, email);

    const existingList = [...requiredExistingIds];
    const adminList = [...requiredAdminIds];
    const autoEmailList = [...requiredAutoEmailPairs].map(([id, email]) => ({ id, email }));
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO rate_limits (bucket_key, count, reset_at)
           SELECT 'import-verify', 0, NULL
           WHERE NOT EXISTS (
               SELECT 1 FROM users
               WHERE id = ? AND status = 'active'
                 AND (CASE WHEN ? = 'admin' THEN role = 'admin' ELSE role IN ('admin', 'member') END)
             )
             OR (SELECT COUNT(*) FROM users WHERE id IN (SELECT value FROM json_each(?))) != ?
             OR (? > 0 AND (SELECT COUNT(*) FROM users WHERE role = 'admin' AND id IN (SELECT value FROM json_each(?))) != ?)
             OR (? > 0 AND (
               SELECT COUNT(*) FROM users u
               JOIN json_each(?) j ON u.id = json_extract(j.value, '$.id') AND LOWER(u.email) = json_extract(j.value, '$.email')
             ) != ?)`
        )
        .bind(
          importer.id,
          importer.role,
          JSON.stringify(existingList),
          existingList.length,
          adminList.length,
          JSON.stringify(adminList),
          adminList.length,
          autoEmailList.length,
          JSON.stringify(autoEmailList),
          autoEmailList.length
        ),
      ...planned.inviteStmts,
    ];
    const queued = bundles.map((bundle) => queueProjectStatements(db, importer, bundle, planned, takenKeys, stmts));

    try {
      const res = await db.batch(stmts);
      const projects: ImportedProject[] = queued.map(({ projectStmtIdx, result }) => {
        const row = res[projectStmtIdx].results[0] as { id: number };
        return {
          project: { id: row.id, project_key: result.project_key, name: result.name },
          counts: result.counts,
        };
      });
      return { projects, users: { linked: planned.byRef.size, invited: planned.invitedCount } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('rate_limits.reset_at')) throw new Error(abortedMsg);
      if (RETRYABLE_UNIQUE_RE.test(msg)) continue;
      throw err;
    }
  }

  throw new Error('競合が解消されなかったためインポートを中止しました');
}
