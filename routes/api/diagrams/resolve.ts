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
  const revisions = new Map(rows.results.map((row) => [row.position, row]));
  let last: { key: string; manifest: Awaited<ReturnType<typeof readManifest>> } | undefined;
  for (const [index, item] of items.entries()) {
    const revision = revisions.get(index);
    if (!revision) {
      out.push(unavailable);
      continue;
    }
    const { rev, head, title, role } = revision;
    if (last?.key !== revision.manifest_key) {
      last = { key: revision.manifest_key, manifest: await readManifest(env.STORAGE, revision) };
    }
    const { manifest } = last;
    let page = manifest.pages.at(0);
    let focus;
    if (revision.target_json !== null) {
      const target = parseAnchorTarget(JSON.parse(revision.target_json));
      if ('pageId' in target) page = manifest.pages.find((p) => p.pageId === target.pageId);
      if (target.kind === 'region') focus = target.bounds;
      if (target.kind === 'element') focus = page?.elements.find((entry) => entry.id === target.elementId)?.bounds;
      if (!page || (target.kind === 'element' && !focus)) {
        const history = await lastVisible(env.DB, env.STORAGE, revision, target, budget);
        const allowed = await diagramAccess(env.DB, item.id, user.id);
        out.push(allowed ? { state: 'detached', rev, head, ...history } : unavailable);
        continue;
      }
    }
    if (!page) {
      out.push(unavailable);
      continue;
    }
    const previous = !item.rev ? await previousRoomPreview(env.DB, env.STORAGE, revision) : undefined;
    const previousUrl = previous?.urls.get(page.pageId);
    out.push({
      state: 'ok',
      title,
      rev,
      head,
      page_id: page.pageId,
      preview_url: page.previewId ? blobUrl(item.id, rev, page.previewId) : (previousUrl ?? null),
      thumbnail_url: page.thumbnailId ? blobUrl(item.id, rev, page.thumbnailId) : (previous?.thumbnails.get(page.pageId) ?? null),
      preview_revision: previousUrl ? previous?.rev : undefined,
      preview_pending: !!revision.preview_pending,
      render_preview: revision.preview_pending && revision.room_seq === null && editable(role) ? true : undefined,
      world_bounds: page.worldBounds,
      pixel_width: page.pixelWidth,
      pixel_height: page.pixelHeight,
      focus,
      can_edit: editable(role),
    });
  }
  return json({ items: positions.map((index) => out[index]) }, 200, { 'Cache-Control': 'private, no-store' });
});
