import * as v from 'valibot';
import { error, json } from '../http.ts';
import { clientRateKey, consumeRateLimit, isRateLimited, rateLimitError } from '../rate-limit.ts';
import type { Env } from '../types.ts';
import { diagramsEnabled, spacePermission } from './access.ts';
import { inputBody, visibleDiagram, type DiagramContext } from './api.ts';
import { DiagramError, forbidden, invalid, unavailable } from './errors.ts';
import { cropPng, MAX_CROP_BYTES } from './png-crop.ts';
import type { diagramPublicCrops } from './public-crop-schema.ts';
import { applyOnce, commitOnce, priorResult, receipt } from './requests.ts';
import { requireRevision } from './revisions.ts';
import { readBlob, readManifest, sha256 } from './storage.ts';

const positive = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const coordinate = v.pipe(v.number(), v.finite(), v.minValue(-100_000_000), v.maxValue(100_000_000));
const extent = v.pipe(coordinate, v.gtValue(0));
const cropSchema = v.strictObject({
  rev: positive,
  page_id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  region: v.strictTuple([coordinate, coordinate, extent, extent]),
  share: v.strictObject({
    kind: v.picklist(['issue', 'project']),
    id: positive,
    generation: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
  }),
  confirmed: v.literal(true),
});

type CropRow = typeof diagramPublicCrops.$inferSelect;
type Publication = Pick<CropRow, 'id' | 'width' | 'height'>;
type Audience = { kind: 'issue'; tokenHash: string } | { kind: 'project'; id: number; projectId: number };
type Link = { token_hash: string; password_hash: string | null; issue_id: number | null };
const generation = (link: Link) => sha256(JSON.stringify([link.token_hash, link.password_hash, link.issue_id]));
const CROP_ID = /^c_[a-f0-9-]{36}$/;

function privateKey(diagramId: string, hash: string) {
  if (!/^d_[A-Za-z0-9_-]{1,126}$/.test(diagramId) || !/^[0-9a-f]{64}$/.test(hash)) return unavailable();
  return `diagrams/v1/${diagramId}/public-crops/${hash}.png`;
}

async function managedProject(ctx: DiagramContext) {
  const diagram = await visibleDiagram(ctx);
  if (!diagram.canManage || diagram.kind !== 'project' || !diagram.project_id) return forbidden();
  return diagram.project_id;
}

/** Only authenticated managers see the targets, original selection, page and revision. */
export async function listPublicCrops(ctx: DiagramContext) {
  const project = await managedProject(ctx);
  const db = ctx.env.DB;
  const rows = await db
    .prepare(
      `SELECT id,rev,page_id,region_json,width,height,issue_share_id,project_share_id,created_at
       FROM diagram_public_crops WHERE diagram_id=? AND project_id=? ORDER BY created_at DESC,id DESC LIMIT 100`
    )
    .bind(ctx.id, project)
    .all<
      Pick<CropRow, 'id' | 'rev' | 'page_id' | 'region_json' | 'width' | 'height' | 'issue_share_id' | 'project_share_id' | 'created_at'>
    >();
  const items = rows.results.map(({ region_json, issue_share_id, project_share_id, ...row }) => ({
    ...row,
    region: JSON.parse(region_json) as number[],
    share: issue_share_id ? { kind: 'issue', id: issue_share_id } : { kind: 'project', id: project_share_id },
  }));
  const links = await db
    .prepare(
      `SELECT 'project' AS kind, id, created_at, password_hash IS NOT NULL AS has_password, NULL AS issue_key, token_hash, password_hash, NULL AS issue_id
       FROM project_share_links WHERE project_id=?
     UNION ALL
     SELECT 'issue', l.id, l.created_at, 0, i.issue_key, l.token_hash, NULL, i.id FROM issue_share_links l
       JOIN issues i ON i.id=l.issue_id WHERE l.enabled=1 AND i.project_id=?
     ORDER BY created_at DESC,id DESC LIMIT 100`
    )
    .bind(project, project)
    .all<Link & { kind: string; id: number; created_at: string; has_password: number; issue_key: string | null }>();
  const targets = await Promise.all(
    links.results.map(async (link) => ({
      kind: link.kind,
      id: link.id,
      created_at: link.created_at,
      has_password: link.has_password,
      issue_key: link.issue_key,
      generation: await generation(link),
    }))
  );
  return json({ items, links: targets });
}

export async function publishCrop(ctx: DiagramContext) {
  const {
    env: { DB: db, STORAGE: bucket },
    user,
    id,
    key,
  } = ctx;
  const project = await managedProject(ctx);
  const parsed = v.safeParse(cropSchema, await inputBody(ctx), { abortEarly: true });
  if (!parsed.success) return invalid('共有先と固定版、ページ、選択範囲を確認してください');
  const { rev, page_id, region, share } = parsed.output;
  const issue = share.kind === 'issue';
  const link = await db
    .prepare(
      issue
        ? `SELECT l.token_hash, NULL AS password_hash, i.id AS issue_id FROM issue_share_links l
       JOIN issues i ON i.id=l.issue_id WHERE l.id=? AND i.project_id=? AND l.enabled=1`
        : 'SELECT token_hash,password_hash,NULL AS issue_id FROM project_share_links WHERE id=? AND project_id=?'
    )
    .bind(share.id, project)
    .first<Link>();
  if (!link) return unavailable();
  if ((await generation(link)) !== share.generation)
    throw new DiagramError('共有リンクが変更されています。再読み込みして共有先を確認してください', 409, 'CONFLICT');
  const token = await receipt(user.id, 'diagram.crop.publish', key, [id, rev, page_id, region, share.kind, share.id, share.generation]);
  const previous = await priorResult<Publication>(db, token);
  if (previous) {
    const live = await db
      .prepare('SELECT 1 FROM diagram_public_crops WHERE id=? AND diagram_id=? AND link_hash=?')
      .bind(previous.id, id, link.token_hash)
      .first();
    if (!live) return unavailable();
    return json(previous, 201);
  }
  const limit = await consumeRateLimit(db, { key: `diagram:crop:${user.id}`, limit: 20, windowSec: 60 });
  if (!limit.allowed) return rateLimitError(limit.retryAfterSec);
  const revision = await requireRevision(db, id, rev);
  if (revision.preview_pending) return invalid('プレビューの確定後に共有してください');
  const manifest = await readManifest(bucket, revision);
  const page = manifest.pages.find((p) => p.pageId === page_id);
  if (!page?.previewId) return invalid('ページが見つかりません');
  const preview = page.previewId;
  const member = await db
    .prepare('SELECT 1 FROM diagram_revision_blobs WHERE diagram_id=? AND rev=? AND blob_id=?')
    .bind(id, rev, preview)
    .first();
  if (!member) return unavailable();
  const { png, width, height } = cropPng(await readBlob(bucket, id, preview, rev), page, region);
  const hash = await sha256(png);
  // The R2 object is private and content-addressed; only a committed mapping can grant access.
  const path = privateKey(id, hash);
  try {
    await bucket.put(path, png, { httpMetadata: { contentType: 'image/png' } });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    throw new DiagramError('切り抜き画像を保存できません。再試行してください', 503, 'DIAGRAM_STORAGE_UNAVAILABLE');
  }
  const crop = { id: `c_${crypto.randomUUID()}`, width, height };
  const checkLink = issue
    ? `SELECT 1 FROM issue_share_links l JOIN issues i ON i.id=l.issue_id
        WHERE l.id=? AND l.token_hash=? AND l.enabled=1 AND i.project_id=s.project_id AND i.id=?`
    : `SELECT 1 FROM project_share_links l WHERE l.id=? AND l.token_hash=?
        AND l.project_id=s.project_id AND l.password_hash IS ?`;
  // Recheck the actor, source membership and the exact link generation after all R2 work.
  const add = db
    .prepare(
      `INSERT INTO diagram_public_crops
       (id,diagram_id,rev,page_id,preview_id,region_json,width,height,image_sha256,publisher_id,project_id,issue_share_id,project_share_id,link_hash)
     SELECT ?,d.id,r.rev,?,?,?,?,?,?,?,s.project_id,?,?,?
       FROM diagrams d JOIN diagram_spaces s ON s.id=d.space_id
       JOIN diagram_revisions r ON r.diagram_id=d.id
       JOIN diagram_revision_blobs b ON b.diagram_id=r.diagram_id AND b.rev=r.rev
      WHERE d.id=? AND d.archived_at IS NULL AND ${spacePermission('manage', 'd.space_id')} AND s.project_id=?
        AND r.rev=? AND r.manifest_key=? AND r.preview_pending=0 AND b.blob_id=?
        AND EXISTS (${checkLink})
        AND (SELECT count(*) FROM diagram_public_crops WHERE diagram_id=d.id) < 100
        AND (SELECT count(*) FROM diagram_public_crops WHERE ${issue ? 'issue_share_id' : 'project_share_id'}=?) < 100`
    )
    .bind(
      crop.id,
      page_id,
      preview,
      JSON.stringify(region),
      width,
      height,
      hash,
      user.id,
      issue ? share.id : null,
      issue ? null : share.id,
      link.token_hash,
      id,
      user.id,
      project,
      rev,
      revision.manifest_key,
      preview,
      share.id,
      link.token_hash,
      issue ? link.issue_id : link.password_hash,
      share.id
    );
  return json(await commitOnce(db, token, [add], crop), 201);
}

export async function revokeCrop(ctx: DiagramContext) {
  const {
    env: { DB: db },
    id,
    key,
    params: { cropId },
    user,
  } = ctx;
  const project = await managedProject(ctx);
  if (!CROP_ID.test(cropId)) return unavailable();
  const token = await receipt(user.id, 'diagram.crop.revoke', key, [id, cropId]);
  const remove = db
    .prepare(
      `DELETE FROM diagram_public_crops WHERE id=? AND diagram_id=? AND project_id=? AND EXISTS (
      SELECT 1 FROM diagrams d WHERE d.id=? AND d.archived_at IS NULL AND ${spacePermission('manage', 'd.space_id')}
    )`
    )
    .bind(cropId, id, project, id, user.id);
  await applyOnce(
    db,
    token,
    [remove],
    { id: cropId },
    {
      allowNoop: {
        sql: `NOT EXISTS (SELECT 1 FROM diagram_public_crops WHERE id=?) AND EXISTS (
        SELECT 1 FROM diagrams d WHERE d.id=? AND d.archived_at IS NULL AND ${spacePermission('manage', 'd.space_id')})`,
        params: [cropId, id, user.id],
      },
    }
  );
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

/** Both discovery and downloads resolve the same current audience. A crop ID is never a bearer grant. */
function liveCrops(audience: Audience) {
  const link =
    audience.kind === 'issue'
      ? `JOIN issue_share_links l ON l.id=c.issue_share_id AND l.enabled=1 AND l.token_hash=c.link_hash
       JOIN issues i ON i.id=l.issue_id AND i.project_id=c.project_id AND l.token_hash=?`
      : `JOIN project_share_links l ON l.id=c.project_share_id AND l.project_id=c.project_id
        AND l.token_hash=c.link_hash AND l.id=? AND l.project_id=?`;
  const bindings = audience.kind === 'issue' ? [audience.tokenHash] : [audience.id, audience.projectId];
  const sql = `FROM diagram_public_crops c
    ${link}
    JOIN projects p ON p.id=c.project_id AND p.archived=0 AND p.importing=0
    JOIN diagram_spaces s ON s.project_id=c.project_id AND s.kind='project'
    JOIN diagrams d ON d.id=c.diagram_id AND d.space_id=s.id AND d.archived_at IS NULL
    JOIN diagram_revisions r ON r.diagram_id=d.id AND r.rev=c.rev AND r.preview_pending=0
    JOIN diagram_revision_blobs b ON b.diagram_id=d.id AND b.rev=c.rev AND b.blob_id=c.preview_id
    JOIN users u ON u.id=c.publisher_id AND u.role<>'guest' AND u.status='active' AND u.import_staging=0
    LEFT JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=u.id
    WHERE (u.role='admin' OR pm.role='admin')`;
  return { sql, bindings };
}

export async function publicCropIds(db: D1Database, audience: Audience) {
  const { sql, bindings } = liveCrops(audience);
  const rows = await db
    .prepare(`SELECT c.id ${sql} ORDER BY c.created_at DESC,c.id DESC LIMIT 100`)
    .bind(...bindings)
    .all<{ id: string }>();
  return rows.results.map((row) => row.id);
}

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export function cropUnavailable() {
  return error('共有画像が見つかりません', 404, 'NOT_FOUND', headers);
}

export async function servePublicCrop(env: Env, request: Request, cropId: string, audience: Audience) {
  if (!diagramsEnabled(env) || !CROP_ID.test(cropId) || new URL(request.url).search) return cropUnavailable();
  const ip = clientRateKey(request);
  const misses = await isRateLimited(env.DB, `share:crop-miss:${ip}`, 30);
  if (!misses.allowed) return rateLimitError(misses.retryAfterSec);
  const reads = await consumeRateLimit(env.DB, { key: `share:crop:${ip}`, limit: 120, windowSec: 60 });
  if (!reads.allowed) return rateLimitError(reads.retryAfterSec);
  const { sql, bindings } = liveCrops(audience);
  const lookup = () =>
    env.DB.prepare(`SELECT c.diagram_id,c.image_sha256 ${sql} AND c.id=?`)
      .bind(...bindings, cropId)
      .first<Pick<CropRow, 'diagram_id' | 'image_sha256'>>();
  const row = await lookup();
  if (!row) {
    await consumeRateLimit(env.DB, { key: `share:crop-miss:${ip}`, limit: 30, windowSec: 900 });
    return cropUnavailable();
  }
  // Never read a source, preview, other page, or user-selected R2 key on the public path.
  const object = await env.STORAGE.get(privateKey(row.diagram_id, row.image_sha256));
  if (!object || object.size > MAX_CROP_BYTES) return cropUnavailable();
  const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
  if (bytes.length !== object.size || (await sha256(bytes)) !== row.image_sha256) return cropUnavailable();
  const current = await lookup();
  if (current?.diagram_id !== row.diagram_id || current.image_sha256 !== row.image_sha256) return cropUnavailable();
  return new Response(bytes, {
    headers: { ...headers, 'Content-Type': 'image/png', 'Content-Disposition': 'inline; filename="diagram.png"' },
  });
}
