import { diagramRefs } from '../../spec/diagrams/markdown.ts';
import type { Env } from '../types.ts';
import { diagramAccess, diagramsEnabled } from './access.ts';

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
    const row = await env.DB.prepare(`SELECT COALESCE(${column}, '') AS body FROM ${table} WHERE id=?`).bind(id).first<{ body: string }>();
    if (!row) return;
    const previous = await env.DB.prepare('SELECT body_hash FROM diagram_mentions WHERE source_type=? AND source_id=? LIMIT 1')
      .bind(source, id)
      .first<{ body_hash: string }>();
    if (!previous && !row.body.includes('/diagrams/')) return;
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(row.body))), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
    if (digest === previous?.body_hash) return;
    const condition = `EXISTS (SELECT 1 FROM ${table} WHERE id=? AND COALESCE(${column}, '')=?)`;
    const stmts = [
      env.DB.prepare(`DELETE FROM diagram_mentions WHERE source_type=? AND source_id=? AND ${condition}`).bind(source, id, id, row.body),
    ];
    const seen = new Map<string, boolean>();
    for (const [i, ref] of diagramRefs(row.body, origin).slice(0, 80).entries()) {
      if (!seen.has(ref.id)) seen.set(ref.id, !!(await diagramAccess(env.DB, ref.id, actor)));
      if (!seen.get(ref.id)) continue;
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO diagram_mentions
          (source_type,source_id,occurrence,body_hash,diagram_id,anchor_id,pinned_rev,embedded)
        SELECT ?,?,?,?,?,?,?,? WHERE ${condition}
          AND EXISTS(SELECT 1 FROM diagrams WHERE id=? AND archived_at IS NULL)
          AND (? IS NULL OR EXISTS(SELECT 1 FROM diagram_anchors WHERE diagram_id=? AND id=?))
          AND (? IS NULL OR EXISTS(SELECT 1 FROM diagram_revisions WHERE diagram_id=? AND rev=?))`
        ).bind(
          source,
          id,
          i,
          digest,
          ref.id,
          ref.anchor_id ?? null,
          ref.rev ?? null,
          ref.view === 'embed' ? 1 : 0,
          id,
          row.body,
          ref.id,
          ref.anchor_id ?? null,
          ref.id,
          ref.anchor_id ?? null,
          ref.rev ?? null,
          ref.id,
          ref.rev ?? null
        )
      );
    }
    await env.DB.batch(stmts);
  } catch (e) {
    // A secondary index failure must not tell a user to replay an already accepted update.
    console.error('図の参照索引を更新できません', e);
  }
}
