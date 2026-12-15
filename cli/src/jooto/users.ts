import { readFileSync } from 'node:fs';
import { UsageError } from '../../../spec/client.ts';
import type { BundleUser, UserLinkChoices } from '../../../importers/bundle.ts';

/** A user map file: Jooto email or `name:<display name>` to a Tasklog email, a user id or null. */
export type UserMap = Record<string, string | number | null>;

/** The person importing, as far as linking people goes. */
export interface Importer {
  id: number;
  isAdmin: boolean;
}

/** A Tasklog account visible to the importer. */
export interface TasklogUser {
  id: number;
  email: string;
  name: string;
}

/** What a Jooto user becomes in Tasklog, and why. */
export interface UserDecision {
  ref: string;
  name: string;
  /** `unconfirmed`: an ID or email only the server can verify. */
  result: 'existing' | 'invite' | 'none' | 'unconfirmed';
  /** What decided it: the user map, the email address or the display name. */
  by: 'map' | 'email' | 'name' | null;
  user_id: number | null;
  /** What `user_links` tells the server; absent, the server links by the email address. */
  link?: number | null;
}

/** The server's test for an address it links and invites by. */
const EMAIL = /^[^\s@]+@[^\s@]+$/;

export function readUserMap(file: string | undefined): UserMap {
  if (file === undefined) return {};
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`--user-map のファイルを読み込めません: ${file}（${(err as Error).message}）`);
  }
  let map: unknown;
  try {
    map = JSON.parse(text);
  } catch {
    throw new UsageError(`--user-map の内容が JSON として正しくありません: ${file}`);
  }
  if (typeof map !== 'object' || map === null || Array.isArray(map))
    throw new UsageError('--user-map は JSON のオブジェクトにしてください');
  const normalized: UserMap = Object.create(null);
  for (const [key, value] of Object.entries(map)) {
    if (!key.trim() || key.trim() === 'name:')
      throw new UsageError('--user-map のキーにメールアドレスまたは name:<表示名> を指定してください');
    const valid =
      value === null ||
      (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
      (typeof value === 'string' && EMAIL.test(value.trim().toLowerCase()));
    if (!valid) throw new UsageError(`--user-map の「${key}」の値は、メールアドレス、ユーザー ID（数値）、null のどれかにしてください`);
    // Display names are exact identifiers. Only email addresses ignore case and surrounding spaces.
    const name = key.startsWith('name:') ? key : key.trim().toLowerCase();
    if (Object.hasOwn(normalized, name)) throw new UsageError(`--user-map のキーが重複しています: ${key}`);
    normalized[name] = value;
  }
  return normalized;
}

/** The entry of the map for a Jooto user: by email first, then by `name:<display name>`. */
export function userMapKey(user: Pick<BundleUser, 'email' | 'name'>, map: UserMap): string | undefined {
  return [user.email ? user.email.trim().toLowerCase() : '', `name:${user.name}`].find(
    (candidate) => candidate && Object.hasOwn(map, candidate)
  );
}

/** The bundle users with the map's Tasklog email addresses put in, which the server then links by. */
export function withMappedEmails(users: readonly BundleUser[], map: UserMap): BundleUser[] {
  return users.map((user) => {
    const key = userMapKey(user, map);
    const value = key === undefined ? undefined : map[key];
    return typeof value === 'string' ? { ...user, email: value.trim().toLowerCase() } : user;
  });
}

/**
 * Decides each Jooto user the way the server will, from the active users: the map's null or id, then the email address
 * (an invite for an administrator when no one has it), then for an administrator a display name exactly one active
 * user has. The server links by email itself; only the map and the display name go to it as `user_links`. `known`
 * holds the id of every user in any status when the importer can list them, and is null when they cannot.
 */
export function decideUsers(
  users: readonly Pick<BundleUser, 'ref' | 'name' | 'email'>[],
  map: UserMap,
  importer: Importer,
  active: readonly TasklogUser[],
  known: ReadonlySet<number> | null,
  inactive: readonly TasklogUser[] = []
): UserDecision[] {
  const byEmail = new Map([...inactive, ...active].map((user) => [user.email.trim().toLowerCase(), user]));
  const activeIds = new Set(active.map((user) => user.id));
  // Unique trimmed display name -> user; null marks a shared name so display-name linking stays unambiguous.
  const byUniqueName = new Map<string, TasklogUser | null>();
  if (importer.isAdmin) {
    for (const candidate of active) {
      const name = candidate.name.trim();
      byUniqueName.set(name, byUniqueName.has(name) ? null : candidate);
    }
  }
  return users.map((user) => {
    const decision = (result: UserDecision['result'], by: UserDecision['by'], userId: number | null, link?: number | null) => ({
      ref: user.ref,
      name: user.name,
      result,
      by,
      user_id: userId,
      ...(link === undefined ? {} : { link }),
    });
    const key = userMapKey(user, map);
    const value = key === undefined ? undefined : map[key];
    if (value === null) return decision('none', 'map', null, null);
    if (typeof value === 'number') {
      if (activeIds.has(value) || known?.has(value)) return decision('existing', 'map', value, value);
      // The server drops an id it does not have, and the author's name with it. One the importer cannot look up goes as it is.
      return known ? decision('none', 'map', null, null) : decision('unconfirmed', 'map', value, value);
    }
    const email = (typeof value === 'string' ? value : user.email).trim().toLowerCase();
    const by = typeof value === 'string' ? 'map' : 'email';
    if (EMAIL.test(email)) {
      const found = byEmail.get(email);
      if (found) return decision('existing', by, found.id);
      return decision(importer.isAdmin ? 'invite' : 'unconfirmed', by, null);
    }
    if (importer.isAdmin) {
      const unique = byUniqueName.get(user.name.trim());
      if (unique) return decision('existing', 'name', unique.id, unique.id);
    }
    return decision('none', null, null);
  });
}

export interface LinkFields {
  user_links: UserLinkChoices;
  expected_user_links?: Record<string, number>;
}

/** Protect the automatic email matches the importer saw without turning them into explicit overrides. */
export function linksFor(users: readonly Pick<BundleUser, 'ref'>[], decisions: ReadonlyMap<string, UserDecision>): LinkFields {
  const fields: LinkFields = { user_links: {} };
  for (const { ref } of users) {
    const decision = decisions.get(ref);
    if (!decision) continue;
    if (decision.link !== undefined) fields.user_links[ref] = decision.link;
    else if (decision.result === 'existing' && decision.user_id !== null) (fields.expected_user_links ??= {})[ref] = decision.user_id;
  }
  return fields;
}

const RESULTS = { existing: '既存のユーザー', invite: '招待', none: '結び付けなし', unconfirmed: '確かめられない ID' } as const;
const BASES = { map: '対応表', email: 'メールアドレス', name: '表示名' } as const;

/** The ids of the user map that are not among `ids`. */
export function mappedIdsOutside(map: UserMap, ids: ReadonlySet<number>): [key: string, id: number][] {
  return Object.entries(map).flatMap(([key, value]) => (typeof value === 'number' && !ids.has(value) ? [[key, value]] : []));
}

/** The Jooto name, what they become, and what decided it. */
export function decisionRows(decisions: readonly UserDecision[]): { name: string; result: string; by: string }[] {
  return decisions.map((decision) => ({
    name: decision.name,
    result:
      decision.user_id === null
        ? decision.result === 'unconfirmed'
          ? 'サーバーで照合（未確認）'
          : RESULTS[decision.result]
        : `${RESULTS[decision.result]}（ID ${decision.user_id}）`,
    by: decision.by === null ? '' : BASES[decision.by],
  }));
}
