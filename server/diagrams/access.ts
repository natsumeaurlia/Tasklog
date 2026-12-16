import type { diagrams, diagramSpaces } from '../schema.ts';

export type Diagram = typeof diagrams.$inferSelect;
export type DiagramSpace = typeof diagramSpaces.$inferSelect;
export type SpaceRole = 'owner' | 'editor' | 'commenter' | 'viewer';
export type AccessibleSpace = DiagramSpace & { role: SpaceRole };
export type DiagramAccess = Diagram & {
  project_id: number | null;
  kind: DiagramSpace['kind'];
  canEdit: boolean;
  canComment: boolean;
  canManage: boolean;
  canReadSource: boolean;
};

export function diagramsEnabled(env: unknown): boolean {
  const settings = env as { DIAGRAMS_MODE?: unknown; DIAGRAMS_ENABLED?: unknown } | null;
  const mode = settings?.DIAGRAMS_MODE;
  if (mode !== undefined) return mode === 'single' || mode === 'room';
  // Default to single editing at runtime so upgrades preserve explicit deployment settings.
  const legacy = settings?.DIAGRAMS_ENABLED;
  return legacy === undefined || legacy === '1' || legacy === 'true';
}

// One bound actor. This is also used inside conditional INSERTs, so an access
// change during an R2 upload cannot be bypassed by a stale session role.
// Space admins manage every published project, never someone else's personal space.
function visibleSpaces(actor: '?' | 's.user_id') {
  return `SELECT ds.id, ds.kind, COALESCE(p.name,ds.name) AS name, ds.owner_id, ds.project_id,
  CASE WHEN u.role='guest' OR p.archived=1 THEN 'viewer'
       WHEN ds.owner_id=u.id THEN 'owner'
       WHEN ds.kind='team' THEN dm.role
       WHEN u.role='admin' OR pm.role='admin' THEN 'owner'
       WHEN pm.role='member' THEN 'editor' ELSE 'viewer' END AS role
 FROM diagram_spaces ds
 JOIN users u ON u.id=${actor} AND u.status='active' AND u.import_staging=0
 LEFT JOIN projects p ON p.id=ds.project_id
 LEFT JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=u.id
 LEFT JOIN diagram_members dm ON dm.space_id=ds.id AND dm.user_id=u.id
 WHERE (ds.kind='project' AND p.importing=0 AND (u.role='admin' OR pm.user_id IS NOT NULL))
    OR (ds.kind<>'project' AND u.role<>'guest' AND (ds.owner_id=u.id OR (ds.kind='team' AND dm.role IS NOT NULL)))`;
}
export const VISIBLE_SPACES = visibleSpaces('?');
export const EDITABLE_SPACES = `SELECT id FROM (${VISIBLE_SPACES}) WHERE role IN ('editor','owner')`;
// An individual write checks exactly one space, even for an editor who can
// see thousands. For a bound space id, bind the actor first and then the id.
const permissions = {
  edit: "role IN ('editor','owner')",
  manage: "role='owner'",
  manageTeam: "kind='team' AND role='owner'",
  comment: "role<>'viewer'",
};
export function spacePermission(
  permission: keyof typeof permissions,
  id: 'diagrams.space_id' | 'd.space_id' | 'diagram_spaces.id' | 'diagram_members.space_id' | '?',
  actor: '?' | 's.user_id' = '?'
) {
  return `EXISTS(SELECT 1 FROM (${visibleSpaces(actor)}) allowed
    WHERE allowed.id=${id} AND ${permissions[permission]})`;
}
export const CAN_EDIT_DIAGRAM = spacePermission('edit', 'diagrams.space_id');
export const CAN_EDIT_ROOM = spacePermission('edit', 'diagrams.space_id', 's.user_id');

function memberProjects(includeArchived: boolean) {
  return `SELECT p.id,p.name FROM projects p JOIN users u ON u.id=? AND u.status='active' AND u.import_staging=0
 LEFT JOIN project_members pm ON pm.user_id=u.id AND pm.project_id=p.id
 WHERE p.importing=0 ${includeArchived ? '' : 'AND p.archived=0'} AND u.role<>'guest' AND (u.role='admin' OR pm.role IN ('admin','member'))`;
}
export const EDITABLE_PROJECTS = memberProjects(false);

// Bind the current actor twice. A project diagram never reaches outside its project.
// For personal/team diagrams, check the viewer’s own project membership on every read and write.
function issueScope(includeArchived: boolean) {
  return `SELECT d.id AS diagram_id, d.head, d.epoch, d.title, s.role, p.id AS project_id, p.name AS project_name
 FROM diagrams d JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
 JOIN projects p ON (s.project_id=p.id OR
   (s.kind IN ('personal','team') AND p.id IN (SELECT id FROM (${memberProjects(includeArchived)}))))
 WHERE d.archived_at IS NULL ${includeArchived ? '' : 'AND p.archived=0'} AND p.importing=0`;
}
export const DIAGRAM_ISSUE_SCOPE = issueScope(false);
// Previously linked diagrams stay visible in read-only projects.
export const READABLE_ISSUE_SCOPE = issueScope(true);

export function editable(role: SpaceRole) {
  return role === 'owner' || role === 'editor';
}

export async function diagramAccess(
  db: D1Database,
  diagramId: string,
  userId: number,
  includeArchived = false
): Promise<DiagramAccess | null> {
  const row = await db
    .prepare(
      `SELECT d.*,s.kind,s.project_id,s.role FROM diagrams d JOIN (${VISIBLE_SPACES}) s
    ON s.id=d.space_id WHERE d.id=? AND (d.archived_at IS NULL OR (?=1 AND s.role='owner'))`
    )
    .bind(userId, diagramId, includeArchived ? 1 : 0)
    .first<Diagram & Pick<AccessibleSpace, 'kind' | 'project_id' | 'role'>>();
  if (!row) return null;
  const { role, ...diagram } = row;
  const canEdit = editable(role) && !diagram.archived_at;
  return {
    ...diagram,
    canEdit,
    canComment: role !== 'viewer' && !diagram.archived_at,
    canManage: role === 'owner',
    canReadSource: canEdit,
  };
}

export async function roomAccess(db: D1Database, diagramId: string, userId: number) {
  const access = await diagramAccess(db, diagramId, userId);
  if (!access) return null;
  const { head, epoch, write_mode, format, canEdit, updated_at } = access;
  return { head, epoch, write_mode, format, canEdit, updated_at };
}

/** Only these columns cross the wire. Internal access checks and object keys stay on the server. */
export function diagramInfo(d: DiagramAccess) {
  const { id, space_id, project_id, kind, title, format, write_mode, epoch, head, created_by, updated_at, archived_at } = d;
  return {
    id,
    space_id,
    project_id,
    kind,
    title,
    format,
    write_mode,
    epoch,
    head,
    created_by,
    updated_at,
    archived_at,
    voting_enabled: !!d.voting_enabled,
  };
}

export function capabilities({ canEdit, canComment, canManage, canReadSource }: DiagramAccess) {
  return { can_edit: canEdit, can_comment: canComment, can_manage: canManage, can_read_source: canReadSource };
}

/** Prevent a partial account deletion before project authorship is cleared. */
export async function ownsDiagramSpace(db: D1Database, userId: number): Promise<boolean> {
  try {
    return !!(await db.prepare('SELECT 1 FROM diagram_spaces WHERE owner_id=? LIMIT 1').bind(userId).first());
  } catch (err) {
    // A deployment which has not installed diagrams yet cannot have an owner.
    if (err instanceof Error && /no such table: (?:main\.)?diagram_spaces\b/i.test(err.message)) return false;
    throw err;
  }
}
