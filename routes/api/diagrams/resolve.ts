import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { diagramAccess, diagramsEnabled, editable, VISIBLE_SPACES, type SpaceRole } from '#server/diagrams/access.ts';
import { DiagramError } from '#server/diagrams/errors.ts';
import { previousRoomPreview } from '#server/diagrams/preview-fallback.ts';
import type { Revision } from '#server/diagrams/revisions.ts';
import { blobUrl, readManifest } from '#server/diagrams/storage.ts';
import { parseAnchorTarget, type AnchorTarget } from '../../../spec/diagrams/anchor.ts';

interface ResolveItem {
  id: string;
  anchor_id?: string;
  rev?: number;
}

const unavailable = { state: 'unavailable' } as const;
const idPattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/;

function isItem(item: unknown): item is ResolveItem {
  return (
    typeof item === 'object' &&
    item !== null &&
    'id' in item &&
    typeof item.id === 'string' &&
    idPattern.test(item.id) &&
    (!('anchor_id' in item) || (typeof item.anchor_id === 'string' && idPattern.test(item.anchor_id))) &&
    (!('rev' in item) || (typeof item.rev === 'number' && Number.isSafeInteger(item.rev) && item.rev > 0))
  );
}

// A deep history must not turn a single Markdown render into an unbounded
// R2 scan. A continuation is an older *revision*, never a storage key.
async function lastVisible(
  db: D1Database,
  storage: R2Bucket,
  current: Revision,
  target: AnchorTarget,
  budget: { remaining: number }
): Promise<{ last_seen_rev?: number; more_history_rev?: number }> {
  if (current.rev <= 1 || target.kind === 'whole') return {};
  const limit = Math.min(8, budget.remaining);
  const rows = await db
    .prepare('SELECT * FROM diagram_revisions WHERE diagram_id=? AND rev<? AND manifest_key<>? ORDER BY rev DESC LIMIT ?')
    .bind(current.diagram_id, current.rev, current.manifest_key, limit + 1)
    .all<Revision>();
  const seen = new Set<string>();
  for (const row of rows.results.slice(0, limit)) {
    if (seen.has(row.manifest_key)) continue;
    seen.add(row.manifest_key);
    budget.remaining--;
    try {
      const manifest = await readManifest(storage, row);
      const page = manifest.pages.find((p) => p.pageId === target.pageId);
      if (page && (target.kind !== 'element' || page.elements.some((e) => e.id === target.elementId))) {
        return { last_seen_rev: row.rev };
      }
    } catch (err) {
      if (!(err instanceof DiagramError)) throw err;
      // A missing snapshot makes the exact last appearance unknowable.
      return {};
    }
  }
  const more = rows.results.at(limit);
  return more ? { more_history_rev: more.rev } : {};
}

export const POST = defineHandler(async (c) => {
  const { env, request } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (!diagramsEnabled(env) || user.link) return error('図は利用できません', 404);
  const body: unknown = await request.json().catch(() => null);
  if (
    typeof body !== 'object' ||
    !body ||
    !('items' in body) ||
    !Array.isArray(body.items) ||
    body.items.length > 50 ||
    !body.items.every(isItem)
  ) {
    return error('図は最大50件まで指定できます', 422);
  }
  // Preserve occurrences for API callers but load exact duplicates only once.
  const indices = new Map<string, number>();
  const positions: number[] = [];
  const out: unknown[] = [];
  const budget = { remaining: 16 };
  const items: ResolveItem[] = [];
  for (const { id, rev, anchor_id } of body.items) {
    const key = JSON.stringify([id, rev, anchor_id]);
    const index = indices.get(key);
    positions.push(index ?? items.length);
    if (index !== undefined) continue;
    indices.set(key, items.length);
    items.push({ id, rev, anchor_id });
  }
  if (!items.length) return json({ items: [] });
  // Resolve each occurrence against the same snapshot of membership and heads.
  // Read R2 below only for visible, existing revisions, one manifest at a time.
  const rows = await env.DB.prepare(
    `SELECT j.key AS position,d.title,d.head,s.role,r.*,a.target_json
     FROM json_each(?) j JOIN diagrams d ON d.id=json_extract(j.value,'$.id') AND d.archived_at IS NULL
     JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
     JOIN diagram_revisions r ON r.diagram_id=d.id AND r.rev=COALESCE(json_extract(j.value,'$.rev'),d.head)
     LEFT JOIN diagram_anchors a ON a.diagram_id=d.id AND a.id=json_extract(j.value,'$.anchor_id')
     WHERE json_extract(j.value,'$.anchor_id') IS NULL OR a.id IS NOT NULL`
  )
    .bind(JSON.stringify(items), user.id)
    .all<Revision & { position: number; title: string; head: number; role: SpaceRole; target_json: string | null }>();
  // Group the authorized rows instead of retaining up to fifty decoded
  // manifests at once. The output positions still follow the input order.
  const groups = new Map<string, typeof rows.results>();
  for (const row of rows.results) {
    const group = groups.get(row.manifest_key);
    if (group) group.push(row);
    else groups.set(row.manifest_key, [row]);
  }
  for (const group of groups.values()) {
    let manifest: Awaited<ReturnType<typeof readManifest>>;
    try {
      manifest = await readManifest(env.STORAGE, group[0]);
    } catch (err) {
      console.warn('図の表示データを取得できません', err instanceof Error ? err.name : 'Error');
      continue;
    }
    let fallback: ReturnType<typeof previousRoomPreview> | undefined;
    for (const revision of group) {
      const { position, rev, head, title, role } = revision;
      const item = items[position];
      try {
        const target = revision.target_json === null ? { kind: 'whole' as const } : parseAnchorTarget(JSON.parse(revision.target_json));
        const page = 'pageId' in target ? manifest.pages.find((p) => p.pageId === target.pageId) : manifest.pages.at(0);
        const current = target.kind === 'element' ? page?.elements.find((entry) => entry.id === target.elementId)?.bounds : undefined;
        if (!page || (target.kind === 'element' && !current)) {
          if (target.kind === 'whole') continue;
          const history = await lastVisible(env.DB, env.STORAGE, revision, target, budget);
          const allowed = await diagramAccess(env.DB, item.id, user.id);
          if (allowed) out[position] = { state: 'detached', rev, head, ...history };
          continue;
        }
        if (!item.rev && !page.previewId) fallback ??= previousRoomPreview(env.DB, env.STORAGE, revision);
        const previous = !item.rev && !page.previewId ? await fallback : undefined;
        const prior = previous?.pages.get(page.pageId);
        const display = prior ?? page;
        const imageRev = prior && previous ? previous.rev : rev;
        const focus =
          target.kind === 'region'
            ? target.bounds
            : target.kind === 'element'
              ? prior
                ? prior.elements.find((entry) => entry.id === target.elementId)?.bounds
                : current
              : undefined;
        out[position] = {
          state: 'ok',
          title,
          rev,
          head,
          page_id: page.pageId,
          preview_url: display.previewId ? blobUrl(item.id, imageRev, display.previewId) : null,
          thumbnail_url: display.thumbnailId ? blobUrl(item.id, imageRev, display.thumbnailId) : null,
          preview_revision: prior ? imageRev : undefined,
          preview_pending: !!revision.preview_pending,
          render_preview: revision.preview_pending && revision.room_seq === null && editable(role) ? true : undefined,
          world_bounds: display.worldBounds,
          pixel_width: display.pixelWidth,
          pixel_height: display.pixelHeight,
          focus,
          can_edit: editable(role),
        };
      } catch (err) {
        console.warn('図の参照を取得できません', err instanceof Error ? err.name : 'Error');
      }
    }
  }
  return json({ items: positions.map((index) => out[index] ?? unavailable) }, 200, { 'Cache-Control': 'private, no-store' });
});
