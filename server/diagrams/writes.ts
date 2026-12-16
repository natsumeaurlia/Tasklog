import * as v from 'valibot';
import { anchorTargetSchema, containsBounds } from '../../spec/diagrams/anchor.ts';
import { json } from '../http.ts';
import { DIAGRAM_ISSUE_SCOPE, diagramAccess, diagramInfo, spacePermission } from './access.ts';
import { inputBody, nameField, numberParam, visibleDiagram, type DiagramContext } from './api.ts';
import { revisionInput } from './bundle.ts';
import { DiagramError, forbidden, invalid, unavailable } from './errors.ts';
import { hasDiagramRooms, withRoomPaused } from './realtime.ts';
import { applyOnce, commitOnce, priorResult, receipt } from './requests.ts';
import {
  attachBlobs,
  editableDiagram,
  headConflict,
  requireRevision,
  restoreRevision,
  saveRevision,
  saveTarget,
  wholeAnchor,
} from './revisions.ts';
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
      v.check((s) => Array.from(s).length <= 200 && !s.includes('\u0000'))
    )
  ),
  source_blob: v.string(),
  manifest_blob: v.string(),
  purpose: v.picklist(['auto', 'manual', 'review', 'import']),
});
export async function save(ctx: DiagramContext) {
  const { env, id, key, user } = ctx;
  const target = await saveTarget(env.DB, id, user.id, key);
  const { body: input, files } = await revisionInput(ctx);
  const body = v.safeParse(saveSchema, input, { abortEarly: true });
  if (!body.success) return invalid('保存する版の指定が正しくありません');
  return json(await saveRevision(env.DB, env.STORAGE, target, body.output, files), 201);
}

export async function restore(ctx: DiagramContext) {
  const { env, id, key, user } = ctx;
  const d = await editableDiagram(env.DB, id, user.id);
  const body = await inputBody(ctx);
  const base = numberParam(body.base_rev, true);
  const from = numberParam(body.from_rev);
  const result = await restoreRevision(
    env.DB,
    env.STORAGE,
    d,
    user.id,
    key,
    base,
    from,
    async (run) => {
      if (!hasDiagramRooms(env)) throw new DiagramError('共同編集の接続を確認してください', 503, 'ROOM_UNAVAILABLE');
      return withRoomPaused(env, id, user.id, d.epoch, run, key, { head: base });
    },
    body.epoch === undefined ? undefined : numberParam(body.epoch)
  );
  return json(result, 201);
}

async function checkedTarget({ env, id }: DiagramContext, rev: number, value: unknown) {
  const revision = await requireRevision(env.DB, id, rev);
  const result = v.safeParse(anchorTargetSchema, value, { abortEarly: true });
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
  return target;
}

export async function anchor(ctx: DiagramContext) {
  const { env, id, key, user } = ctx;
  const d = await visibleDiagram(ctx);
  if (!d.canComment) return forbidden();
  const body = await inputBody(ctx);
  const rev = numberParam(body.rev);
  const target = await checkedTarget(ctx, rev, body.target);
  const normalized = JSON.stringify(target);
  const anchor_id = target.kind === 'whole' ? 'whole' : `a_${await sha256(normalized)}`;
  const token = await receipt(user.id, 'diagram.anchor', key, [id, rev, normalized]);
  const stmt = env.DB.prepare(
    `INSERT INTO diagram_anchors(diagram_id,id,target_json,created_rev)
    SELECT id,?,?,? FROM diagrams WHERE id=? AND archived_at IS NULL
      AND ${spacePermission('comment', 'diagrams.space_id')}
    ON CONFLICT(diagram_id,id) DO UPDATE SET created_rev=min(created_rev,excluded.created_rev)
      WHERE target_json=excluded.target_json`
  ).bind(anchor_id, normalized, rev, id, user.id);
  return json(await applyOnce(env.DB, token, [stmt], { anchor_id }), 201);
}

const positionId = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const moveSchema = v.strictObject({
  from_anchor_id: positionId,
  anchor_id: positionId,
  rev: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  epoch: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});

export async function reassignLink(ctx: DiagramContext) {
  const { env, id, user, key, params } = ctx;
  const d = await editableDiagram(env.DB, id, user.id);
  const input = v.safeParse(moveSchema, await inputBody(ctx));
  if (!input.success) return invalid('変更前と変更後の位置、図の版を確認してください');
  const { from_anchor_id: from, anchor_id: to, rev, epoch } = input.output;
  const link = await env.DB.prepare(
    `SELECT l.issue_id,l.role FROM diagram_issue_links l JOIN issues i ON i.id=l.issue_id
     JOIN (${DIAGRAM_ISSUE_SCOPE}) scope ON scope.diagram_id=l.diagram_id AND scope.project_id=i.project_id
     WHERE l.diagram_id=? AND l.id=? AND scope.role IN ('owner','editor')`
  )
    .bind(user.id, user.id, id, params.link)
    .first<{ issue_id: number; role: string }>();
  if (!link) return unavailable();
  const token = await receipt(user.id, 'diagram.reassign', key, [id, params.link, from, to, rev, epoch]);
  const result = { link: { id: params.link, anchor_id: to } };
  const prior = await priorResult<typeof result>(env.DB, token);
  if (prior) return json(prior);
  if (rev !== d.head || epoch !== d.epoch) return headConflict(d);
  if (from === to) return invalid('別の位置を選択してください');
  const anchor = await env.DB.prepare('SELECT target_json FROM diagram_anchors WHERE diagram_id=? AND id=? AND created_rev<=?')
    .bind(id, to, rev)
    .first<{ target_json: string }>();
  if (!anchor) return unavailable();
  // A saved destination can itself be detached. Validate against the reviewed head.
  await checkedTarget(ctx, rev, JSON.parse(anchor.target_json));
  // Compare-and-swap one explicit link. IGNORE turns a uniqueness race into a
  // zero-change conflict, never a replacement/deletion of the competing link.
  const move = env.DB.prepare(
    `UPDATE OR IGNORE diagram_issue_links SET anchor_id=?
     WHERE diagram_id=? AND id=? AND anchor_id=? AND issue_id=? AND role=?
       AND EXISTS (SELECT 1 FROM (${DIAGRAM_ISSUE_SCOPE}) scope JOIN issues i ON i.project_id=scope.project_id
         JOIN diagram_anchors a ON a.diagram_id=scope.diagram_id AND a.id=? AND a.target_json=? AND a.created_rev<=scope.head
         WHERE scope.diagram_id=? AND scope.head=? AND scope.epoch=?
           AND scope.role IN ('owner','editor') AND i.id=?)`
  ).bind(to, id, params.link, from, link.issue_id, link.role, user.id, user.id, to, anchor.target_json, id, rev, epoch, link.issue_id);
  return json(await commitOnce(env.DB, token, [move], result));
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
    result = await commitOnce(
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
