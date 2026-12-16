import { json } from '../http.ts';
import { VISIBLE_SPACES } from './access.ts';
import { inputBody, numberParam, visibleDiagram, type DiagramContext } from './api.ts';
import { invalid, unavailable } from './errors.ts';
import { applyOnce, receipt } from './requests.ts';

const privateResponse = { 'Cache-Control': 'private, no-store' };
const hasAccess = `SELECT d.id,d.head FROM diagrams d JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
  WHERE d.id=? AND d.archived_at IS NULL`;

export async function diagramSubscription(db: D1Database, user: number, id: string) {
  return (
    (
      await db
        .prepare('SELECT seen_rev FROM diagram_watchers WHERE user_id=? AND diagram_id=?')
        .bind(user, id)
        .first<{ seen_rev: number }>()
    )?.seen_rev ?? null
  );
}

export async function listDiagramUpdates({ env, user }: DiagramContext) {
  const rows = await env.DB.prepare(
    `SELECT d.id,d.title,max(r.rev) AS rev,count(*) AS unread,max(r.created_at) AS updated_at
       FROM diagram_watchers w
       JOIN diagrams d ON d.id=w.diagram_id AND d.archived_at IS NULL
       JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
       JOIN diagram_revisions r ON r.diagram_id=d.id AND r.rev>w.seen_rev AND r.rev<=d.head AND r.created_by IS NOT w.user_id
       WHERE w.user_id=?
       GROUP BY d.id ORDER BY updated_at DESC,d.id DESC LIMIT 50`
  )
    .bind(user.id, user.id)
    .all();
  return json({ items: rows.results }, 200, privateResponse);
}

export async function setDiagramSubscription(ctx: DiagramContext) {
  const { env, user, id } = ctx;
  const { subscribed } = await inputBody(ctx);
  if (typeof subscribed !== 'boolean') return invalid('購読するかどうかを指定してください');
  await visibleDiagram(ctx);
  const change = subscribed
    ? env.DB.prepare(
        `INSERT INTO diagram_watchers(user_id,diagram_id,seen_rev)
           SELECT ?,d.id,d.head FROM (${hasAccess}) d WHERE true
           ON CONFLICT(user_id,diagram_id) DO NOTHING`
      ).bind(user.id, user.id, id)
    : env.DB.prepare(`DELETE FROM diagram_watchers WHERE user_id=? AND diagram_id=? AND EXISTS(${hasAccess})`).bind(
        user.id,
        id,
        user.id,
        id
      );
  const token = await receipt(user.id, 'diagram.subscription', ctx.key, [id, subscribed]);
  // A retry of either intent must not reverse a later change by the viewer.
  await applyOnce(env.DB, token, [change], { subscribed }, { allowNoop: { sql: `EXISTS(${hasAccess})`, params: [user.id, id] } });
  await visibleDiagram(ctx);
  return json({ seen_rev: await diagramSubscription(env.DB, user.id, id) }, 200, privateResponse);
}

export async function readDiagramUpdates(ctx: DiagramContext) {
  const { env, user, id } = ctx;
  const { through_rev } = await inputBody(ctx);
  const through = numberParam(through_rev);
  const diagram = await visibleDiagram(ctx);
  if (through > diagram.head) return invalid('まだ保存されていない版です');
  const row = await env.DB.prepare(
    `UPDATE diagram_watchers SET seen_rev=max(seen_rev,?) WHERE user_id=? AND diagram_id=?
       AND EXISTS(SELECT 1 FROM (${hasAccess}) d WHERE d.head>=?) RETURNING seen_rev`
  )
    .bind(through, user.id, id, user.id, id, through)
    .first<{ seen_rev: number }>();
  if (!row) return unavailable();
  return json(row, 200, privateResponse);
}
