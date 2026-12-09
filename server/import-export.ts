import {
  appendCommentRows,
  buildIssueRows,
  bundleListsError,
  commentRowStatements,
  createImportedProject,
  hasAuthorRef,
  issueRowStatements,
  parentStatements,
  peopleOf,
  relationStatements,
  type CommentRow,
  type KeyedIssue,
} from './import-bundle.ts';
import { nowSql } from './http.ts';
import type { AuthUser, RequestBody, UserRole, UserRow } from './types.ts';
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
  /** Their role in the exported project; the import gives them the same role in the new one. */
  project_role?: UserRole;
}

/** The Tasklog user each bundle user stands for, and how many accounts the import added. */
export interface UserLinks {
  byRef: Map<string, number>;
  invited: number;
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

/**
 * Decides the Tasklog user behind each bundle user. `choices` holds what the importer picked for a ref:
 * a user id, or null for no link. A ref without a choice links to the user with the same email address,
 * and gets an invite-pending account when there is none, but only a space admin's import adds accounts.
 */
export async function linkBundleUsers(
  db: D1Database,
  importer: AuthUser,
  users: BundleUser[],
  choices: Record<string, unknown> = {}
): Promise<UserLinks> {
  const byRef = new Map<string, number>();
  let invited = 0;

  const choiceIds = new Set<number>();
  const lookupEmails = new Set<string>();
  for (const u of users) {
    const choice = choices[u.ref];
    if (choice === null) continue;
    if (typeof choice === 'number') choiceIds.add(choice);
    else if (validEmail(u.email)) lookupEmails.add(u.email);
  }

  const existingById = new Set<number>();
  const existingByEmail = new Map<string, number>();
  const existingUserIds = new Set<string>();
  const loadStmts: D1PreparedStatement[] = [];
  if (choiceIds.size > 0 || lookupEmails.size > 0) {
    loadStmts.push(
      db
        .prepare(
          'SELECT id, LOWER(email) AS email FROM users WHERE id IN (SELECT value FROM json_each(?)) OR LOWER(email) IN (SELECT value FROM json_each(?))'
        )
        .bind(JSON.stringify([...choiceIds]), JSON.stringify([...lookupEmails]))
    );
  }
  if (importer.role === 'admin' && lookupEmails.size > 0) {
    loadStmts.push(db.prepare('SELECT user_id FROM users'));
  }
  if (loadStmts.length > 0) {
    const res = await db.batch(loadStmts);
    for (const r of res[0].results as { id: number; email: string }[]) {
      existingById.add(r.id);
      existingByEmail.set(r.email, r.id);
    }
    if (loadStmts.length > 1) {
      for (const r of res[1].results as { user_id: string }[]) existingUserIds.add(r.user_id);
    }
  }

  const seenRefs = new Set<string>();
  const toInvite: { userId: string; email: string; name: string; role: Exclude<UserRole, 'admin'>; color: string }[] = [];
  const pendingByEmail = new Map<string, number>();
  const pendingRefLinks: [string, number][] = [];
  for (const u of users) {
    if (seenRefs.has(u.ref)) continue;
    seenRefs.add(u.ref);
    const choice = choices[u.ref];
    if (choice === null) continue;
    if (typeof choice === 'number') {
      if (existingById.has(choice)) byRef.set(u.ref, choice);
      continue;
    }
    // Sign-in reads one field as an email address or a user ID, so an address with no `@` could shadow a user ID.
    if (!validEmail(u.email)) continue;
    const existing = existingByEmail.get(u.email);
    if (existing !== undefined) {
      byRef.set(u.ref, existing);
    } else if (importer.role === 'admin') {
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
      pendingRefLinks.push([u.ref, inviteIdx]);
    }
  }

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

/** Whether any comment of `issues` lacks `author_ref` and carries a display name to look up in `users`. */
function needsAuthorNameLookup(issues: readonly RequestBody[]): boolean {
  for (const item of issues) {
    if (!Array.isArray(item.comments)) continue;
    for (const cm of item.comments as (RequestBody | null)[]) {
      if (cm && typeof cm === 'object' && !hasAuthorRef(cm) && Boolean(cm.author)) return true;
    }
  }
  return false;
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
  const listsError = bundleListsError(bundle);
  if (listsError) throw new Error(listsError);
  const { project, lists } = await createImportedProject(db, importer, bundle, links, parseBundleUsers(bundle.users));
  const projectId = project.id;
  const projectKey = project.project_key;
  const projName = project.name;
  const issueItems: RequestBody[] = Array.isArray(bundle.issues) ? bundle.issues : [];
  const byName = importer.role === 'admin' && needsAuthorNameLookup(issueItems) ? await usersByUniqueName(db) : undefined;
  const people = peopleOf(importer, links.byRef, byName);
  const now = nowSql();

  // An issue keeps its number; one without takes the number after the largest so far.
  let maxKeyId = 0;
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
  const comments: CommentRow[] = [];
  const parents: { c: number; p: number }[] = [];
  for (const { item, keyId } of keyed) {
    appendCommentRows(comments, keyId, item, people, now);
    if (item.parent_issue_key) {
      const parent = keyIdOf.get(String(item.parent_issue_key));
      if (parent !== undefined) parents.push({ c: keyId, p: parent });
    }
  }
  const relations: { a: number; b: number }[] = [];
  if (Array.isArray(bundle.relations)) {
    for (const rel of bundle.relations as (RequestBody | null)[]) {
      const a = keyIdOf.get(String(rel?.issue_key));
      const b = keyIdOf.get(String(rel?.related_issue_key));
      if (a !== undefined && b !== undefined && a !== b) relations.push({ a, b });
    }
  }
  const commentCount = comments.length;
  const issueStmts = issueRowStatements(db, projectId, buildIssueRows(keyed, lists, people, now), now);
  const commentStmts = commentRowStatements(db, projectId, comments);
  comments.length = 0;
  await db.batch([
    ...issueStmts,
    ...commentStmts,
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
        .bind(projectId, `# ${projName}\n\nインポートされたプロジェクトです。`, userId, userId)
    );
  }
  if (followUpStmts.length > 0) await db.batch(followUpStmts);

  return {
    project: { id: projectId, project_key: projectKey, name: projName },
    counts: { issues: issueItems.length, comments: commentCount, wikis: importedWikis },
  };
}
