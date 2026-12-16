import { diagramRefs } from '../../spec/diagrams/markdown.ts';
import type { Env } from '../types.ts';
import { diagramsEnabled, VISIBLE_SPACES } from './access.ts';

type MentionSource = 'issue' | 'comment' | 'wiki' | 'document';
const SOURCE: Record<MentionSource, { table: string; column: string }> = {
  issue: { table: 'issues', column: 'description' },
  comment: { table: 'issue_comments', column: 'content' },
  wiki: { table: 'wikis', column: 'content' },
  document: { table: 'documents', column: 'content' },
};

/** An index refresh never changes the source or lets a slow writer erase the current version's index. */
export async function refreshDiagramMentions(env: Env, source: MentionSource, id: number, actor: number, origin: string): Promise<void> {
  if (!diagramsEnabled(env) || !Number.isSafeInteger(id) || id <= 0) return;
  try {
    const { table, column } = SOURCE[source];
    const row = await env.DB.prepare(
      `SELECT COALESCE(${column}, '') AS body,
       (SELECT body_hash FROM diagram_mentions WHERE source_type=? AND source_id=? LIMIT 1) AS previous
       FROM ${table} WHERE id=?`
    )
      .bind(source, id, id)
      .first<{ body: string; previous: string | null }>();
    if (!row || (!row.previous && !row.body.includes('/diagrams/'))) return;
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(row.body))), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
    if (digest === row.previous) return;
    const condition = `EXISTS (SELECT 1 FROM ${table} WHERE id=? AND COALESCE(${column}, '')=?)`;
    const stmts = [
      env.DB.prepare(`DELETE FROM diagram_mentions WHERE source_type=? AND source_id=? AND ${condition}`).bind(source, id, id, row.body),
    ];
    const refs = diagramRefs(row.body, origin).slice(0, 80);
    if (refs.length) {
      // The JSON array index preserves the original occurrence, including gaps
      // for references the author cannot see. Check access in the write itself.
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO diagram_mentions
             (source_type,source_id,occurrence,body_hash,diagram_id,anchor_id,pinned_rev,embedded)
           SELECT ?,?,j.key,?,d.id,a.id,r.rev,json_extract(j.value,'$.view')='embed'
           FROM json_each(?) j
           JOIN diagrams d ON d.id=json_extract(j.value,'$.id') AND d.archived_at IS NULL
           JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
           LEFT JOIN diagram_anchors a ON a.diagram_id=d.id AND a.id=json_extract(j.value,'$.anchor_id')
           LEFT JOIN diagram_revisions r ON r.diagram_id=d.id AND r.rev=json_extract(j.value,'$.rev')
           WHERE ${condition}
             AND (json_extract(j.value,'$.anchor_id') IS NULL OR a.id IS NOT NULL)
             AND (json_extract(j.value,'$.rev') IS NULL OR r.rev IS NOT NULL)`
        ).bind(source, id, digest, JSON.stringify(refs), actor, id, row.body)
      );
    }
    await env.DB.batch(stmts);
  } catch (e) {
    // A secondary index failure must not tell a user to replay an already accepted update.
    console.error('図の参照索引を更新できません', e);
  }
}
