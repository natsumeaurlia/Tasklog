import { diagramRefs } from '../../spec/diagrams/markdown.ts';
import type { Env } from '../types.ts';
import { diagramsEnabled, VISIBLE_SPACES } from './access.ts';
import { sha256 } from './storage.ts';

export const MAX_DIAGRAM_REFERENCES = 80;

type MentionSource = 'issue' | 'comment' | 'wiki' | 'document';
const SOURCE: Record<MentionSource, { table: string; column: string }> = {
  issue: { table: 'issues', column: 'description' },
  comment: { table: 'issue_comments', column: 'content' },
  wiki: { table: 'wikis', column: 'content' },
  document: { table: 'documents', column: 'content' },
};

/** Index the caller's own committed text. A newer edit invalidates old rows in
 * its source transaction and makes both statements here no-ops. */
export async function refreshDiagramMentions(
  env: Env,
  source: MentionSource,
  id: number,
  actor: number,
  origin: string,
  body: string
): Promise<void> {
  if (!diagramsEnabled(env) || !Number.isSafeInteger(id) || id <= 0 || !body.includes('/diagrams/')) return;
  try {
    const { table, column } = SOURCE[source];
    const digest = await sha256(body);
    const condition = `EXISTS (SELECT 1 FROM ${table} WHERE id=? AND COALESCE(${column}, '')=?)`;
    const counts = new Map<string, number>();
    const refs = diagramRefs(body, origin)
      .slice(0, MAX_DIAGRAM_REFERENCES)
      .map((ref) => {
        const key = JSON.stringify(ref);
        const occurrence = (counts.get(key) ?? 0) + 1;
        counts.set(key, occurrence);
        return { ...ref, occurrence };
      });
    // Retain only the number of identical references previously verified.
    // New occurrences must be visible to this editor at the time of writing.
    const stmts: D1PreparedStatement[] = [];
    if (refs.length)
      stmts.push(
        env.DB.prepare(
          `WITH prior AS MATERIALIZED (
         SELECT diagram_id,anchor_id,pinned_rev,embedded,COUNT(*) AS total FROM diagram_mentions
         WHERE source_type=? AND source_id=? GROUP BY diagram_id,anchor_id,pinned_rev,embedded
       )
       INSERT OR REPLACE INTO diagram_mentions
         (source_type,source_id,occurrence,body_hash,diagram_id,anchor_id,pinned_rev,embedded)
       SELECT ?,?,j.key,?,d.id,a.id,r.rev,json_extract(j.value,'$.view')='embed'
       FROM json_each(?) j
       JOIN diagrams d ON d.id=json_extract(j.value,'$.id') AND d.archived_at IS NULL
       LEFT JOIN diagram_anchors a ON a.diagram_id=d.id AND a.id=json_extract(j.value,'$.anchor_id')
       LEFT JOIN diagram_revisions r ON r.diagram_id=d.id AND r.rev=json_extract(j.value,'$.rev')
       LEFT JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
       LEFT JOIN prior ON prior.diagram_id=d.id AND prior.anchor_id IS a.id AND prior.pinned_rev IS r.rev
         AND prior.embedded=(json_extract(j.value,'$.view')='embed')
       WHERE ${condition}
         AND (s.id IS NOT NULL OR prior.total>=json_extract(j.value,'$.occurrence'))
         AND (json_extract(j.value,'$.anchor_id') IS NULL OR a.id IS NOT NULL)
         AND (json_extract(j.value,'$.rev') IS NULL OR r.rev IS NOT NULL)`
        ).bind(source, id, source, id, digest, JSON.stringify(refs), actor, id, body)
      );
    stmts.push(
      env.DB.prepare(`DELETE FROM diagram_mentions WHERE source_type=? AND source_id=? AND body_hash<>? AND ${condition}`).bind(
        source,
        id,
        digest,
        id,
        body
      )
    );
    await env.DB.batch(stmts);
  } catch (err) {
    // A secondary index failure must not ask for a replay of an accepted edit.
    console.error('図の参照索引を更新できません', err instanceof Error ? err.name : 'Error');
  }
}
