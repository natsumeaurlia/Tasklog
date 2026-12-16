import { json } from '../http.ts';
import { CAN_EDIT_DIAGRAM, editable, VISIBLE_SPACES, type Diagram, type SpaceRole } from './access.ts';
import { numberParam, type DiagramContext } from './api.ts';
import { revisionBytes, revisionInput, storeBundle } from './bundle.ts';
import { DiagramError, forbidden, invalid, unavailable } from './errors.ts';
import { commitOnce, priorResult, receipt } from './requests.ts';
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
    SELECT id,?,? FROM diagrams WHERE id=? AND archived_at IS NULL AND ${CAN_EDIT_DIAGRAM}
    ON CONFLICT(diagram_id,actor_id,blob_id) DO UPDATE SET created_at=excluded.created_at`
  ).bind(user.id, blob, id, user.id);
  const result = await commitOnce(env.DB, token, [record], { blob_id: blob });
  return json(result, 201);
}

export async function downloadBlob(ctx: DiagramContext) {
  const { env, id, params } = ctx;
  const rev = numberParam(params.rev);
  const blob = params.blob;
  if (!/^b_[spma]_[a-f0-9]{64}$/.test(blob)) return unavailable();
  const preview = blob.startsWith('b_p_');
  const d = await env.DB.prepare(
    `SELECT d.format,s.role,EXISTS(SELECT 1 FROM diagram_revision_blobs b
        WHERE b.diagram_id=d.id AND b.rev=? AND b.blob_id=?) AS included
     FROM diagrams d JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id WHERE d.id=? AND d.archived_at IS NULL`
  )
    .bind(rev, blob, ctx.user.id, id)
    .first<{ format: Diagram['format']; role: SpaceRole; included: number }>();
  if (!d) return unavailable();
  if (!preview && !editable(d.role)) return forbidden();
  if (!d.included) return unavailable();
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
  const { body, files } = await revisionInput(ctx);
  const rev = numberParam(body.rev);
  const seq = body.through_seq === null ? null : numberParam(body.through_seq, true);
  const manifest = verifiedBlobId(body.manifest_blob, 'manifest');
  const token = await receipt(user.id, 'diagram.preview', key, [id, rev, seq, manifest, body.source_sha256]);
  const prior = await priorResult<{ rev: number }>(env.DB, token);
  if (prior) return json(prior);
  const revision = await requireRevision(env.DB, id, rev);
  if (!revision.preview_pending || revision.room_seq !== seq) throw new DiagramError('この版のプレビューは確定できません', 409, 'CONFLICT');
  if ((seq === null || body.source_sha256 !== undefined) && body.source_sha256 !== revision.sha256) return invalid();
  if (!files) await validateGrants(env.DB, id, user.id, [manifest]);
  const before = await readManifest(env.STORAGE, revision);
  const next = manifestValue(await revisionBytes(env.STORAGE, id, manifest, files));
  if (next.import || pageGeometry(before) !== pageGeometry(next)) return invalid('プレビューのページまたは座標が変更されています');
  if (!files) await validateGrants(env.DB, id, user.id, previewIds(next.pages));
  const previews = await checkPreviews(env.STORAGE, id, next.pages, false, files);
  if (files) await storeBundle(env.STORAGE, id, files, [manifest, ...previews]);
  const newKey = objectKey(id, manifest);
  const update = env.DB.prepare(
    `UPDATE diagram_revisions SET preview_pending=0,manifest_key=?
     WHERE diagram_id=? AND rev=? AND room_seq IS ? AND sha256=? AND manifest_key=? AND preview_pending=1
       AND EXISTS(SELECT 1 FROM diagrams WHERE id=diagram_revisions.diagram_id AND archived_at IS NULL AND ${CAN_EDIT_DIAGRAM})`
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
  return json(await commitOnce(env.DB, token, [update], { rev }, { after: [remove, attach] }));
}
