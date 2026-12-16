import { json, nextUpdatedAt, nowSql } from '../http.ts';
import { capabilities, diagramAccess, diagramInfo, spacePermission, VISIBLE_SPACES, type Diagram, type DiagramAccess } from './access.ts';
import { inputBody, nameField, numberParam, pageSize, visibleDiagram, type DiagramContext } from './api.ts';
import { canOpenDrawioEditor } from './drawio-editor.ts';
import { forbidden, invalid, unavailable } from './errors.ts';
import { hasDiagramRooms, withRoomPaused, releaseRoom } from './realtime.ts';
import { applyOnce, commitOnce, priorResult, receipt } from './requests.ts';
import { headConflict, type Revision } from './revisions.ts';
import { previousRoomPreview } from './preview-fallback.ts';
import { destination, insertDiagram } from './spaces.ts';
import { blobId, blobUrl, manifestId, readManifest } from './storage.ts';
import { diagramSubscription } from './subscriptions.ts';

function formatOf(input: unknown): Diagram['format'] {
  if (input === 'scene' || input === 'drawio' || input === 'mermaid') return input;
  return invalid('図の形式が正しくありません');
}

function parseCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(atob(cursor));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string')
      return [value[0], value[1]];
  } catch (err) {
    if (!(err instanceof Error)) throw err;
  }
  return invalid('ページの指定が正しくありません');
}

export async function listDiagrams({ env, user, url }: DiagramContext, projectId?: number) {
  const q = url.searchParams;
  const limit = pageSize(url);
  const cursor = q.get('cursor'),
    term = q.get('q')?.trim(),
    space = q.get('space_id');
  const filters = [q.get('archived') === '1' ? "d.archived_at IS NOT NULL AND s.role='owner'" : 'd.archived_at IS NULL'];
  const params: (string | number)[] = [user.id];
  if (projectId !== undefined || q.has('project_id')) {
    filters.push('s.project_id=?');
    params.push(projectId ?? numberParam(q.get('project_id')));
  }
  if (space === 'personal') filters.push("s.kind='personal'");
  else if (space) {
    filters.push('d.space_id=?');
    params.push(space);
  }
  if (q.has('owner_id')) {
    const owner = q.get('owner_id');
    filters.push('COALESCE(s.owner_id,d.created_by)=?');
    params.push(owner === 'me' ? user.id : numberParam(owner));
  }
  if (term) {
    filters.push('instr(lower(d.title),lower(?))>0');
    params.push(term);
  }
  if (q.has('format')) {
    filters.push('d.format=?');
    params.push(formatOf(q.get('format')));
  }
  if (cursor) {
    filters.push('(d.updated_at,d.id)<(?,?)');
    params.push(...parseCursor(cursor));
  }
  const rows = await env.DB.prepare(
    `SELECT d.*,s.kind,s.project_id,
    (s.role IN ('editor','owner') AND d.archived_at IS NULL) AS can_edit,(s.role='owner') AS can_manage FROM diagrams d
    JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id WHERE ${filters.join(' AND ')}
    ORDER BY d.updated_at DESC,d.id DESC LIMIT ?`
  )
    .bind(...params, limit + 1)
    .all<Diagram & { can_edit: number; can_manage: number }>();
  const last = rows.results[limit - 1];
  const next_cursor = rows.results.length > limit ? btoa(JSON.stringify([last.updated_at, last.id])) : null;
  const items = rows.results
    .slice(0, limit)
    .map((row) => ({ ...row, voting_enabled: !!row.voting_enabled, can_edit: !!row.can_edit, can_manage: !!row.can_manage }));
  return json({ items, next_cursor, rooms_enabled: hasDiagramRooms(env) });
}

export async function createdDiagram(ctx: DiagramContext, id: string) {
  const d = await diagramAccess(ctx.env.DB, id, ctx.user.id);
  if (!d) return unavailable();
  return json({ diagram: diagramInfo(d), capabilities: capabilities(d) }, 201);
}

export async function createDiagram(ctx: DiagramContext) {
  const { env, user, key } = ctx;
  const body = await inputBody(ctx);
  const title = nameField(body.title);
  const format = formatOf(body.format ?? 'scene');
  const mode = body.write_mode ?? 'single';
  if (mode !== 'single' && mode !== 'room') return invalid();
  if (mode === 'room' && (format !== 'scene' || !hasDiagramRooms(env))) return invalid('この図は共同編集を利用できません');
  const space = await destination(ctx, body);
  const token = await receipt(user.id, 'diagram.create', key, [title, format, mode, space.id]);
  const id = `d_${crypto.randomUUID()}`;
  const result = await applyOnce(env.DB, token, [insertDiagram(env.DB, { id, title, format, mode, actor: user.id, space: space.id })], {
    id,
  });
  return createdDiagram(ctx, result.id);
}

function info(d: DiagramAccess) {
  return { diagram: diagramInfo(d), capabilities: capabilities(d), write_mode: d.write_mode, epoch: d.epoch };
}

export async function getDiagram(ctx: DiagramContext) {
  const { env, url, id } = ctx;
  const d = await visibleDiagram(ctx, url.searchParams.get('archived') === '1');
  const rev = url.searchParams.has('rev') ? numberParam(url.searchParams.get('rev')) : d.head;
  if (rev === 0) {
    const seen_rev = d.archived_at ? null : await diagramSubscription(env.DB, ctx.user.id, id);
    return json({ ...info(d), revision: null, pages: [], seen_rev });
  }
  const r = await env.DB.prepare(
    `SELECT r.*,w.seen_rev FROM diagram_revisions r
     LEFT JOIN diagram_watchers w ON w.diagram_id=r.diagram_id AND w.user_id=?
     WHERE r.diagram_id=? AND r.rev=?`
  )
    .bind(ctx.user.id, id, rev)
    .first<Revision & { seen_rev: number | null }>();
  if (!r) return unavailable();
  const seen_rev = d.archived_at ? null : r.seen_rev;
  const data = await readManifest(env.STORAGE, r);
  const source = blobId('source', r.sha256);
  const revision = {
    rev,
    created_by: r.created_by,
    created_at: r.created_at,
    purpose: r.purpose,
    room_seq: r.room_seq,
    preview_pending: !!r.preview_pending,
    ...(d.canReadSource
      ? {
          sha256: r.sha256,
          source_blob: source,
          source_url: blobUrl(id, rev, source),
          manifest_blob: manifestId(r),
          manifest_url: blobUrl(id, rev, manifestId(r)),
        }
      : {}),
  };
  const fallback = !d.archived_at && !url.searchParams.has('rev') ? await previousRoomPreview(env.DB, env.STORAGE, r) : undefined;
  const pages = data.pages.map((page) => ({
    page_id: page.pageId,
    name: page.name,
    world_bounds: page.worldBounds,
    pixel_width: page.pixelWidth,
    pixel_height: page.pixelHeight,
    preview_url: d.archived_at ? null : page.previewId ? blobUrl(id, rev, page.previewId) : null,
    previous_preview: fallback?.urls.has(page.pageId) ? { url: fallback.urls.get(page.pageId), rev: fallback.rev } : undefined,
  }));
  return json({
    ...info(d),
    revision,
    pages,
    seen_rev,
    ...(canOpenDrawioEditor(ctx, d) ? { drawio_editor: { actor_id: ctx.user.id } } : {}),
  });
}

export async function patchDiagram(ctx: DiagramContext) {
  const { env, id, key, user } = ctx;
  const d = await visibleDiagram(ctx, true);
  const body = await inputBody(ctx);
  const hasTitle = body.title !== undefined,
    hasArchive = body.archived !== undefined,
    hasMode = body.write_mode !== undefined,
    hasVoting = body.voting_enabled !== undefined;
  const manage = hasArchive || hasMode || hasVoting;
  if (!hasTitle && !manage) return invalid('変更する項目を指定してください');
  if (manage ? !d.canManage : !d.canEdit) return forbidden();
  if (hasVoting && (typeof body.voting_enabled !== 'boolean' || d.kind === 'personal' || d.archived_at || hasArchive))
    return invalid('投票はアーカイブされていない共有図で設定できます');
  if (hasArchive && typeof body.archived !== 'boolean') return invalid();
  const title = hasTitle ? nameField(body.title) : d.title;
  const mode = hasMode ? body.write_mode : d.write_mode;
  if (mode !== 'single' && mode !== 'room') return invalid();
  const token = await receipt(user.id, 'diagram.patch', key, [
    id,
    body.title,
    body.archived,
    body.write_mode,
    body.voting_enabled,
    body.updated_at,
    body.expected_updated_at,
    body.base_rev,
    body.epoch,
  ]);
  const prior = await priorResult<{ id: string }>(env.DB, token);
  const transition = mode !== d.write_mode;
  if (prior && body.archived === true && d.write_mode === 'room' && hasDiagramRooms(env))
    await releaseRoom(env, id, { actor: user.id, epoch: d.epoch, requestId: key });
  if (!prior) {
    const expected = body.expected_updated_at ?? body.updated_at;
    if (
      (expected !== undefined && expected !== d.updated_at) ||
      (body.base_rev !== undefined && body.base_rev !== d.head) ||
      (body.epoch !== undefined && body.epoch !== d.epoch)
    )
      return headConflict(d);
    if (transition && (body.base_rev === undefined || body.epoch === undefined)) return invalid('現在の版と epoch を指定してください');
    if (transition && (d.format !== 'scene' || !hasDiagramRooms(env) || !!d.archived_at))
      return invalid('共同編集の設定を確認してください');
    const archivedAt = hasArchive ? (body.archived ? (d.archived_at ?? nowSql()) : null) : d.archived_at;
    const pause = d.write_mode === 'room' && !d.archived_at && (transition || !!archivedAt);
    const change = async ({ rev, expiresAt }: { rev: number; expiresAt?: number }) => {
      const current = pause ? await visibleDiagram(ctx, true) : d;
      if (
        current.head !== rev ||
        current.epoch !== d.epoch ||
        current.title !== d.title ||
        current.archived_at !== d.archived_at ||
        current.voting_enabled !== d.voting_enabled
      )
        return headConflict(current);
      const permitted = spacePermission(manage ? 'manage' : 'edit', 'diagrams.space_id');
      const stmt = env.DB.prepare(
        `UPDATE diagrams SET title=?,archived_at=?,write_mode=?,voting_enabled=?,epoch=epoch+?,updated_at=?
       WHERE id=? AND head=? AND epoch=? AND write_mode=? AND updated_at=? AND ${permitted}${expiresAt !== undefined ? ' AND unixepoch() < ?' : ''}`
      ).bind(
        title,
        archivedAt,
        mode,
        hasVoting ? Number(body.voting_enabled) : current.voting_enabled,
        transition ? 1 : 0,
        nextUpdatedAt(current.updated_at),
        id,
        rev,
        d.epoch,
        d.write_mode,
        current.updated_at,
        user.id,
        ...(expiresAt !== undefined ? [expiresAt] : [])
      );
      return commitOnce(env.DB, token, [stmt], { id }, { current: diagramInfo(current) });
    };
    if (pause) await withRoomPaused(env, id, user.id, d.epoch, change, key, { head: d.head, updated_at: d.updated_at });
    else await change({ rev: d.head });
  }
  return json(info(await visibleDiagram(ctx, true)));
}

export async function listRevisions(ctx: DiagramContext) {
  const { env, url, id } = ctx;
  const d = await visibleDiagram(ctx);
  const before = numberParam(url.searchParams.get('before') ?? d.head + 1);
  const limit = pageSize(url);
  const rows = await env.DB.prepare(
    `SELECT rev,purpose,created_by,created_at,room_seq,preview_pending FROM diagram_revisions
   WHERE diagram_id=? AND rev<? ORDER BY rev DESC LIMIT ?`
  )
    .bind(id, before, limit + 1)
    .all<{ rev: number }>();
  return json({ items: rows.results.slice(0, limit), next_before: rows.results.length > limit ? rows.results[limit - 1].rev : null });
}
