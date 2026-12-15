import { json } from '../http.ts';
import { EDITABLE_SPACES } from './access.ts';
import { inputBody, numberParam, visibleDiagram, type DiagramContext } from './api.ts';
import { DiagramError, forbidden, invalid, unavailable } from './errors.ts';
import { applyOnce, priorResult, receipt } from './requests.ts';
import { checkPreviews, editableDiagram, previewIds, requireRevision } from './revisions.ts';
import {
  blobId,
  blobPurpose,
  imageType,
  manifestId,
  manifestValue,
  objectKey,
  readBlob,
  readManifest,
  sha256,
  storeBlob,
  uploadBytes,
  validateBlob,
  validateGrants,
  verifiedBlobId,
  type DiagramManifest,
} from './storage.ts';

export async function uploadBlob(ctx: DiagramContext) {
  const { user, env, id, url, request, key } = ctx;
  const d = await editableDiagram(env.DB, id, user.id);
  const purpose = blobPurpose(url.searchParams.get('purpose'));
  const digest = url.searchParams.get('sha256') ?? '';
  const blob = blobId(purpose, digest);
  const bytes = await uploadBytes(request, purpose);
  if ((await sha256(bytes)) !== digest) return invalid('送信した内容と SHA-256 が一致しません');
  const token = await receipt(user.id, 'diagram.upload', key, [id, blob]);
  const prior = await priorResult<{ blob_id: string }>(env.DB, token);
  if (prior) return json(prior, 201);
  validateBlob(bytes, purpose, d.format);
  // R2 may succeed while D1 fails; the resulting unclaimed object cannot be downloaded.
  await storeBlob(env.STORAGE, id, blob, bytes);
  const record = env.DB.prepare(
    `INSERT INTO diagram_blob_uploads(diagram_id,actor_id,blob_id)
    SELECT id,?,? FROM diagrams WHERE id=? AND archived_at IS NULL AND space_id IN (${EDITABLE_SPACES})
    ON CONFLICT(diagram_id,actor_id,blob_id) DO UPDATE SET created_at=excluded.created_at`
  ).bind(user.id, blob, id, user.id);
  const result = await applyOnce(env.DB, token, [record], { blob_id: blob });
  return json(result, 201);
}

export async function downloadBlob(ctx: DiagramContext) {
  const { env, id, params } = ctx;
  const d = await visibleDiagram(ctx);
  const rev = numberParam(params.rev);
  const blob = params.blob;
  if (!/^b_[spma]_[a-f0-9]{64}$/.test(blob)) return unavailable();
  const preview = blob.startsWith('b_p_');
  if (!preview && !d.canReadSource) return forbidden();
  const included = await env.DB.prepare('SELECT 1 FROM diagram_revision_blobs WHERE diagram_id=? AND rev=? AND blob_id=?')
    .bind(id, rev, blob)
    .first();
  if (!included) return unavailable();
  const bytes = await readBlob(env.STORAGE, id, blob, rev);
  const asset = blob.startsWith('b_a_');
  const manifest = blob.startsWith('b_m_');
  const filetype = manifest ? 'json' : d.format === 'scene' ? 'json' : d.format === 'mermaid' ? 'mmd' : 'drawio';
  const type = preview
    ? 'image/png'
    : asset
      ? imageType(bytes)
      : filetype === 'json'
        ? 'application/json;charset=utf-8'
        : 'application/octet-stream';
  return new Response(bytes, {
    headers: {
      'Content-Type': type,
      'Content-Length': String(bytes.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': preview || asset ? 'inline' : `attachment; filename="diagram-${rev}.${filetype}"`,
    },
  });
}

function pageGeometry(data: DiagramManifest) {
  return JSON.stringify(data.pages.map((p) => [p.pageId, p.name, p.worldBounds, p.elements.map((e) => [e.id, e.bounds])]));
}

export async function setRevisionPreview(ctx: DiagramContext) {
  const { env, id, user, key } = ctx;
  const d = await editableDiagram(env.DB, id, user.id);
  if (d.format !== 'scene') return invalid();
  const body = await inputBody(ctx);
  const rev = numberParam(body.rev);
  const seq = body.through_seq === null ? null : numberParam(body.through_seq, true);
  const manifest = verifiedBlobId(body.manifest_blob, 'manifest');
  const token = await receipt(user.id, 'diagram.preview', key, [id, rev, seq, manifest, body.source_sha256]);
  const prior = await priorResult<{ rev: number }>(env.DB, token);
  if (prior) return json(prior);
  const revision = await requireRevision(env.DB, id, rev);
  if (!revision.preview_pending || revision.room_seq !== seq) throw new DiagramError('この版のプレビューは確定できません', 409, 'CONFLICT');
  if ((seq === null || body.source_sha256 !== undefined) && body.source_sha256 !== revision.sha256) return invalid();
  await validateGrants(env.DB, id, user.id, [manifest]);
  const before = await readManifest(env.STORAGE, revision);
  const next = manifestValue(await readBlob(env.STORAGE, id, manifest));
  if (next.import || pageGeometry(before) !== pageGeometry(next)) return invalid('プレビューのページまたは座標が変更されています');
  await validateGrants(env.DB, id, user.id, previewIds(next.pages));
  const previews = await checkPreviews(env.STORAGE, id, next.pages);
  const newKey = objectKey(id, manifest);
  const update = env.DB.prepare(
    `UPDATE diagram_revisions SET preview_pending=0,manifest_key=?
     WHERE diagram_id=? AND rev=? AND room_seq IS ? AND sha256=? AND manifest_key=? AND preview_pending=1
       AND diagram_id IN (SELECT id FROM diagrams WHERE archived_at IS NULL AND space_id IN (${EDITABLE_SPACES}))`
  ).bind(newKey, id, rev, seq, revision.sha256, revision.manifest_key, user.id);
  const guard = `EXISTS(SELECT 1 FROM diagram_revisions WHERE diagram_id=? AND rev=? AND manifest_key=? AND preview_pending=0)`;
  const remove = env.DB.prepare(`DELETE FROM diagram_revision_blobs WHERE diagram_id=? AND rev=? AND blob_id=? AND ${guard}`).bind(
    id,
    rev,
    manifestId(revision),
    id,
    rev,
    newKey
  );
  const attach = env.DB.prepare(
    `INSERT OR IGNORE INTO diagram_revision_blobs(diagram_id,rev,blob_id)
    SELECT ?,?,value FROM json_each(?) WHERE ${guard}`
  ).bind(id, rev, JSON.stringify([manifest, ...previews]), id, rev, newKey);
  return json(await applyOnce(env.DB, token, [update], { rev }, { after: [remove, attach] }));
}
