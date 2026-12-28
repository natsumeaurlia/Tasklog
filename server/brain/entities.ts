import { escapeRegExp, redactText, type PrivacyTerms } from '../../spec/redact.ts';
import { normalizeJapanese } from '../jp-search.ts';
import type { SharedMemoryRow } from '../types.ts';
import { lookupTokens } from './ranking.ts';
import { privacyTerms } from './settings.ts';

/** What a memory may be about. A person is never one: their names stay out of every table. */
export const ENTITY_KINDS = ['system', 'component', 'process', 'topic', 'term', 'team', 'service'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];
export interface EntityName {
  kind: EntityKind;
  name: string;
}

const MAX_ENTITIES = 12;
const LATEST = '(SELECT MAX(id) FROM shared_memories)';

export const entityNorm = (name: string) => normalizeJapanese(name).replace(/\s+/g, ' ').trim();

export type EntitySource = Pick<SharedMemoryRow, 'title' | 'body' | 'applies_to' | 'source_section'>;

/**
 * Names a memory mentions, found by rule: the project's key or name when the text uses it, the page it was taken from,
 * its section and headings, backquoted words and identifiers. `extra` adds names a model proposed.
 */
export function extractEntities(
  m: EntitySource,
  hints: { projectKey?: string | null; projectName?: string | null; wikiName?: string | null } = {},
  extra: readonly EntityName[] = []
): EntityName[] {
  const text = `${m.title}\n${m.body}\n${m.applies_to}`;
  const found: EntityName[] = [...extra];
  for (const name of [hints.projectKey, hints.projectName])
    if (name && new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`).test(text)) found.push({ kind: 'system', name });
  for (const name of [hints.wikiName, m.source_section, ...[...text.matchAll(/^#{1,4}\s+(.+)$/gm)].map((h) => h[1])])
    if (name) found.push({ kind: 'topic', name });
  for (const [, name] of text.matchAll(/`([^`\n]{2,60})`/g)) found.push({ kind: 'term', name });
  for (const name of [...lookupTokens(text), ...(text.match(/\b[A-Z]?[a-z]+(?:[A-Z][a-z0-9]+)+\b/g) ?? [])])
    if (/\p{L}/u.test(name) && !name.includes('://')) found.push({ kind: 'component', name });
  const seen = new Set<string>();
  return found
    .map((e) => ({ kind: e.kind, name: e.name.trim().slice(0, 60) }))
    .filter((e) => {
      const norm = entityNorm(e.name);
      if (norm.length < 2 || seen.has(norm)) return false;
      seen.add(norm);
      return true;
    })
    .slice(0, MAX_ENTITIES);
}

export interface MentionTarget extends EntitySource {
  /** Null for the memory the same batch has just inserted. */
  id: number | null;
  version: number;
  project_id: number | null;
  scope_type: SharedMemoryRow['scope_type'];
  privacy_state: SharedMemoryRow['privacy_state'];
  source_wiki_id: number | null;
}

/**
 * Statements that replace the entities a memory mentions, for the batch that saves the memory. A personal or held
 * memory mentions none, and a name the privacy check would change at all (a member, a secret, personal data) is left
 * out. Known aliases the text contains count as weaker mentions.
 */
export async function mentionStatements(db: D1Database, m: MentionTarget, extra: readonly EntityName[] = [], terms?: PrivacyTerms) {
  const [ref, ids] = m.id === null ? [LATEST, []] : ['?', [m.id]];
  const clear = db.prepare(`DELETE FROM brain_entity_mentions WHERE memory_id = ${ref}`).bind(...ids);
  if (m.scope_type === 'personal' || m.privacy_state === 'held') return [clear];
  const [hints, checked] = await Promise.all([
    db
      .prepare(
        'SELECT p.project_key, p.name, w.name AS wiki FROM (SELECT 1) LEFT JOIN projects p ON p.id = ? LEFT JOIN wikis w ON w.id = ?'
      )
      .bind(m.project_id, m.source_wiki_id)
      .first<{ project_key: string | null; name: string | null; wiki: string | null }>(),
    terms ? Promise.resolve(terms) : privacyTerms(db),
  ]);
  const names = extractEntities(m, { projectKey: hints?.project_key, projectName: hints?.name, wikiName: hints?.wiki }, extra)
    // The saved text is already redacted, so a bracketed label marks where a name was taken out.
    .filter((e) => redactText(e.name, checked).state === 'clean' && !/\[[^\]\n]+\]/.test(e.name))
    .map((e) => ({ ...e, norm: entityNorm(e.name) }));
  const project = m.project_id ?? 0;
  const json = JSON.stringify(names);
  const norms = `SELECT json_extract(value, '$.norm') FROM json_each(?)`;
  const named = names.length
    ? [
        db
          .prepare(
            `INSERT OR IGNORE INTO brain_entities (project_id, kind, name, norm)
             SELECT ?, json_extract(value, '$.kind'), json_extract(value, '$.name'), json_extract(value, '$.norm') FROM json_each(?)`
          )
          .bind(m.project_id, json),
        db
          .prepare(
            `INSERT OR IGNORE INTO brain_entity_aliases (norm, entity_id) SELECT norm, id FROM brain_entities WHERE COALESCE(project_id, 0) = ? AND norm IN (${norms})`
          )
          .bind(project, json),
        db
          .prepare(
            `INSERT OR IGNORE INTO brain_entity_mentions (entity_id, memory_id, memory_version, weight)
             SELECT id, ${ref}, ?, 1 FROM brain_entities WHERE COALESCE(project_id, 0) = ? AND norm IN (${norms})`
          )
          .bind(...ids, m.version, project, json),
      ]
    : [];
  const aliases = db
    .prepare(
      `INSERT OR IGNORE INTO brain_entity_mentions (entity_id, memory_id, memory_version, weight)
       SELECT a.entity_id, ${ref}, ?, 0.5 FROM brain_entity_aliases a JOIN brain_entities e ON e.id = a.entity_id
       WHERE COALESCE(e.project_id, 0) = ? AND e.status = 'active' AND length(a.norm) >= 2 AND instr(?, a.norm) > 0 LIMIT 20`
    )
    .bind(...ids, m.version, project, entityNorm(`${m.title}\n${m.body}\n${m.applies_to}`));
  return [clear, ...named, aliases];
}

/**
 * Forgets entities no memory mentions any more, and those whose name the privacy check now changes, for example after
 * a term was added to the words that never leave D1. Their aliases and mentions go with them.
 */
export async function pruneEntities(db: D1Database, terms?: PrivacyTerms) {
  const checked = terms ?? (await privacyTerms(db));
  const { results } = await db.prepare('SELECT id, name FROM brain_entities').all<{ id: number; name: string }>();
  const banned = results.filter((e) => redactText(e.name, checked).state !== 'clean').map((e) => e.id);
  await db.batch([
    db.prepare('DELETE FROM brain_entities WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(banned)),
    db.prepare('DELETE FROM brain_entities WHERE NOT EXISTS (SELECT 1 FROM brain_entity_mentions m WHERE m.entity_id = brain_entities.id)'),
  ]);
}
