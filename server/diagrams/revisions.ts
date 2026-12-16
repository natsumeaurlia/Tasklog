import { containsBounds, type AnchorTarget } from '../../spec/diagrams/anchor.ts';
import { measurePage } from '../../spec/diagrams/geometry.ts';
import { MAX_SCENE_BYTES, type Scene } from '../../spec/diagrams/scene.ts';
import { fitsThumbnail } from '../../spec/diagrams/thumbnail.ts';
import { nextUpdatedAt } from '../http.ts';
import type { diagramRevisions } from '../schema.ts';
import { diagramAccess, editable, CAN_EDIT_DIAGRAM, VISIBLE_SPACES, type Diagram, type DiagramAccess, type SpaceRole } from './access.ts';
import { validatePngData } from './png-data.ts';
import { revisionBytes, storeBundle, type Bundle } from './bundle.ts';
import { DiagramError, forbidden, invalid, mismatchedRequest, missingObject, tooLarge, unavailable } from './errors.ts';
import {
  blobId,
  manifestId,
  manifestValue,
  objectKey,
  parseManifest,
  pngSize,
  readBlob,
  readManifest,
  sceneAssets,
  sceneValue,
  sha256,
  sourceScene,
  storeBlob,
  validateGrants,
  verifiedBlobId,
  type DiagramManifest,
  type ManifestPage,
} from './storage.ts';

export type Revision = typeof diagramRevisions.$inferSelect;
export type RevisionResult = { rev: number; sha256: string };
export type SaveInput = {
  base_rev: number;
  epoch: number;
  source_blob: string;
  manifest_blob: string;
  title?: string;
  purpose: Exclude<Revision['purpose'], 'restore'>;
};
type RequestIdentity = { diagramId: string; actor: number; requestId: string; hash: string };
type Snapshot = { source: string; manifest: string; attachments: string[]; pending: boolean };
type Commit = RequestIdentity &
  Snapshot & {
    baseRev: number;
    epoch: number;
    mode: Diagram['write_mode'];
    purpose: Revision['purpose'];
    roomSeq?: number;
    expiresAt?: number;
    expectedUpdatedAt?: string;
    title?: string;
  };

export function getRevision(db: D1Database, id: string, rev: number) {
  return db.prepare('SELECT * FROM diagram_revisions WHERE diagram_id=? AND rev=?').bind(id, rev).first<Revision>();
}

export async function requireRevision(db: D1Database, id: string, rev: number) {
  return (await getRevision(db, id, rev)) ?? unavailable();
}

/** A historical anchor remains readable but is not necessarily a valid
 * destination for a new link or issue on the current revision. */
export async function checkRevisionTarget(storage: R2Bucket, revision: Revision, target: AnchorTarget) {
  if (target.kind === 'whole') return;
  const manifest = await readManifest(storage, revision);
  const page = manifest.pages.find((p) => p.pageId === target.pageId);
  if (
    !page ||
    (target.kind === 'element' && !page.elements.some((e) => e.id === target.elementId)) ||
    (target.kind === 'region' && !containsBounds(page.worldBounds, target.bounds))
  )
    invalid('図の参照先がこの版にありません');
}

export function headConflict(d: Diagram): never {
  const { head, epoch, write_mode, updated_at } = d;
  throw new DiagramError('最新版を開くか、下書きを別の図に保存してください', 409, 'CONFLICT', { head, epoch, write_mode, updated_at });
}

type RevisionReceipt = Pick<Revision, 'rev' | 'sha256' | 'request_hash'> & { saved_by: number | null };

function replay(request: RequestIdentity, prior: RevisionReceipt | null): RevisionResult | null {
  if (!prior) return null;
  if (prior.saved_by !== request.actor || prior.request_hash !== request.hash) return mismatchedRequest();
  return { rev: prior.rev, sha256: prior.sha256 };
}

async function priorRevision(db: D1Database, request: RequestIdentity): Promise<RevisionResult | null> {
  const prior = await db
    .prepare('SELECT rev,sha256,created_by AS saved_by,request_hash FROM diagram_revisions WHERE diagram_id=? AND request_id=?')
    .bind(request.diagramId, request.requestId)
    .first<RevisionReceipt>();
  return replay(request, prior);
}

// Read the authorized head and any previous receipt in the same snapshot.
// The conditional batch rechecks access and version after file validation.
export async function saveTarget(db: D1Database, id: string, actor: number, requestId: string) {
  type ReceiptColumns = RevisionReceipt | { rev: null; sha256: null; request_hash: null; saved_by: null };
  const diagram = await db
    .prepare(
      `SELECT d.*,s.role,h.sha256 AS head_sha,r.rev,r.sha256,r.request_hash,r.created_by AS saved_by
     FROM diagrams d JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
     LEFT JOIN diagram_revisions h ON h.diagram_id=d.id AND h.rev=d.head
     LEFT JOIN diagram_revisions r ON r.diagram_id=d.id AND r.request_id=?
     WHERE d.id=? AND d.archived_at IS NULL`
    )
    .bind(actor, requestId, id)
    .first<Diagram & { role: SpaceRole; head_sha: string | null } & ReceiptColumns>();
  if (!diagram) return unavailable();
  if (!editable(diagram.role)) return forbidden();
  return { diagram, actor, requestId };
}

export async function editableDiagram(db: D1Database, id: string, actor: number) {
  const access = await diagramAccess(db, id, actor);
  if (!access) return unavailable();
  if (!access.canEdit) return forbidden();
  return access;
}

export function wholeAnchor(db: D1Database, id: string, hash: string) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO diagram_anchors(diagram_id,id,target_json,created_rev)
   SELECT diagram_id,'whole','{"kind":"whole"}',1 FROM diagram_revisions WHERE diagram_id=? AND rev=1 AND request_hash=?`
    )
    .bind(id, hash);
}

/** Membership is recorded alongside the revision. No prefix listing is needed on read. */
export function attachBlobs(db: D1Database, id: string, rev: number, requestId: string, hash: string, blobs: string[]) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO diagram_revision_blobs(diagram_id,rev,blob_id)
     SELECT r.diagram_id,r.rev,b.value FROM diagram_revisions r,json_each(?) b
     WHERE r.diagram_id=? AND r.rev=? AND r.request_id=? AND r.request_hash=?`
    )
    .bind(JSON.stringify([...new Set(blobs)]), id, rev, requestId, hash);
}

function assertHead(d: Diagram, baseRev: number, epoch: number, mode: Diagram['write_mode']) {
  if (d.head !== baseRev || d.epoch !== epoch || d.write_mode !== mode || d.archived_at) return headConflict(d);
}

/** D1 does not roll back a zero-row UPDATE. Insert conditionally, advance only
 * the exact inserted revision and bind attachment/anchor writes to its identity. */
async function commit(db: D1Database, current: Diagram, input: Commit): Promise<RevisionResult> {
  const { diagramId: id, actor, baseRev, epoch, mode, requestId, hash, source, manifest, purpose, attachments, roomSeq, pending } = input;
  // Callers have checked the request ID. The conditional INSERT checks access and
  // the observed version atomically. Only a lost race needs another receipt lookup.
  assertHead(current, baseRev, epoch, mode);
  if (input.expectedUpdatedAt !== undefined && current.updated_at !== input.expectedUpdatedAt) return headConflict(current);
  const rev = baseRev + 1;
  const sha = source.slice(4);
  const where = `id=? AND head=? AND epoch=? AND write_mode=? AND updated_at=? AND archived_at IS NULL AND ${CAN_EDIT_DIAGRAM}`;
  const scope = [id, baseRev, epoch, mode, current.updated_at, actor];
  const add = db
    .prepare(
      `INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose,preview_pending,room_seq,created_by)
    SELECT id,head+1,?,?,?,?,?,?,?,?,? FROM diagrams WHERE ${where}${input.expiresAt !== undefined ? ' AND unixepoch() < ?' : ''}`
    )
    .bind(
      requestId,
      hash,
      objectKey(id, source),
      objectKey(id, manifest),
      sha,
      purpose,
      pending ? 1 : 0,
      roomSeq ?? null,
      actor,
      ...scope,
      ...(input.expiresAt !== undefined ? [input.expiresAt] : [])
    );
  const move = db
    .prepare(
      `UPDATE diagrams SET head=head+1,epoch=epoch+?,updated_at=?,title=COALESCE(?,title) WHERE ${where}
    AND EXISTS(SELECT 1 FROM diagram_revisions WHERE diagram_id=? AND rev=? AND request_id=? AND request_hash=? AND created_by=?)`
    )
    .bind(
      purpose === 'restore' && mode === 'room' ? 1 : 0,
      nextUpdatedAt(current.updated_at),
      input.title ?? null,
      ...scope,
      id,
      rev,
      requestId,
      hash,
      actor
    );
  const statements = [add, move, attachBlobs(db, id, rev, requestId, hash, [source, manifest, ...attachments])];
  if (rev === 1) statements.push(wholeAnchor(db, id, hash));
  try {
    const [inserted, moved] = await db.batch(statements);
    if (inserted.meta.changes === 1 && moved.meta.changes === 1) return { rev, sha256: sha };
  } catch (err) {
    const duplicate = await priorRevision(db, input);
    if (duplicate) return duplicate;
    throw err;
  }
  const duplicate = await priorRevision(db, input);
  if (duplicate) return duplicate;
  return headConflict(await editableDiagram(db, id, actor));
}

function matchPages(scene: Scene, manifest: DiagramManifest) {
  if (scene.pages.length !== manifest.pages.length) return invalid('ページ数が一致しません');
  for (const [i, page] of scene.pages.entries()) {
    const m = manifest.pages[i];
    if (page.id !== m.pageId || page.name !== m.name) return invalid('ページが一致しません');
    const elements = new Map(m.elements.map((e) => [e.id, e.bounds]));
    for (const { id, bounds } of measurePage(page).elements) {
      const claimed = elements.get(id);
      if (!claimed) return invalid('図形の座標が見つかりません');
      if (bounds.some((value, j) => Math.abs(value - claimed[j]) > 0.01)) return invalid('図形の座標が一致しません');
      const [x, y, w, h] = m.worldBounds;
      const [left, top, width, height] = bounds;
      if (left < x - 0.01 || top < y - 0.01 || left + width > x + w + 0.01 || top + height > y + h + 0.01)
        return invalid('図形がプレビューの範囲外です');
      elements.delete(id);
    }
    if (elements.size) return invalid('原本に存在しない図形が含まれています');
  }
}

/** Both sizes require the same uploader grant and exact revision membership. */
export function previewIds(pages: ManifestPage[]): string[] {
  const ids = new Set<string>();
  for (const page of pages) {
    if (page.previewId) ids.add(page.previewId);
    if (page.thumbnailId) ids.add(page.thumbnailId);
  }
  return [...ids];
}

export async function checkPreviews(storage: R2Bucket, id: string, pages: ManifestPage[], allowPending = false, files?: Bundle) {
  const checked = new Map<string, { width: number; height: number; bytes: number }>();
  async function inspect(blob: string) {
    const prior = checked.get(blob);
    if (prior) return prior;
    const data = await revisionBytes(storage, id, blob, files);
    const result = { ...pngSize(data), bytes: data.length };
    await validatePngData(data, result);
    checked.set(blob, result);
    return result;
  }
  for (const page of pages) {
    const blob = page.previewId;
    if (!blob) {
      if (allowPending && !page.thumbnailId) continue;
      return invalid('ページのプレビューが必要です');
    }
    const size = await inspect(blob);
    if (size.width !== page.pixelWidth || size.height !== page.pixelHeight) return invalid('プレビュー画像の寸法が一致しません');
    if (page.thumbnailId) {
      const { width, height, bytes } = await inspect(page.thumbnailId);
      // Allow one raster pixel of rounding when scaling the original aspect ratio.
      const distortion = Math.abs(width * size.height - height * size.width);
      if (
        !fitsThumbnail(width, height, bytes) ||
        width > size.width ||
        height > size.height ||
        distortion > Math.max(size.width, size.height)
      )
        return invalid('縮小画像の寸法・容量または縦横比が正しくありません');
    }
  }
  return [...checked.keys()];
}

async function checkAssets(storage: R2Bucket, id: string, assets: string[]) {
  for (let i = 0; i < assets.length; i += 4) {
    const heads = await Promise.all(
      assets.slice(i, i + 4).map((blob) =>
        storage.head(objectKey(id, blob)).catch((e: unknown) => {
          console.error('図の素材の存在を確認できません', e);
          throw new DiagramError('図の素材の保存先に接続できません。再試行してください。', 503, 'DIAGRAM_STORAGE_UNAVAILABLE');
        })
      )
    );
    if (heads.some((head) => !head)) return missingObject();
  }
}

async function validateSnapshot(
  db: D1Database,
  storage: R2Bucket,
  d: Diagram,
  actor: number,
  source: string,
  manifest: string,
  revision?: Revision,
  files?: Bundle
): Promise<Snapshot> {
  const id = d.id;
  if (!files) await validateGrants(db, id, actor, [source, manifest]);
  const scene = await sourceScene(await revisionBytes(storage, id, source, files, revision?.rev), d.format);
  const data = revision ? await readManifest(storage, revision) : manifestValue(await revisionBytes(storage, id, manifest, files));
  if (data.import && (data.import.sha256 !== source.slice(4) || data.import.format !== d.format))
    return invalid('取り込み元の情報が一致しません');
  if (scene) matchPages(scene, data);
  const assets = scene ? sceneAssets(scene) : [];
  const previews = previewIds(data.pages);
  const attachments = [...new Set([...assets, ...previews])];
  await validateGrants(db, id, actor, files ? assets : attachments);
  await checkPreviews(storage, id, data.pages, !!revision?.preview_pending, files);
  await checkAssets(storage, id, assets);
  if (files) await storeBundle(storage, id, files, [source, manifest, ...previews]);
  return { source, manifest, attachments, pending: !!revision?.preview_pending };
}

/** Never replace a missing or unsupported scene with an empty default. */
async function verifyHead(storage: R2Bucket, d: Diagram & { head_sha: string | null }) {
  if (!d.head) return;
  if (!d.head_sha) return unavailable();
  const bytes = await readBlob(storage, d.id, blobId('source', d.head_sha), d.head);
  if (d.format === 'scene') await sourceScene(bytes, d.format);
}

export async function saveRevision(
  db: D1Database,
  storage: R2Bucket,
  { diagram: d, actor, requestId }: Awaited<ReturnType<typeof saveTarget>>,
  input: SaveInput,
  files?: Bundle
) {
  const { base_rev: baseRev, epoch, purpose } = input;
  const source = verifiedBlobId(input.source_blob, 'source');
  const manifest = verifiedBlobId(input.manifest_blob, 'manifest');
  const hash = await sha256(JSON.stringify(['save', d.id, actor, baseRev, epoch, purpose, source, manifest, input.title]));
  const request = { diagramId: d.id, actor, requestId, hash };
  const prior = replay(request, d.rev === null ? null : d);
  if (prior) return prior;
  assertHead(d, baseRev, epoch, 'single');
  await verifyHead(storage, d);
  const snapshot = await validateSnapshot(db, storage, d, actor, source, manifest, undefined, files);
  return commit(db, d, { ...request, ...snapshot, baseRev, epoch, mode: 'single', purpose, title: input.title });
}

type Pause = (
  run: (checkpoint: { rev: number; throughSeq: number; expiresAt?: number }) => Promise<RevisionResult>
) => Promise<RevisionResult>;

export async function restoreRevision(
  db: D1Database,
  storage: R2Bucket,
  d: DiagramAccess,
  actor: number,
  requestId: string,
  base: number,
  from: number,
  pause: Pause,
  expectedEpoch?: number
) {
  if (!d.canEdit) return forbidden();
  const hash = await sha256(JSON.stringify(['restore', d.id, actor, base, from, expectedEpoch]));
  const request = { diagramId: d.id, actor, requestId, hash };
  const prior = await priorRevision(db, request);
  if (prior) return prior;
  if (base !== d.head || (expectedEpoch !== undefined && expectedEpoch !== d.epoch)) return headConflict(d);
  const old = await requireRevision(db, d.id, from);
  if (d.write_mode === 'single' && old.preview_pending) {
    throw new DiagramError('未確定プレビューの版は単独編集では復元できません', 409, 'CONFLICT');
  }
  const snapshot = await validateSnapshot(db, storage, d, actor, blobId('source', old.sha256), manifestId(old), old);
  // Pausing a room can publish a checkpoint and advance the head.
  const run = async ({ rev, expiresAt }: { rev: number; expiresAt?: number }) =>
    commit(db, d.write_mode === 'room' ? await editableDiagram(db, d.id, actor) : d, {
      ...request,
      ...snapshot,
      epoch: d.epoch,
      mode: d.write_mode,
      baseRev: rev,
      expiresAt,
      purpose: 'restore',
      roomSeq: d.write_mode === 'room' ? 0 : undefined,
    });
  return d.write_mode === 'room' ? pause(run) : run({ rev: base });
}

export async function revisionScene(db: D1Database, storage: R2Bucket, diagramId: string, head: number): Promise<Scene> {
  if (head === 0) return { schema: 1, pages: [{ id: `p_${diagramId.slice(2)}`, name: 'ページ 1', elements: [] }] };
  const revision = await requireRevision(db, diagramId, head);
  const scene = await sourceScene(await readBlob(storage, diagramId, blobId('source', revision.sha256), head), 'scene');
  return scene ?? invalid();
}

function pendingManifest(scene: Scene): DiagramManifest {
  return parseManifest(
    {
      schema: 1,
      pages: scene.pages.map((page) => {
        const { worldBounds, elements } = measurePage(page);
        const scale = Math.min(1, 2048 / Math.max(worldBounds[2], worldBounds[3]));
        return {
          pageId: page.id,
          name: page.name,
          worldBounds,
          previewId: null,
          pixelWidth: Math.ceil(worldBounds[2] * scale),
          pixelHeight: Math.ceil(worldBounds[3] * scale),
          elements,
        };
      }),
    },
    true
  );
}

function pendingBytes(scene: Scene) {
  const bytes = new TextEncoder().encode(JSON.stringify(pendingManifest(scene)));
  if (bytes.length > MAX_SCENE_BYTES) return tooLarge();
  return bytes;
}

/** Avoid geometry work on each small edit. Each entry has a bounded ASCII id and four JSON numbers. */
export function checkRoomManifestSize(scene: Scene) {
  let bound = 64;
  for (const page of scene.pages) bound += 1024 + 6 * page.name.length + 320 * page.elements.length;
  if (bound > MAX_SCENE_BYTES) pendingBytes(scene);
}

/** The browser renders PNGs later, against the exact stored scene and its geometry. */
export async function storePendingScene(
  db: D1Database,
  storage: R2Bucket,
  id: string,
  actor: number,
  scene: Scene,
  checkpoint?: { bytes: Uint8Array; source: string }
): Promise<Snapshot> {
  const bytes = checkpoint?.bytes ?? new TextEncoder().encode(JSON.stringify(scene));
  if (bytes.length > MAX_SCENE_BYTES) return tooLarge();
  const source = checkpoint?.source ?? blobId('source', await sha256(bytes));
  const attachments = sceneAssets(scene);
  await validateGrants(db, id, actor, attachments, !!checkpoint);
  await checkAssets(storage, id, attachments);
  const data = pendingBytes(scene);
  const manifest = blobId('manifest', await sha256(data));
  await Promise.all([storeBlob(storage, id, source, bytes), storeBlob(storage, id, manifest, data)]);
  return { source, manifest, attachments, pending: true };
}

export async function editScene(
  db: D1Database,
  storage: R2Bucket,
  d: DiagramAccess,
  actor: number,
  key: string,
  input: { baseRev: number; epoch: number; expectedUpdatedAt: string; title?: string; hash: string },
  change: (scene: Scene) => void
) {
  if (!d.canEdit || !d.canReadSource) return forbidden();
  const request = { diagramId: d.id, actor, requestId: 'compose:' + key, hash: input.hash };
  const prior = await priorRevision(db, request);
  if (prior) return prior;
  if (d.format !== 'scene' || d.write_mode !== 'single') return invalid('単独編集の作図データだけを更新できます');
  assertHead(d, input.baseRev, input.epoch, 'single');
  if (d.updated_at !== input.expectedUpdatedAt) return headConflict(d);
  const scene = await revisionScene(db, storage, d.id, d.head);
  change(scene);
  const snapshot = await storePendingScene(db, storage, d.id, actor, sceneValue(scene));
  return commit(db, d, { ...request, ...input, ...snapshot, mode: 'single', purpose: 'manual' });
}

type CheckpointInput = {
  diagramId: string;
  actor: number;
  epoch: number;
  baseRev: number;
  throughSeq: number;
  requestId: string;
  scene: Scene;
  purpose: 'auto' | 'manual';
};

export async function commitRoomCheckpoint(db: D1Database, storage: R2Bucket, input: CheckpointInput): Promise<RevisionResult> {
  const { diagramId: id, actor, epoch, baseRev, throughSeq, purpose } = input;
  const scene = sceneValue(input.scene);
  const bytes = new TextEncoder().encode(JSON.stringify(scene));
  const source = blobId('source', await sha256(bytes));
  const hash = await sha256(JSON.stringify(['checkpoint', id, actor, baseRev, epoch, throughSeq, purpose, source]));
  const request = { diagramId: id, actor, hash, requestId: `room:${input.requestId}` };
  // Internal recovery may find an already committed checkpoint after a crash.
  // It returns only the original receipt. A new write always rechecks access.
  const prior = await priorRevision(db, request);
  if (prior) return prior;
  const d = await editableDiagram(db, id, actor);
  assertHead(d, baseRev, epoch, 'room');
  if (d.format !== 'scene' || !Number.isSafeInteger(throughSeq) || throughSeq < 0) return invalid();
  const snapshot = await storePendingScene(db, storage, id, actor, scene, { bytes, source });
  return commit(db, d, {
    ...request,
    ...snapshot,
    baseRev,
    epoch,
    mode: 'room',
    purpose,
    roomSeq: throughSeq,
  });
}
