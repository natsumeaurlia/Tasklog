import {
  buildIssueRows,
  commentRowStatements,
  commentRows,
  createImportedProject,
  issueRowStatements,
  parentStatements,
  peopleOf,
  relationStatements,
  type KeyedIssue,
} from './import-chunks.ts';
import { nowSql } from './http.ts';
import type { AuthUser, RequestBody, UserRole, UserRow } from './types.ts';
import { AVATAR_COLORS, validEmail } from './users.ts';

/** Backlog API v2 payloads; only the fields read by the importer are relied on. */
export type BacklogJson = any;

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
  /** Their role in the exported project; the import gives them the same role in the new one. */
  project_role?: UserRole;
}

/** The Tasklog user each bundle user stands for, and how many accounts the import added. */
export interface UserLinks {
  byRef: Map<string, number>;
  invited: number;
}

/** A Backlog API v2 user as a bundle user. Backlog's guest roles (5 and 6) become Tasklog guests. */
export function backlogBundleUser(u: BacklogJson): BundleUser {
  return {
    ref: String(u.id),
    name: u.name || u.userId || String(u.id),
    email: String(u.mailAddress || '').toLowerCase(),
    role: u.roleType === 5 || u.roleType === 6 ? 'guest' : 'member',
  };
}

/** Reads the `users` of one project bundle. Entries without a ref are dropped. */
export function parseBundleUsers(raw: unknown): BundleUser[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((u: RequestBody | null) => {
    const ref = String(u?.ref ?? '').trim();
    if (!u || !ref) return [];
    return [
      {
        ref,
        name: String(u.name || '').trim() || ref,
        email: String(u.email || '')
          .trim()
          .toLowerCase(),
        role: u.role === 'guest' ? 'guest' : 'member',
        project_role: ['admin', 'member', 'guest'].includes(u.project_role) ? u.project_role : undefined,
      },
    ];
  });
}

/** What the import does with one bundle user: link an existing account, invite a new one, or leave them out. */
export interface UserDecision {
  user: BundleUser;
  result: 'linked' | 'invite' | 'none';
  userId: number | null;
  matchedBy: 'choice' | 'email' | 'name' | null;
}

export interface ResolveOptions {
  /** The user IDs in use, collected for inviting when the importer could invite. */
  takenUserIds?: Set<string>;
  /**
   * A space admin's import also links a ref with no email address and no choice to the one user with its display name,
   * unless that user is suspended or waits for approval. The import API asks for it; JSON bundles keep linking by email.
   */
  byName?: boolean;
}

/**
 * Decides the Tasklog user behind each bundle user, without writing. `choices` holds what the importer picked for a ref:
 * a user id, or null for no link. A ref without a choice links to the user with the same email address, and is to be
 * invited when there is none, but only a space admin's import adds accounts. A ref the bundle repeats is decided once.
 * See `ResolveOptions` for the rest.
 */
export async function resolveBundleUsers(
  db: D1Database,
  importer: AuthUser,
  users: BundleUser[],
  choices: Record<string, unknown> = {},
  { takenUserIds, byName = false }: ResolveOptions = {}
): Promise<UserDecision[]> {
  const choiceIds = new Set<number>();
  const lookupEmails = new Set<string>();
  const lookupNames = new Set<string>();
  for (const u of users) {
    const choice = choices[u.ref];
    if (choice === null) continue;
    if (typeof choice === 'number') choiceIds.add(choice);
    else if (validEmail(u.email)) lookupEmails.add(u.email);
    else if (byName && importer.role === 'admin' && u.name.trim()) lookupNames.add(u.name.trim());
  }

  const existingById = new Set<number>();
  const existingByEmail = new Map<string, number>();
  const loadStmts: D1PreparedStatement[] = [];
  // Keep PK and LOWER(email) lookups separate so SQLite uses the PK and covering email index directly.
  if (choiceIds.size > 0) {
    loadStmts.push(
      db
        .prepare('SELECT id, LOWER(email) AS email FROM users WHERE id IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify([...choiceIds]))
    );
  }
  if (lookupEmails.size > 0) {
    loadStmts.push(
      db
        .prepare('SELECT id, LOWER(email) AS email FROM users WHERE LOWER(email) IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify([...lookupEmails]))
    );
  }
  const userLookupCount = loadStmts.length;
  const existingByName = new Map<string, number>();
  if (lookupNames.size > 0) {
    loadStmts.push(
      db
        .prepare(
          `SELECT name, MIN(id) AS id FROM users WHERE name IN (SELECT value FROM json_each(?))
            GROUP BY name HAVING COUNT(*) = 1 AND MIN(status) IN ('active', 'invited')`
        )
        .bind(JSON.stringify([...lookupNames]))
    );
  }
  const takenAt = loadStmts.length;
  if (takenUserIds && importer.role === 'admin' && lookupEmails.size > 0) {
    loadStmts.push(db.prepare('SELECT user_id FROM users'));
  }
  if (loadStmts.length > 0) {
    const res = await db.batch(loadStmts);
    for (let i = 0; i < userLookupCount; i++) {
      for (const r of res[i].results as { id: number; email: string }[]) {
        existingById.add(r.id);
        existingByEmail.set(r.email, r.id);
      }
    }
    if (lookupNames.size > 0) {
      for (const r of res[userLookupCount].results as { name: string; id: number }[]) existingByName.set(r.name, r.id);
    }
    if (res.length > takenAt) {
      for (const r of res[takenAt].results as { user_id: string }[]) takenUserIds!.add(r.user_id);
    }
  }

  const seenRefs = new Set<string>();
  const decisions: UserDecision[] = [];
  for (const u of users) {
    if (seenRefs.has(u.ref)) continue;
    seenRefs.add(u.ref);
    const choice = choices[u.ref];
    const none: UserDecision = { user: u, result: 'none', userId: null, matchedBy: null };
    if (choice === null) {
      decisions.push(none);
    } else if (typeof choice === 'number') {
      decisions.push(existingById.has(choice) ? { user: u, result: 'linked', userId: choice, matchedBy: 'choice' } : none);
    } else if (!validEmail(u.email)) {
      // Sign-in reads one field as an email address or a user ID, so an address with no `@` could shadow a user ID.
      const named = lookupNames.size > 0 ? existingByName.get(u.name.trim()) : undefined;
      decisions.push(named === undefined ? none : { user: u, result: 'linked', userId: named, matchedBy: 'name' });
    } else {
      const existing = existingByEmail.get(u.email);
      if (existing !== undefined) decisions.push({ user: u, result: 'linked', userId: existing, matchedBy: 'email' });
      else decisions.push(importer.role === 'admin' ? { user: u, result: 'invite', userId: null, matchedBy: null } : none);
    }
  }
  return decisions;
}

/**
 * Links each bundle user as `resolveBundleUsers` decides, creating the invite-pending accounts it calls for.
 * Two refs with one email address share the account.
 */
export async function linkBundleUsers(
  db: D1Database,
  importer: AuthUser,
  users: BundleUser[],
  choices: Record<string, unknown> = {},
  { byName = false }: Pick<ResolveOptions, 'byName'> = {}
): Promise<UserLinks> {
  const takenUserIds = new Set<string>();
  const decisions = await resolveBundleUsers(db, importer, users, choices, { takenUserIds, byName });
  const byRef = new Map<string, number>();
  const toInvite: { userId: string; email: string; name: string; role: Exclude<UserRole, 'admin'>; color: string }[] = [];
  const pendingByEmail = new Map<string, number>();
  const pendingRefLinks: [string, number][] = [];
  for (const { user: u, result, userId } of decisions) {
    if (result === 'linked' && userId !== null) {
      byRef.set(u.ref, userId);
    } else if (result === 'invite') {
      let inviteIdx = pendingByEmail.get(u.email);
      if (inviteIdx === undefined) {
        const base =
          (u.email.split('@')[0] || '')
            .toLowerCase()
            .replace(/[^a-z0-9_.-]/g, '')
            .slice(0, 28) || 'user';
        let handle = base;
        for (let n = 2; takenUserIds.has(handle); n++) handle = `${base}${n}`;
        takenUserIds.add(handle);
        const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
        inviteIdx = toInvite.push({ userId: handle, email: u.email, name: u.name, role: u.role, color }) - 1;
        pendingByEmail.set(u.email, inviteIdx);
      }
      pendingRefLinks.push([u.ref, inviteIdx]);
    }
  }

  let invited = 0;
  if (toInvite.length > 0) {
    const insRes = await db.batch(
      toInvite.map((u) =>
        db
          .prepare(
            "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES (?, ?, ?, '', ?, 'invited', ?)"
          )
          .bind(u.userId, u.email, u.name, u.role, u.color)
      )
    );
    invited = toInvite.length;
    for (const [ref, idx] of pendingRefLinks) byRef.set(ref, insRes[idx].meta.last_row_id);
  }
  return { byRef, invited };
}

/** Display name to user id, for exports whose comments name their author but carry no ref. Shared names are left out. */
async function usersByUniqueName(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db.prepare('SELECT id, name FROM users').all<Pick<UserRow, 'id' | 'name'>>();
  const byName = new Map<string, number>();
  const shared = new Set<string>();
  for (const r of results) {
    if (byName.has(r.name)) shared.add(r.name);
    byName.set(r.name, r.id);
  }
  for (const name of shared) byName.delete(name);
  return byName;
}

export function normalizeBacklogDomain(raw: unknown): string {
  let d = String(raw || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!d) return '';
  return d;
}

export async function backlogGet(domain: string, path: string, apiKey: string): Promise<BacklogJson> {
  const sep = path.includes('?') ? '&' : '?';
  const url = `https://${domain}/api/v2${path}${sep}apiKey=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Tasklog-Migrator/1.0' } });
  if (!res.ok) {
    throw new Error(`Backlog API Error (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  return res.json();
}

/**
 * Imports one project of a Tasklog or Backlog bundle as a new project. The issues, their comments, parents and relations
 * go in one batch of a few statements per table; the import keeps no record of the source, so importing the same bundle
 * again makes another project.
 */
export async function importTasklogBundle(
  db: D1Database,
  importer: AuthUser,
  bundle: RequestBody,
  links: UserLinks
): Promise<ImportedProject> {
  const userId = importer.id;
  const { project, lists } = await createImportedProject(db, importer, bundle, links, parseBundleUsers(bundle.users));
  const projectId = project.id;
  const projectKey = project.project_key;
  const projName = project.name;
  const people = peopleOf(importer, links.byRef, importer.role === 'admin' ? await usersByUniqueName(db) : undefined);
  const now = nowSql();

  // An issue keeps its number; one without takes the number after the largest so far.
  let maxKeyId = 0;
  const issueItems: RequestBody[] = Array.isArray(bundle.issues) ? bundle.issues : [];
  const keyed: KeyedIssue[] = issueItems.map((item) => {
    const keyId = Number(item.key_id) || maxKeyId + 1;
    if (keyId > maxKeyId) maxKeyId = keyId;
    return { item, keyId, issueKey: `${projectKey}-${keyId}` };
  });
  // Parents and relations name issues by their key in the bundle, or by the key they get here.
  const keyIdOf = new Map<string, number>();
  for (const { item, keyId, issueKey } of keyed) {
    if (item.issue_key) keyIdOf.set(String(item.issue_key), keyId);
    keyIdOf.set(issueKey, keyId);
  }
  const comments = keyed.flatMap(({ item, keyId }) => commentRows(keyId, item, people, now));
  const parents = keyed.flatMap(({ item, keyId }) => {
    const parent = item.parent_issue_key ? keyIdOf.get(String(item.parent_issue_key)) : undefined;
    return parent === undefined ? [] : [{ c: keyId, p: parent }];
  });
  const relations = (Array.isArray(bundle.relations) ? bundle.relations : []).flatMap((rel: RequestBody | null) => {
    const a = keyIdOf.get(String(rel?.issue_key));
    const b = keyIdOf.get(String(rel?.related_issue_key));
    return a !== undefined && b !== undefined && a !== b ? [{ a, b }] : [];
  });
  await db.batch([
    ...issueRowStatements(db, projectId, buildIssueRows(keyed, lists, people, now), now),
    ...commentRowStatements(db, projectId, comments),
    ...parentStatements(db, projectId, parents),
    ...relationStatements(db, projectId, relations),
    db.prepare('UPDATE projects SET issue_seq = ? WHERE id = ?').bind(maxKeyId, projectId),
  ]);

  const followUpStmts: D1PreparedStatement[] = [];
  let importedWikis = 0;
  const wikiItems = (Array.isArray(bundle.wikis) ? bundle.wikis : []).filter((w: { name?: unknown }) => Boolean(w.name));
  if (wikiItems.length > 0) {
    const wikiStmts = wikiItems.map((w: RequestBody) =>
      db
        .prepare(
          'INSERT OR IGNORE INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)'
        )
        .bind(
          projectId,
          String(w.name),
          String(w.content || ''),
          JSON.stringify(Array.isArray(w.tags) ? w.tags : []),
          userId,
          userId,
          w.created_at || now,
          w.updated_at || now
        )
    );
    const wikiRes = await db.batch(wikiStmts);
    wikiItems.forEach((w: RequestBody, idx: number) => {
      const wikiId = wikiRes[idx].meta.last_row_id;
      if (wikiId) {
        importedWikis++;
        followUpStmts.push(
          db
            .prepare('INSERT INTO wiki_revisions (wiki_id, version, name, content, updated_by, created_at) VALUES (?, 1, ?, ?, ?, ?)')
            .bind(wikiId, String(w.name), String(w.content || ''), userId, now)
        );
      }
    });
  }
  const hasHomeInBundle = wikiItems.some((w: { name: unknown }) => String(w.name) === 'Home');
  if (!hasHomeInBundle) {
    followUpStmts.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by) VALUES (?, 'Home', ?, '[]', 1, ?, ?)"
        )
        .bind(projectId, `# ${projName}\n\nBacklogから移行されたプロジェクトです。`, userId, userId)
    );
  }
  if (followUpStmts.length > 0) await db.batch(followUpStmts);

  return {
    project: { id: projectId, project_key: projectKey, name: projName },
    counts: { issues: issueItems.length, comments: comments.length, wikis: importedWikis },
  };
}
