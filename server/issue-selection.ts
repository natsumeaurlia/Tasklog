import type { AuthUser } from './types.ts';

export type IssueQuery = { sql: string; params: (number | string)[] };

// When the candidate set is small, use primary keys. Otherwise visit the
// permitted projects first so invisible projects' issues never enter the scan.
export const FROM_ISSUES = 'FROM issues i JOIN projects p ON p.id=i.project_id';
export const FROM_PROJECTS = 'FROM projects p CROSS JOIN issues i ON i.project_id=p.id';

const ID_LIST = 'IN (SELECT value FROM json_each(?))';

// Include the primary assignee even when there is no issue_assignees row.
function assignmentIds(filter: '= ?' | typeof ID_LIST) {
  return `SELECT id FROM issues WHERE assignee_id ${filter}
     UNION ALL SELECT issue_id FROM issue_assignees WHERE user_id ${filter} AND role='assignee'`;
}
export const ASSIGNED_ISSUE_IDS = assignmentIds(ID_LIST);
export const ASSIGNED_TO_USER = `(i.assignee_id = ? OR EXISTS (SELECT 1 FROM issue_assignees ia
  WHERE ia.issue_id = i.id AND ia.role = 'assignee' AND ia.user_id = ?))`;

export function assignmentCandidates(viewer: AuthUser, id = viewer.id): IssueQuery | undefined {
  return viewer.role === 'admin' && !viewer.link ? { sql: assignmentIds('= ?'), params: [id, id] } : undefined;
}

export const PROJECT_PEOPLE = {
  assignee: `(i.assignee_id ${ID_LIST} OR EXISTS (SELECT 1 FROM issue_assignees ia
    WHERE ia.issue_id = i.id AND ia.role = 'assignee' AND ia.user_id ${ID_LIST}))`,
  reviewer: `EXISTS (SELECT 1 FROM issue_assignees ia WHERE ia.issue_id = i.id AND ia.role = 'reviewer' AND ia.user_id ${ID_LIST})`,
  ballHolder: `EXISTS (SELECT 1 FROM issue_ball_holders ib WHERE ib.issue_id = i.id AND ib.user_id ${ID_LIST})`,
};

// Keep the indexed lookup bounded even if one person is assigned most of the
// workspace. Duplicates can only cause an earlier switch to the full filter.
const CANDIDATE_LIMIT = 500;

/**
 * A single D1 statement for a page or one aggregate row. LIMIT 0 skips the
 * unused SELECT entirely. Both paths retain the full WHERE, including access,
 * and the same ordering. Candidate IDs never grant access or cap the result.
 * Place the restriction after the other bound parameters in the SELECT.
 */
export function selectIssueRows({
  select,
  params,
  candidates,
  limit,
  offset = 0,
  pageOrder,
}: {
  select: (restriction: string) => string;
  params: IssueQuery['params'];
  candidates?: IssueQuery;
  limit?: number;
  offset?: number;
  /** SQL over projected columns of i. Omit for aggregates and ID sets sorted by a caller's outer query. */
  pageOrder?: string;
}): IssueQuery {
  const order = pageOrder ? ' ORDER BY ' + pageOrder : '';
  // Both plans and the probe must fit in D1's 100-parameter budget.
  if (!candidates || 2 * (params.length + candidates.params.length + 2) > 100) {
    const sql = select('') + order;
    return limit === undefined ? { sql, params } : { sql: sql + ' LIMIT ? OFFSET ?', params: [...params, limit, offset] };
  }
  const branch = (small: boolean) => `SELECT * FROM (
    ${select(small ? `AND i.id IN (${candidates.sql})` : '')}${order}
    LIMIT CASE WHEN (SELECT fits FROM probe) = ${small ? 1 : 0} THEN ? ELSE 0 END OFFSET ?
  )`;
  const page = [limit ?? 1, offset];
  // UNION ALL does not promise the order of its inputs. Reorder only the bounded result page.
  const union = `${branch(true)} UNION ALL ${branch(false)}`;
  return {
    sql: `WITH probe(fits) AS MATERIALIZED (SELECT NOT EXISTS (${candidates.sql} LIMIT 1 OFFSET ${CANDIDATE_LIMIT}))
           ${order ? `SELECT * FROM (${union}) i${order}` : union}`,
    params: [...candidates.params, ...params, ...candidates.params, ...page, ...params, ...page],
  };
}
