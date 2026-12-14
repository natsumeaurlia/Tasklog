import * as v from 'valibot';
import { anchorTargetSchema, containsBounds } from '../../spec/diagrams/anchor.ts';
import { json } from '../http.ts';
import { diagramAccess, diagramInfo, VISIBLE_SPACES } from './access.ts';
import { inputBody, nameField, numberParam, visibleDiagram, type DiagramContext } from './api.ts';
import { DiagramError, forbidden, invalid, unavailable } from './errors.ts';
import { hasDiagramRooms, withRoomPaused } from './realtime.ts';
import { applyOnce, priorResult, receipt } from './requests.ts';
import { attachBlobs, editableDiagram, requireRevision, restoreRevision, saveRevision, wholeAnchor } from './revisions.ts';
import { destination, insertDiagram } from './spaces.ts';
import { blobId, manifestId, objectKey, readBlob, readManifest, sha256, storeBlob } from './storage.ts';

const saveSchema = v.strictObject({
  base_rev: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  epoch: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  title: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.minLength(1),
      v.maxLength(200),
      v.check((s) => !s.includes('\u0000'))
    )
  ),
  source_blob: v.string(),
  manifest_blob: v.string(),
  purpose: v.picklist(['auto', 'manual', 'review', 'import']),
});
export async function save(ctx: DiagramContext) {
  const { env, id, key, user } = ctx;
  const d = await editableDiagram(env.DB, id, user.id);
  const body = v.safeParse(saveSchema, await inputBody(ctx), { abortEarly: true });
  if (!body.success) return invalid('保存する版の指定が正しくありません');
  return json(await saveRevision(env.DB, env.STORAGE, d, user.id, key, body.output), 201);
}

export async function restore(ctx: DiagramContext) {
  const { env, id, key, user } = ctx;
  const d = await editableDiagram(env.DB, id, user.id);
  const body = await inputBody(ctx);
  const base = numberParam(body.base_rev, true);
  const from = numberParam(body.from_rev);
  const result = await restoreRevision(env.DB, env.STORAGE, d, user.id, key, base, from, async (run) => {
    if (!hasDiagramRooms(env)) throw new DiagramError('共同編集の接続を確認してください', 503, 'ROOM_UNAVAILABLE');
    return withRoomPaused(env, id, user.id, d.epoch, run, key);
  });
  return json(result, 201);
}

export async function anchor(ctx: DiagramContext) {
  const { env, id, key, user } = ctx;
  const d = await visibleDiagram(ctx);
  if (!d.canComment) return forbidden();
  const body = await inputBody(ctx);
  const rev = numberParam(body.rev);
  const revision = await requireRevision(env.DB, id, rev);
  const result = v.safeParse(anchorTargetSchema, body.target, { abortEarly: true });
  if (!result.success) return invalid('図の参照先が正しくありません');
  const target = result.output;
  if (target.kind !== 'whole') {
    const manifest = await readManifest(env.STORAGE, revision);
    const page = manifest.pages.find((p) => p.pageId === target.pageId);
    if (
      !page ||
      (target.kind === 'element' && !page.elements.some((e) => e.id === target.elementId)) ||
      (target.kind === 'region' && !containsBounds(page.worldBounds, target.bounds))
    )
      return invalid('図の参照先がこの版にありません');
  }
  const normalized = JSON.stringify(target);
  const anchor_id = target.kind === 'whole' ? 'whole' : `a_${await sha256(normalized)}`;
  const token = await receipt(user.id, 'diagram.anchor', key, [id, rev, normalized]);
  const stmt = env.DB.prepare(
    `INSERT INTO diagram_anchors(diagram_id,id,target_json,created_rev)
    SELECT id,?,?,? FROM diagrams WHERE id=? AND archived_at IS NULL
      AND space_id IN (SELECT id FROM (${VISIBLE_SPACES}) WHERE role<>'viewer')
    ON CONFLICT(diagram_id,id) DO UPDATE SET target_json=excluded.target_json WHERE target_json=excluded.target_json`
  ).bind(anchor_id, normalized, rev, id, user.id);
  return json(await applyOnce(env.DB, token, [stmt], { anchor_id }), 201);
}

export async function copy(ctx: DiagramContext) {
  const { env, id, key, user } = ctx;
  const d = await visibleDiagram(ctx);
  if (!d.canReadSource) return forbidden();
  const body = await inputBody(ctx);
  const rev = numberParam(body.rev);
  const title = nameField(body.title);
  const token = await receipt(user.id, 'diagram.copy', key, [id, rev, title, body.destination_space_id, body.destination_project_id]);
  let result = await priorResult<{ id: string }>(env.DB, token);
  if (!result) {
    const old = await requireRevision(env.DB, id, rev);
    if (old.preview_pending) throw new DiagramError('プレビューが確定してから複製してください', 409, 'PREVIEW_PENDING');
    const space = await destination(ctx, { space_id: body.destination_space_id, project_id: body.destination_project_id });
    const newId = `d_${crypto.randomUUID()}`;
    const rows = await env.DB.prepare('SELECT blob_id FROM diagram_revision_blobs WHERE diagram_id=? AND rev=?')
      .bind(id, rev)
      .all<{ blob_id: string }>();
    const blobs = rows.results.map((row) => row.blob_id);
    const source = blobId('source', old.sha256),
      manifest = manifestId(old);
    if (!blobs.includes(source) || !blobs.includes(manifest)) return invalid();
    // Copy bytes into an independent namespace. No team grants, links, messages
    // or historical anchors accompany a copy into a different audience.
    for (const blob of blobs) {
      const bytes = await readBlob(env.STORAGE, id, blob, rev);
      await storeBlob(env.STORAGE, newId, blob, bytes);
    }
    const create = insertDiagram(env.DB, {
      id: newId,
      space: space.id,
      title,
      format: d.format,
      mode: 'single',
      actor: user.id,
      copyFrom: id,
    });
    const saveCopy = env.DB.prepare(
      `INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose,created_by)
      SELECT id,1,?,?,?,?,?,'import',? FROM diagrams WHERE id=?`
    ).bind(key, token.hash, objectKey(newId, source), objectKey(newId, manifest), old.sha256, user.id, newId);
    result = await applyOnce(
      env.DB,
      token,
      [create, saveCopy, attachBlobs(env.DB, newId, 1, key, token.hash, blobs), wholeAnchor(env.DB, newId, token.hash)],
      {
        id: newId,
      }
    );
  }
  const copied = await diagramAccess(env.DB, result.id, user.id);
  if (!copied) return unavailable();
  return json({ diagram: diagramInfo(copied), rev: 1 }, 201);
}
