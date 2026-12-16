import { containsBounds, type AnchorTarget } from '../../spec/diagrams/anchor.ts';
import { json } from '../http.ts';
import { VISIBLE_SPACES } from './access.ts';
import { type DiagramContext, inputBody, numberParam, visibleDiagram } from './api.ts';
import { forbidden, invalid, unavailable } from './errors.ts';
import { applyOnce, receipt } from './requests.ts';
import { requireRevision } from './revisions.ts';
import { readManifest } from './storage.ts';

// Re-evaluate membership inside both the mutation and the summary query.
const scope = `FROM diagrams d JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
 JOIN diagram_revisions r ON r.diagram_id=d.id
 JOIN diagram_anchors a ON a.diagram_id=d.id AND a.created_rev<=r.rev
 WHERE d.id=? AND r.rev=? AND a.id=? AND d.archived_at IS NULL AND d.voting_enabled=1 AND s.kind IN ('team','project')`;

export async function countVotes({ env, id, params, user }: DiagramContext) {
  const result = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM diagram_votes v WHERE v.diagram_id=d.id AND v.rev=r.rev AND v.anchor_id=a.id) AS count ${scope}`
  )
    .bind(user.id, id, numberParam(params.rev), params.anchor)
    .first<{ count: number }>();
  return result ? json(result) : unavailable();
}

// An element or page referenced in an older version may no longer exist.
async function validateTarget(ctx: DiagramContext, rev: number) {
  const { env, id, params } = ctx;
  const row = await env.DB.prepare('SELECT target_json,created_rev FROM diagram_anchors WHERE diagram_id=? AND id=? AND created_rev<=?')
    .bind(id, params.anchor, rev)
    .first<{ target_json: string; created_rev: number }>();
  if (!row) return unavailable();
  const revision = await requireRevision(env.DB, id, rev);
  const target = JSON.parse(row.target_json) as AnchorTarget;
  if (target.kind === 'whole' || row.created_rev === rev) return;
  const manifest = await readManifest(env.STORAGE, revision);
  const page = manifest.pages.find((p) => p.pageId === target.pageId);
  if (
    !page ||
    (target.kind === 'element' && !page.elements.some((e) => e.id === target.elementId)) ||
    (target.kind === 'region' && !containsBounds(page.worldBounds, target.bounds))
  )
    return unavailable();
}

export async function setVote(ctx: DiagramContext) {
  const { id, env, user, params, key } = ctx;
  const diagram = await visibleDiagram(ctx);
  if (diagram.kind === 'personal' || !diagram.voting_enabled) return unavailable();
  if (!diagram.canEdit) return forbidden();
  const body = await inputBody(ctx);
  if (typeof body.voted !== 'boolean' || Object.keys(body).length !== 1) return invalid('投票の指定が正しくありません');
  const rev = numberParam(params.rev);
  await validateTarget(ctx, rev);
  const token = await receipt(user.id, 'diagram.vote', key, [id, rev, params.anchor, body.voted]);
  const allowed = `${scope} AND s.role IN ('owner','editor') AND s.id=?`;
  const args = [user.id, id, rev, params.anchor, diagram.space_id];
  const change = body.voted
    ? env.DB.prepare(
        `INSERT INTO diagram_votes(diagram_id,rev,anchor_id,user_id)
       SELECT d.id,r.rev,a.id,? ${allowed} ON CONFLICT DO NOTHING`
      ).bind(user.id, ...args)
    : env.DB.prepare(
        `DELETE FROM diagram_votes WHERE diagram_id=? AND rev=? AND anchor_id=? AND user_id=?
       AND EXISTS (SELECT 1 ${allowed})`
      ).bind(id, rev, params.anchor, user.id, ...args);
  // Even an already-satisfied intent needs a receipt: replaying it after the
  // opposite intent must not undo the newer vote.
  await applyOnce(env.DB, token, [change], { voted: body.voted }, { allowNoop: { sql: `EXISTS(SELECT 1 ${allowed})`, params: args } });
  return countVotes(ctx);
}
