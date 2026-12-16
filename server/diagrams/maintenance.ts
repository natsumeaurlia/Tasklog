import { blobId, objectKey, type BlobPurpose } from './storage.ts';

/** Read-only inventory. Repeat reachability checks before any deletion. */
export async function orphanCandidates(db: D1Database, inventory: Pick<R2Object, 'key' | 'uploaded'>[], now = new Date()) {
  if (inventory.length > 1000) throw new RangeError('Inspect one R2 page at a time');
  const threshold = now.getTime() - 86_400_000;
  const entries = inventory.flatMap(({ key, uploaded }) => {
    if (!(uploaded.getTime() < threshold)) return [];
    const crop = /^diagrams\/v1\/(d_[A-Za-z0-9_-]{1,126})\/public-crops\/([0-9a-f]{64})\.png$/.exec(key);
    if (crop) return [{ key, id: crop[1], blob: crop[2], prefix: 'diagrams/v1/' + crop[1] + '/', crop: true }];
    const match = /^diagrams\/v1\/(d_[A-Za-z0-9_-]{1,126})\/(sources|previews|manifests|assets)\/([0-9a-f]{64})(?:\.(?:json|png))?$/.exec(
      key
    );
    if (!match) return [];
    const [, id, directory, hash] = match;
    const purpose = directory.slice(0, -1) as BlobPurpose;
    const blob = blobId(purpose, hash);
    if (objectKey(id, blob) !== key) return [];
    return [{ key, id, blob, prefix: 'diagrams/v1/' + id + '/', crop: false }];
  });
  if (!entries.length) return [];
  const before = new Date(threshold).toISOString().replace('T', ' ').slice(0, 19);
  const rows = await db
    .prepare(
      `SELECT json_extract(o.value,'$.key') AS object_key FROM json_each(?) o
    WHERE NOT EXISTS (SELECT 1 FROM diagram_revision_blobs r WHERE r.diagram_id=json_extract(o.value,'$.id') AND r.blob_id=json_extract(o.value,'$.blob'))
      AND NOT EXISTS (SELECT 1 FROM diagram_blob_uploads u WHERE u.diagram_id=json_extract(o.value,'$.id') AND u.blob_id=json_extract(o.value,'$.blob') )
      AND NOT EXISTS (SELECT 1 FROM diagram_copy_jobs j WHERE j.target_id=json_extract(o.value,'$.id'))
      AND (json_extract(o.value,'$.crop')=0 OR NOT EXISTS (SELECT 1 FROM diagram_public_crops p
        WHERE p.diagram_id=json_extract(o.value,'$.id') AND p.image_sha256=json_extract(o.value,'$.blob')))
      AND NOT EXISTS (SELECT 1 FROM diagram_cleanup c WHERE c.prefix=json_extract(o.value,'$.prefix') AND c.queued_at>=?)`
    )
    .bind(JSON.stringify(entries), before)
    .all<{ object_key: string }>();
  return rows.results.map((row) => row.object_key);
}

export async function inspectDiagramObjects(db: D1Database, storage: R2Bucket, cursor?: string) {
  const page = await storage.list({ prefix: 'diagrams/v1/', limit: 1000, cursor });
  return { candidates: await orphanCandidates(db, page.objects), cursor: page.truncated ? page.cursor : null };
}

/** Keep the last 24 hours and one automatic snapshot per day for the past month.
 * Pins, anchors, discussions, current heads and publication records always win. */
export async function revisionCandidates(db: D1Database, id: string, before = Number.MAX_SAFE_INTEGER) {
  const publishing = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='diagram_public_crops'").first();
  const protectCrops = publishing
    ? 'AND NOT EXISTS (SELECT 1 FROM diagram_public_crops c WHERE c.diagram_id=r.diagram_id AND c.rev=r.rev)'
    : '';
  const rows = await db
    .prepare(
      `SELECT r.rev FROM diagram_revisions r JOIN diagrams d ON d.id=r.diagram_id
    WHERE r.diagram_id=? AND r.rev<? AND r.purpose='auto' AND r.rev<d.head AND r.preview_pending=0
      AND r.created_at<datetime('now','-24 hours')
      AND (r.created_at<datetime('now','-30 days') OR EXISTS(
          SELECT 1 FROM diagram_revisions newer WHERE newer.diagram_id=r.diagram_id AND newer.rev>r.rev AND newer.purpose='auto'
           AND newer.created_at>=date(r.created_at) AND newer.created_at<date(r.created_at,'+1 day')))
      AND NOT EXISTS (SELECT 1 FROM diagram_anchors a WHERE a.diagram_id=r.diagram_id AND a.created_rev=r.rev)
      AND NOT EXISTS (SELECT 1 FROM diagram_mentions m WHERE m.diagram_id=r.diagram_id AND m.pinned_rev=r.rev)
      AND NOT EXISTS (SELECT 1 FROM diagram_threads t WHERE t.diagram_id=r.diagram_id AND t.rev=r.rev)
      AND NOT EXISTS (SELECT 1 FROM diagram_votes v WHERE v.diagram_id=r.diagram_id AND v.rev=r.rev)
      ${protectCrops}
    ORDER BY r.rev DESC LIMIT 100`
    )
    .bind(id, before)
    .all<{ rev: number }>();
  return rows.results.map((row) => row.rev);
}
