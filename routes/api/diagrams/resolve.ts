import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { diagramAccess, diagramsEnabled } from '#server/diagrams/access.ts';
import { DiagramError } from '#server/diagrams/errors.ts';
import { previousRoomPreview } from '#server/diagrams/preview-fallback.ts';
import { getRevision, type Revision } from '#server/diagrams/revisions.ts';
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
  // Avoid an unbounded burst of D1/R2 subrequests on a dense issue.
  for (const item of body.items) {
    const key = JSON.stringify([item.id, item.rev, item.anchor_id]);
    const index = indices.get(key);
    positions.push(index ?? out.length);
    if (index !== undefined) continue;
    indices.set(key, out.length);
    const access = await diagramAccess(env.DB, item.id, user.id);
    if (!access || access.archived_at) {
      out.push(unavailable);
      continue;
    }
    const rev = item.rev ?? access.head;
    const revision = rev > 0 ? await getRevision(env.DB, item.id, rev) : null;
    if (!revision) {
      out.push(unavailable);
      continue;
    }
    const manifest = await readManifest(env.STORAGE, revision);
    let page = manifest.pages.at(0);
    let focus;
    if (item.anchor_id) {
      const anchor = await env.DB.prepare('SELECT target_json FROM diagram_anchors WHERE diagram_id=? AND id=?')
        .bind(item.id, item.anchor_id)
        .first<{ target_json: string }>();
      if (!anchor) {
        out.push(unavailable);
        continue;
      }
      const target = parseAnchorTarget(JSON.parse(anchor.target_json));
      if ('pageId' in target) page = manifest.pages.find((p) => p.pageId === target.pageId);
      if (target.kind === 'region') focus = target.bounds;
      if (target.kind === 'element') focus = page?.elements.find((entry) => entry.id === target.elementId)?.bounds;
      if (!page || (target.kind === 'element' && !focus)) {
        const history = await lastVisible(env.DB, env.STORAGE, revision, target, budget);
        const allowed = await diagramAccess(env.DB, item.id, user.id);
        out.push(allowed ? { state: 'detached', rev, head: access.head, ...history } : unavailable);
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
      title: access.title,
      rev,
      head: access.head,
      page_id: page.pageId,
      preview_url: page.previewId ? blobUrl(item.id, rev, page.previewId) : (previousUrl ?? null),
      thumbnail_url: page.thumbnailId ? blobUrl(item.id, rev, page.thumbnailId) : (previous?.thumbnails.get(page.pageId) ?? null),
      preview_revision: previousUrl ? previous?.rev : undefined,
      preview_pending: !!revision.preview_pending,
      render_preview: revision.preview_pending && revision.room_seq === null && access.canEdit ? true : undefined,
      world_bounds: page.worldBounds,
      pixel_width: page.pixelWidth,
      pixel_height: page.pixelHeight,
      focus,
      can_edit: access.canEdit,
    });
  }
  return json({ items: positions.map((index) => out[index]) }, 200, { 'Cache-Control': 'private, no-store' });
});
