import { json } from '../http.ts';
import { projectRole } from '../projects.ts';
import { EDITABLE_PROJECTS, CAN_EDIT_DIAGRAM, spacePermission, VISIBLE_SPACES, editable, type AccessibleSpace } from './access.ts';
import { inputBody, nameField, numberParam, type DiagramContext } from './api.ts';
import { forbidden, invalid, unavailable } from './errors.ts';
import { snapshotRooms } from './recheck.ts';
import { applyOnce, commitOnce, priorResult, receipt } from './requests.ts';

export async function listSpaces({ env, user, url }: DiagramContext) {
  const rows = await env.DB.prepare(`SELECT * FROM (${VISIBLE_SPACES}) ORDER BY kind,name,id`).bind(user.id).all<AccessibleSpace>();
  const projects =
    url.searchParams.get('copy_targets') === '1'
      ? (await env.DB.prepare(`${EDITABLE_PROJECTS} ORDER BY p.name,p.id`).bind(user.id).all<{ id: number; name: string }>()).results
      : undefined;
  return json({
    items: rows.results.map(({ role, ...s }) => ({ ...s, role, can_edit: editable(role), can_manage: role === 'owner' })),
    projects,
  });
}

async function space(ctx: DiagramContext, id: string) {
  return (
    (await ctx.env.DB.prepare(`SELECT * FROM (${VISIBLE_SPACES}) WHERE id=?`).bind(ctx.user.id, id).first<AccessibleSpace>()) ??
    unavailable()
  );
}

/** Lazy allocation uses the UNIQUE owner/project constraints, including simultaneous first opens. */
export async function destination(ctx: DiagramContext, body: Record<string, unknown>): Promise<AccessibleSpace> {
  const {
    env: { DB: db },
    user,
  } = ctx;
  const id = body.space_id;
  const personal = body.personal === true || id === 'personal';
  if ((personal && body.project_id !== undefined) || (body.personal === true && id !== undefined && id !== 'personal')) return invalid();
  if (id !== undefined && !personal) {
    if (typeof id !== 'string' || body.project_id !== undefined) return invalid();
    const found = await space(ctx, id);
    if (!editable(found.role)) return forbidden();
    return found;
  }
  const candidate = `s_${crypto.randomUUID()}`;
  let match: string;
  let matchId: number;
  if (personal) {
    if (user.role === 'guest') return forbidden();
    await db
      .prepare(
        `INSERT OR IGNORE INTO diagram_spaces(id,kind,name,owner_id)
      SELECT ?,'personal','個人',id FROM users WHERE id=? AND status='active' AND import_staging=0 AND role<>'guest'`
      )
      .bind(candidate, user.id)
      .run();
    match = "kind='personal' AND owner_id=?";
    matchId = user.id;
  } else {
    const projectId = numberParam(body.project_id);
    const role = await projectRole(db, user, projectId);
    if (!role) return unavailable();
    if (user.role === 'guest' || role === 'guest') return forbidden();
    await db
      .prepare(
        `INSERT OR IGNORE INTO diagram_spaces(id,kind,name,project_id)
      SELECT ?,'project',p.name,p.id FROM projects p JOIN users u ON u.id=?
      LEFT JOIN project_members pm ON pm.user_id=u.id AND pm.project_id=p.id
      WHERE p.id=? AND p.importing=0 AND p.archived=0 AND u.status='active' AND u.import_staging=0
      AND u.role<>'guest' AND (u.role='admin' OR pm.role IN ('admin','member'))`
      )
      .bind(candidate, user.id, projectId)
      .run();
    match = "kind='project' AND project_id=?";
    matchId = projectId;
  }
  return (
    (await db
      .prepare(`SELECT * FROM (${VISIBLE_SPACES}) WHERE ${match} AND role IN ('editor','owner')`)
      .bind(user.id, matchId)
      .first<AccessibleSpace>()) ?? forbidden()
  );
}

export async function createTeam(ctx: DiagramContext) {
  const {
    env: { DB: db },
    user,
    key,
  } = ctx;
  if (user.role === 'guest') return forbidden();
  const body = await inputBody(ctx);
  if (body.kind !== undefined && body.kind !== 'team') return invalid();
  const name = nameField(body.name);
  const id = `s_${crypto.randomUUID()}`;
  const token = await receipt(user.id, 'team.create', key, [name]);
  const result = await applyOnce(
    db,
    token,
    [
      db
        .prepare(
          `INSERT INTO diagram_spaces(id,kind,name,owner_id)
    SELECT ?,'team',?,id FROM users WHERE id=? AND status='active' AND import_staging=0 AND role<>'guest'`
        )
        .bind(id, name, user.id),
    ],
    { id }
  );
  return json({ space: await space(ctx, result.id) }, 201);
}

export async function setMember(ctx: DiagramContext) {
  const {
    env: { DB: db },
    id,
    user,
    request,
    params,
    key,
  } = ctx;
  const team = await space(ctx, id);
  if (team.kind !== 'team' || team.role !== 'owner') return forbidden();
  const target = numberParam(params.userId);
  if (target === user.id) return invalid('所有者の権限は変更できません');
  const remove = request.method === 'DELETE';
  const role = remove ? null : (await inputBody(ctx)).role;
  if (!remove && role !== 'viewer' && role !== 'commenter' && role !== 'editor') return invalid('チームの権限が正しくありません');
  const token = await receipt(user.id, 'team.member', key, [id, target, role]);
  const write = remove
    ? db
        .prepare(
          `DELETE FROM diagram_members WHERE space_id=? AND user_id=?
    AND ${spacePermission('manageTeam', 'diagram_members.space_id')}`
        )
        .bind(id, target, user.id)
    : db
        .prepare(
          `INSERT INTO diagram_members(space_id,user_id,role)
      SELECT ?,u.id,? FROM users u WHERE u.id=? AND u.status='active' AND u.import_staging=0 AND u.role<>'guest'
      AND ${spacePermission('manageTeam', '?')}
      ON CONFLICT(space_id,user_id) DO UPDATE SET role=excluded.role`
        )
        .bind(id, role, target, user.id, id);
  const refresh = await snapshotRooms(ctx, { space: id });
  const allowNoop = remove ? { sql: spacePermission('manageTeam', '?'), params: [user.id, id] } : undefined;
  const result = await applyOnce(db, token, [write], { space_id: id, user_id: target, role }, { allowNoop });
  refresh?.();
  return remove ? new Response(null, { status: 204 }) : json({ member: result });
}

export function insertDiagram(
  db: D1Database,
  info: {
    id: string;
    space: string;
    title: string;
    format: string;
    mode: string;
    actor: number;
    copyFrom?: string;
    initialRevision?: boolean;
  }
) {
  const { id, space, title, format, mode, actor, copyFrom } = info;
  const guard = copyFrom
    ? ` AND EXISTS(SELECT 1 FROM diagrams WHERE id=? AND archived_at IS NULL AND ${CAN_EDIT_DIAGRAM})
   AND EXISTS(SELECT 1 FROM diagram_copy_jobs WHERE target_id=? AND collecting=0)`
    : '';
  return db
    .prepare(
      `INSERT INTO diagrams(id,space_id,title,format,write_mode,created_by,head)
    SELECT ?,?,?,?,?,?,? WHERE ${spacePermission('edit', '?')}${guard}`
    )
    .bind(
      id,
      space,
      title,
      format,
      mode,
      actor,
      copyFrom || info.initialRevision ? 1 : 0,
      actor,
      space,
      ...(copyFrom ? [copyFrom, actor, id] : [])
    );
}

/** Ownership transfer never inherits the recipient's personal space or its grants.
 * A personal space can only become a separate team after explicit confirmation. */
export async function transferSpace(ctx: DiagramContext) {
  const {
    user,
    id,
    key,
    env: { DB: db },
  } = ctx;
  const body = await inputBody(ctx);
  const owner = numberParam(body.owner_id);
  const token = await receipt(user.id, 'space.transfer', key, [id, owner, body.kind, body.confirm_transfer, body.name]);
  const replay = await priorResult<{ id: string; owner_id: number }>(db, token);
  if (replay) {
    const refresh = await snapshotRooms(ctx, { space: id });
    refresh?.();
    return json(replay);
  }
  const current = await space(ctx, id);
  if (current.kind === 'project' || current.owner_id !== user.id || current.role !== 'owner') return forbidden();
  if (owner === user.id) return invalid('新しい所有者を指定してください');
  if (current.kind === 'personal' && (body.kind !== 'team' || body.confirm_transfer !== true))
    return invalid('個人の図を別のチームとして移管することを確認してください');
  const name = current.kind === 'personal' ? nameField(body.name ?? '引き継いだ図') : current.name;
  const write = db
    .prepare(
      `UPDATE diagram_spaces SET kind='team',owner_id=?,name=?
    WHERE id=? AND owner_id=? AND kind=?
      AND EXISTS(SELECT 1 FROM users WHERE id=? AND status='active' AND role<>'guest' AND import_staging=0)
      AND (kind='personal' OR EXISTS(SELECT 1 FROM diagram_members WHERE space_id=? AND user_id=? AND role='editor'))
      AND ${spacePermission('manage', 'diagram_spaces.id')}`
    )
    .bind(owner, name, id, user.id, current.kind, owner, id, owner, user.id);
  const tidy = db
    .prepare(
      `DELETE FROM diagram_members WHERE space_id=? AND user_id=?
     AND EXISTS(SELECT 1 FROM diagram_requests WHERE actor_id=? AND op=? AND request_id=? AND request_hash=?)`
    )
    .bind(id, owner, token.actor, token.op, token.key, token.hash);
  const refresh = await snapshotRooms(ctx, { space: id });
  const result = await commitOnce(db, token, [write], { id, owner_id: owner }, { after: [tidy] });
  refresh?.();
  return json(result);
}

/** Only a confirmed administrator deletion can transfer these spaces. A personal
 * space stays separate from all existing teams and the admin's own drawings. */
export async function deleteOwnerWithHandoff(db: D1Database, owner: number, admin: number) {
  const allowed = "EXISTS (SELECT 1 FROM users WHERE id=? AND role='admin' AND status='active' AND import_staging=0)";
  const results = await db.batch([
    db
      .prepare(
        `DELETE FROM diagram_members WHERE user_id=? AND space_id IN
      (SELECT id FROM diagram_spaces WHERE owner_id=?) AND ${allowed}`
      )
      .bind(admin, owner, admin),
    db
      .prepare(
        `UPDATE diagram_spaces SET name=CASE WHEN kind='personal' THEN ? ELSE name END,kind='team',owner_id=?
      WHERE owner_id=? AND ${allowed}`
      )
      .bind('引き継いだ個人図 #' + owner, admin, owner, admin),
    db.prepare(`UPDATE projects SET created_by=NULL WHERE created_by=? AND ${allowed}`).bind(owner, admin),
    db.prepare(`DELETE FROM users WHERE id=? AND import_staging=0 AND ${allowed}`).bind(owner, admin),
  ]);
  return results[3].meta.changes === 1;
}
