import { defineHandler } from 'void';
import * as v from 'valibot';
import { anchorTargetSchema } from '../../spec/diagrams/anchor.ts';
import { diagramRefs } from '../../spec/diagrams/markdown.ts';
import { hydrateIssuesWithPeople } from '../assignees.ts';
import { requireAuth } from '../auth.ts';
import { dispatchEvents } from '../connector/events.ts';
import { json } from '../http.ts';
import { checkIssueInput, insertNewIssue, IssueValidationError, mergeCustomFields, type NewIssuePlan } from '../issues.ts';
import { isGuestRole, projectRole } from '../projects.ts';
import type { diagramIssueLinks } from '../schema.ts';
import { resolveTimes } from '../time-of-day.ts';
import type { IssueRow, ProjectRow } from '../types.ts';
import { VISIBLE_SPACES } from './access.ts';
import { diagramRoute, inputBody, visibleDiagram, type DiagramContext } from './api.ts';
import { DiagramError, forbidden, invalid, unavailable } from './errors.ts';
import { MAX_DIAGRAM_REFERENCES } from './mentions.ts';
import { issueEffectWrites, runDiagramIssueEffects } from './issue-effects.ts';
import { priorResult, receipt, type Receipt } from './requests.ts';
import { requireRevision } from './revisions.ts';
import { readManifest, sha256 } from './storage.ts';

const inputSchema = v.strictObject({
  anchor_id: v.pipe(v.string(), v.minLength(1)),
  rev: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  role: v.optional(v.picklist(['work', 'bug', 'review', 'test']), 'work'),
  embed: v.optional(v.boolean(), true),
  issue: v.looseObject({
    summary: v.pipe(v.string(), v.trim(), v.minLength(1)),
    description: v.optional(v.string(), ''),
    parent_issue_key: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(96))),
  }),
});
type Input = v.InferOutput<typeof inputSchema>;
type Result = { issue_id: number; link_id: string };
type Link = typeof diagramIssueLinks.$inferSelect;

async function projectDiagram(ctx: DiagramContext) {
  const diagram = await visibleDiagram(ctx);
  if (!diagram.canEdit) return forbidden();
  if (diagram.project_id === null) return invalid('プロジェクトの図から課題を作成してください');
  const role = await projectRole(ctx.env.DB, ctx.user, diagram.project_id);
  if (!role) return unavailable();
  if (isGuestRole(ctx.user, role)) return forbidden();
  return { projectId: diagram.project_id, head: diagram.head };
}

/** Keep all valid body links, in their original occurrence order, independently of the explicit link. */
function insertMentions(db: D1Database, actor: number, issueKey: string, hash: string, refs: ReturnType<typeof diagramRefs>) {
  return db
    .prepare(
      `INSERT INTO diagram_mentions(source_type,source_id,occurrence,body_hash,diagram_id,anchor_id,pinned_rev,embedded)
     SELECT 'issue',i.id,r.key,?,d.id,a.id,v.rev,json_extract(r.value,'$.view')='embed'
       FROM issues i, json_each(?) r
       JOIN diagrams d ON d.id=json_extract(r.value,'$.id') AND d.archived_at IS NULL
       JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
       LEFT JOIN diagram_anchors a ON a.diagram_id=d.id AND a.id=json_extract(r.value,'$.anchor_id')
       LEFT JOIN diagram_revisions v ON v.diagram_id=d.id AND v.rev=json_extract(r.value,'$.rev')
      WHERE i.issue_key=? AND (json_extract(r.value,'$.anchor_id') IS NULL OR a.id IS NOT NULL)
        AND (json_extract(r.value,'$.rev') IS NULL OR v.rev IS NOT NULL)`
    )
    .bind(hash, JSON.stringify(refs), actor, issueKey);
}

type Target = { projectId: number; head: number; anchorId: string; target: string; role: Input['role']; linkId: string };

function relatedWrites(
  ctx: DiagramContext,
  token: Receipt,
  eventId: string,
  target: Target,
  plan: NewIssuePlan,
  hash: string,
  refs: ReturnType<typeof diagramRefs>,
  explicit: number[]
) {
  const db = ctx.env.DB;
  const { projectId, head, anchorId, linkId, role } = target;
  const { issueKey, summary, description, now } = plan;
  const people = [...plan.assigneeIds, ...plan.reviewerIds];
  if (plan.ballHolderId !== null) people.push(plan.ballHolderId);
  // A failed guard must abort D1.batch, not insert zero rows and leave an orphan issue. The scalar
  // subquery yields NULL for a revoked role, changed head, different anchor or departed assignee.
  const link = db
    .prepare(
      `INSERT INTO diagram_issue_links(id,diagram_id,anchor_id,issue_id,role,created_by)
     SELECT ?, (SELECT d.id FROM diagrams d
               JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
               JOIN diagram_anchors a ON a.diagram_id=d.id AND a.id=? AND a.target_json=? AND a.created_rev<=d.head
              WHERE d.id=? AND d.head=? AND d.archived_at IS NULL AND s.role IN ('owner','editor')
                AND s.project_id=i.project_id
                AND NOT EXISTS (
                  SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
                    SELECT 1 FROM users u WHERE u.id=j.value AND (u.role='admin' OR EXISTS (
                      SELECT 1 FROM project_members m WHERE m.project_id=i.project_id AND m.user_id=u.id
                    ))
                  )
                )), ?,i.id,?,?
       FROM issues i WHERE i.issue_key=? AND i.project_id=?`
    )
    .bind(
      linkId,
      ctx.user.id,
      anchorId,
      target.target,
      ctx.id,
      head,
      JSON.stringify(people),
      anchorId,
      role,
      ctx.user.id,
      issueKey,
      projectId
    );
  // The activity and effects share the receipt's unique transaction. Neither is emitted on a duplicate.
  const activity = db
    .prepare(
      `INSERT INTO activities(project_id,type,issue_id,content_json,created_by,created_at)
     SELECT project_id,1,id,?,created_by,? FROM issues WHERE issue_key=?`
    )
    .bind(JSON.stringify({ issue_key: issueKey, summary, description: description.slice(0, 140) }), now, issueKey);
  const saved = db
    .prepare(
      `INSERT INTO diagram_requests(actor_id,op,request_id,request_hash,result_json)
     VALUES(?,?,?,?,(SELECT json_object('issue_id',issue_id,'link_id',id) FROM diagram_issue_links WHERE id=?))`
    )
    .bind(token.actor, token.op, token.key, token.hash, linkId);
  return [
    link,
    ...(refs.length ? [insertMentions(db, ctx.user.id, issueKey, hash, refs)] : []),
    activity,
    ...issueEffectWrites(db, eventId, plan, projectId, ctx.user, explicit, ctx.url.origin),
    saved,
  ];
}

async function createLinkedIssue(
  ctx: DiagramContext,
  token: Receipt,
  eventId: string,
  { projectId, head }: Awaited<ReturnType<typeof projectDiagram>>,
  { anchor_id: anchorId, role, issue, embed, rev }: Input
): Promise<Result> {
  const { env, user, id, url } = ctx;
  // Check the reviewed revision only for new work. A duplicate may need its
  // receipt after another edit; the link INSERT also guards head at commit.
  if (rev !== undefined && rev !== head) throw new DiagramError('図が更新されています。再読み込みしてください', 409, 'CONFLICT');
  const project = await env.DB.prepare(
    `SELECT p.id,p.project_key,a.target_json,a.created_rev,parent.id AS parent_id FROM projects p
     JOIN diagram_anchors a ON a.diagram_id=? AND a.id=? AND a.created_rev<=?
     LEFT JOIN issues parent ON parent.project_id=p.id AND parent.issue_key=UPPER(?)
     WHERE p.id=? AND p.importing=0 AND p.archived=0`
  )
    .bind(id, anchorId, head, issue.parent_issue_key ?? null, projectId)
    .first<Pick<ProjectRow, 'id' | 'project_key'> & { target_json: string; created_rev: number; parent_id: number | null }>();
  if (!project) return invalid('保存済みの図の参照先を選択してください');
  if (
    (issue.project_id !== undefined && issue.project_id !== projectId) ||
    (issue.project_key !== undefined && issue.project_key !== project.project_key)
  )
    return invalid('同じプロジェクトに課題を作成してください');
  const parsed = v.safeParse(anchorTargetSchema, JSON.parse(project.target_json));
  if (!parsed.success || (rev !== undefined && parsed.output.kind !== 'element')) return invalid('対象の図形を選択してください');
  // A single-anchor request may omit rev; validate it against the current head
  // so an anchor whose element was deleted cannot create a dead issue link.
  if (parsed.output.kind === 'element' && project.created_rev !== head) {
    const target = parsed.output;
    const manifest = await readManifest(env.STORAGE, await requireRevision(env.DB, id, head));
    const page = manifest.pages.find((p) => p.pageId === target.pageId);
    if (!page?.elements.some((e) => e.id === target.elementId)) return invalid('対象の図形が現在の版にありません');
  }
  // Resolve only the key in this project; loading an entire parent issue
  // would also load comments and record a visit to it.
  if (
    issue.parent_issue_key &&
    (!project.parent_id || (issue.parent_issue_id !== undefined && issue.parent_issue_id !== project.parent_id))
  )
    return invalid('同じプロジェクトの親課題キーを指定してください');
  const embedded = `[図の該当箇所](/diagrams/${encodeURIComponent(id)}?view=embed&anchor=${encodeURIComponent(anchorId)})`;
  const description = embed ? embedded + (issue.description ? '\n\n' + issue.description : '') : issue.description;
  const body = { ...issue, description, ...(project.parent_id ? { parent_issue_id: project.parent_id } : {}) };
  const times = resolveTimes({}, body);
  if (times.error !== null) throw new DiagramError(times.error.message, 422, times.error.code);
  const checked = await checkIssueInput(env.DB, projectId, body);
  if (checked.error !== null) return invalid(checked.error);
  const fields = await mergeCustomFields(env.DB, projectId, issue.custom_fields, {});
  if (fields.error !== null) return invalid(fields.error);
  let refs: ReturnType<typeof diagramRefs>;
  try {
    refs = diagramRefs(description, url.origin).slice(0, MAX_DIAGRAM_REFERENCES);
  } catch (err) {
    if (err instanceof RangeError) return invalid('本文の入れ子が深すぎます');
    throw err;
  }
  if (embed && !refs.some((r) => r.id === id && r.anchor_id === anchorId && r.view === 'embed')) return invalid();
  const hash = await sha256(description);
  const explicit = Array.isArray(issue.notify_user_ids) ? issue.notify_user_ids.map(Number) : [];
  const linkId = `l_${crypto.randomUUID()}`;
  const target = { linkId, projectId, head, role, anchorId, target: project.target_json };
  const { created, queued } = await insertNewIssue(env, user, project, checked.input, fields.values, times.value, (plan) =>
    relatedWrites(ctx, token, eventId, target, plan, hash, refs, explicit)
  );
  dispatchEvents(env, ctx.ctx, queued);
  return { issue_id: created.id, link_id: linkId };
}

export async function fromDiagram(ctx: DiagramContext) {
  const { env, id, user, key } = ctx;
  const diagram = await projectDiagram(ctx);
  const body = await inputBody(ctx);
  const token = await receipt(user.id, 'diagram.issue', key, [id, body]);
  const eventId = `diagram.issue:${token.actor}:${token.key}`;
  let result = await priorResult<Result>(env.DB, token);
  if (!result) {
    const parsed = v.safeParse(inputSchema, body, { abortEarly: true });
    if (!parsed.success) return invalid('参照先と課題の件名を確認してください');
    try {
      result = await createLinkedIssue(ctx, token, eventId, diagram, parsed.output);
    } catch (err) {
      // Resolve a concurrent winner or a committed batch whose acknowledgement was lost.
      const current = await projectDiagram(ctx);
      result = await priorResult<Result>(env.DB, token);
      if (!result) {
        if (err instanceof IssueValidationError) return invalid(err.message);
        if (current.projectId !== diagram.projectId || current.head !== diagram.head)
          throw new DiagramError('図が更新されています。再読み込みしてください', 409, 'CONFLICT');
        throw err;
      }
    }
  }
  const [issueRes, linkRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT i.* FROM issues i JOIN diagram_issue_links l ON l.issue_id=i.id
       JOIN diagrams d ON d.id=l.diagram_id JOIN (${VISIBLE_SPACES}) s ON d.space_id=s.id
       WHERE i.id=? AND l.id=? AND d.id=? AND s.project_id=i.project_id AND d.archived_at IS NULL AND s.role IN ('owner','editor')`
    ).bind(user.id, result.issue_id, result.link_id, id),
    env.DB.prepare('SELECT * FROM diagram_issue_links WHERE id=? AND diagram_id=? AND issue_id=?').bind(
      result.link_id,
      id,
      result.issue_id
    ),
  ]);
  const created = issueRes.results[0] as IssueRow | undefined;
  const link = linkRes.results[0] as Link | undefined;
  if (!created || !link) return unavailable();
  ctx.ctx.waitUntil(runDiagramIssueEffects(env, eventId).catch(() => console.error('Diagram issue effects pending:', created.id)));
  const [issue] = await hydrateIssuesWithPeople(env.DB, [created]);
  return json({ issue, link }, 201);
}

export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), fromDiagram));
