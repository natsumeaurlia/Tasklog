import { and, count, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { isReaction, REACTIONS, type CommentReaction } from '../../../../spec/comment-reactions.ts';
import { applyPeopleHydration, hydrateIssuesWithPeople, peopleHydrationStatements } from '#server/assignees.ts';
import { CATEGORIES_JSON_COLUMN } from '#server/categories.ts';
import { CHECKLIST_COUNT_COLUMNS, CHECKLIST_COUNTS_JOIN, checklistsFromResult, checklistsStatement } from '#server/checklists.ts';
import { apiContext, apiNotFound } from '#server/context.ts';
import { recordActivity } from '#server/db.ts';
import { deleteWithFiles } from '#server/files.ts';
import { error, json, nowSql, safeJsonParse } from '#server/http.ts';
import { requireIssue, updateIssue, visibleCommentsSql } from '#server/issues.ts';
import { deleteSearchIndex } from '#server/jp-search.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { listedFiles } from '#server/project-share.ts';
import { connectorWriteWhere, hidesInternal, visibleProjects } from '#server/projects.ts';
import { releasesForIssue } from '#server/releases.ts';
import { githubEventIssues, githubEvents, issueWatchers, issues, stars, users } from '#server/schema.ts';
import type { AttachmentRow, IssueCommentRow, IssueRow } from '#server/types.ts';
import { dispatchProjectWebhooks } from '#server/webhooks.ts';

type StatusAndTypeColumns = {
  status_name: string | null;
  status_color: string | null;
  issue_type_name: string | null;
  issue_type_color: string | null;
};

type IssueDetail = IssueRow &
  StatusAndTypeColumns & {
    project_key: string;
    project_name: string;
    is_closed: number | null;
    assignee_name: string | null;
    assignee_handle: string | null;
    assignee_color: string | null;
    creator_name: string | null;
    creator_handle: string | null;
    creator_color: string | null;
    category_name: string | null;
    categories_json?: string | null;
    milestone_name: string | null;
  };

type IssueCommentItem = IssueCommentRow & {
  user_name: string | null;
  user_handle: string | null;
  user_color: string | null;
  star_count: number;
  via_connector: number;
  reactions_json: string;
};

function withReactions({ reactions_json, ...comment }: IssueCommentItem) {
  const saved: CommentReaction[] = safeJsonParse(reactions_json, []);
  const reactions = saved.filter((r) => isReaction(r.emoji)).map((r) => ({ ...r, label: REACTIONS[r.emoji] }));
  return { ...comment, reactions };
}

type ChildIssueItem = IssueRow &
  StatusAndTypeColumns & {
    is_closed: number | null;
    assignee_name: string | null;
    assignee_handle: string | null;
    assignee_color: string | null;
    creator_name: string | null;
    category_name: string | null;
    categories_json?: string | null;
    milestone_name: string | null;
  };

type RelationItem = Pick<IssueRow, 'id' | 'issue_key' | 'summary'> & StatusAndTypeColumns & { relation_id: number; relation_type: string };

// GET /api/issues/:keyOrId
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;

  const common = [
    env.DB.prepare(
      `SELECT i.*, p.project_key, p.name as project_name,
              st.name as status_name, st.color as status_color, st.is_closed,
              it.name as issue_type_name, it.color as issue_type_color,
              u.name as assignee_name, u.user_id as assignee_handle, u.avatar_color as assignee_color,
              cu.name as creator_name, cu.user_id as creator_handle, cu.avatar_color as creator_color,
              c.name as category_name,
              ${CATEGORIES_JSON_COLUMN},
              m.name as milestone_name
       FROM issues i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       LEFT JOIN users u ON u.id = i.assignee_id
       LEFT JOIN users cu ON cu.id = i.created_by
       LEFT JOIN categories c ON c.id = i.category_id
       LEFT JOIN milestones m ON m.id = i.milestone_id
       WHERE i.id = ?`
    ).bind(issue.id),
    env.DB.prepare(
      `SELECT cm.*, u.name as user_name, u.user_id as user_handle, u.avatar_color as user_color,
              COALESCE(sc.star_count, 0) as star_count,
              EXISTS (SELECT 1 FROM activities a WHERE a.comment_id = cm.id
                AND CASE WHEN json_valid(a.content_json) THEN json_extract(a.content_json, '$.via_connector') END) AS via_connector,
              CASE WHEN ? THEN '[]' ELSE (
                SELECT json_group_array(json_object('emoji', r.emoji, 'user_name', ru.name, 'mine', r.user_id = ?))
                FROM comment_reactions r JOIN users ru ON ru.id = r.user_id WHERE r.comment_id = cm.id
              ) END AS reactions_json
       FROM issue_comments cm
       LEFT JOIN users u ON u.id = cm.created_by
       LEFT JOIN (
         SELECT target_id, COUNT(*) AS star_count
         FROM stars
         WHERE target_type = 'comment' AND target_id IN (SELECT id FROM issue_comments WHERE issue_id = ?)
         GROUP BY target_id
       ) sc ON sc.target_id = cm.id
       WHERE cm.issue_id = ? ${visibleCommentsSql(user, role)}
       ORDER BY cm.created_at ASC, cm.id ASC`
    ).bind(Number(Boolean(user.link)), user.id, issue.id, issue.id),
  ];
  const [people, ball] = peopleHydrationStatements(env.DB, JSON.stringify([issue.id]));
  if (user.connector) {
    const [row, comments, roles, holders] = await env.DB.batch([...common, people, ball]);
    const detail = row.results[0] as IssueDetail | undefined;
    if (!detail) return apiNotFound(c);
    const [item] = await applyPeopleHydration(env.DB, [detail], [roles, holders, null]);
    return json({ issue: item, comments: (comments.results as IssueCommentItem[]).map(withReactions) });
  }

  // An issue can point at one of another project; its key and summary are shown only to a reader who can open that project.
  const visible = visibleProjects(user, 'i.project_id');
  const watchers = rawBatchItem(
    env.DB,
    orm(env.DB)
      .select({ user_id: issueWatchers.user_id, name: users.name, avatar_color: users.avatar_color })
      .from(issueWatchers)
      .innerJoin(users, eq(users.id, issueWatchers.user_id))
      .where(eq(issueWatchers.issue_id, issue.id))
  );
  const starCount = rawBatchItem(
    env.DB,
    orm(env.DB)
      .select({ c: count().as('c') })
      .from(stars)
      .where(and(eq(stars.target_type, 'issue'), eq(stars.target_id, issue.id)))
  );
  const events = rawBatchItem(
    env.DB,
    orm(env.DB)
      .select(getTableColumns(githubEvents))
      .from(githubEventIssues)
      .innerJoin(githubEvents, eq(githubEvents.id, githubEventIssues.event_id))
      .where(and(eq(githubEventIssues.project_id, issue.project_id), eq(githubEventIssues.issue_key, sql`UPPER(${issue.issue_key})`)))
      .orderBy(desc(githubEvents.created_at))
      .limit(20)
  );
  const stmts: D1PreparedStatement[] = [
    ...common,
    env.DB.prepare(
      `WITH page AS (SELECT id FROM issues WHERE parent_issue_id = ?)
       SELECT i.*, st.name as status_name, st.color as status_color, st.is_closed,
              it.name as issue_type_name, it.color as issue_type_color,
              u.name as assignee_name, u.user_id as assignee_handle, u.avatar_color as assignee_color,
              cu.name as creator_name, c.name as category_name, ${CATEGORIES_JSON_COLUMN}, m.name as milestone_name, ${CHECKLIST_COUNT_COLUMNS}
       FROM issues i
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       LEFT JOIN users u ON u.id = i.assignee_id
       LEFT JOIN users cu ON cu.id = i.created_by
       LEFT JOIN categories c ON c.id = i.category_id
       LEFT JOIN milestones m ON m.id = i.milestone_id
       ${CHECKLIST_COUNTS_JOIN}
       WHERE i.parent_issue_id = ? AND ${visible.sql}
       ORDER BY i.key_id ASC`
    ).bind(issue.id, issue.id, ...visible.params),
    env.DB.prepare(
      `SELECT a.*, u.name as uploader_name
       FROM attachments a LEFT JOIN users u ON u.id = a.uploaded_by
       WHERE a.issue_id = ? ORDER BY a.created_at DESC`
    ).bind(issue.id),
    watchers.statement,
    starCount.statement,
    events.statement,
    env.DB.prepare(
      `SELECT r.id as relation_id, r.relation_type, i.id, i.issue_key, i.summary,
              st.name as status_name, st.color as status_color,
              it.name as issue_type_name, it.color as issue_type_color
       FROM issue_relations r
       JOIN issues i ON i.id = r.related_issue_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       WHERE r.issue_id = ? AND ${visible.sql}
       UNION ALL
       SELECT r.id as relation_id, r.relation_type, i.id, i.issue_key, i.summary,
              st.name as status_name, st.color as status_color,
              it.name as issue_type_name, it.color as issue_type_color
       FROM issue_relations r
       JOIN issues i ON i.id = r.issue_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       WHERE r.related_issue_id = ? AND r.issue_id != r.related_issue_id AND ${visible.sql}`
    ).bind(issue.id, ...visible.params, issue.id, ...visible.params),
  ];
  const checklistIdx = stmts.push(checklistsStatement(env.DB, issue.id)) - 1;
  const muteIdx =
    stmts.push(
      env.DB.prepare('SELECT 1 AS muted FROM issue_notification_mutes WHERE issue_id = ? AND user_id = ?').bind(issue.id, user.id)
    ) - 1;
  const parentIdx = issue.parent_issue_id
    ? stmts.push(
        env.DB.prepare(`SELECT i.id, i.issue_key, i.summary FROM issues i WHERE i.id = ? AND ${visible.sql}`).bind(
          issue.parent_issue_id,
          ...visible.params
        )
      ) - 1
    : -1;
  const releaseIndex = user.link || hidesInternal(user, role) ? -1 : stmts.push(releasesForIssue(env.DB, issue.project_id, issue.id)) - 1;
  const hydrationStart = stmts.length;
  stmts.push(people, ball);
  if (!user.link) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO recently_viewed (user_id, target_type, target_id, viewed_at)
       SELECT ?, 'issue', id, ? FROM issues WHERE id = ?
       ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET viewed_at = excluded.viewed_at
       WHERE recently_viewed.viewed_at <> excluded.viewed_at`
      ).bind(user.id, nowSql(), issue.id)
    );
  }

  const batchRes = await env.DB.batch(stmts);
  const detail = batchRes[0].results[0] as IssueDetail | undefined;
  if (!detail) return apiNotFound(c);
  const comments = batchRes[1].results as IssueCommentItem[];
  const children = batchRes[2].results as ChildIssueItem[];
  const attachments = batchRes[3].results as (AttachmentRow & { uploader_name: string | null })[];
  const watcherList = watchers.rows(batchRes[4]);
  const starRow = starCount.rows(batchRes[5]).at(0);
  const ghEvents = events.rows(batchRes[6]);
  const relations = batchRes[7].results as RelationItem[];
  const checklists = checklistsFromResult(batchRes[checklistIdx]);
  const isMuted = batchRes[muteIdx].results.length > 0;
  const parent =
    parentIdx !== -1 ? ((batchRes[parentIdx].results[0] as Pick<IssueRow, 'id' | 'issue_key' | 'summary'> | undefined) ?? null) : null;

  const [[hydratedDetail], hydratedChildren] = await Promise.all([
    applyPeopleHydration(env.DB, [detail], [batchRes[hydrationStart], batchRes[hydrationStart + 1], null]),
    children.length > 0 ? hydrateIssuesWithPeople(env.DB, children) : Promise.resolve([]),
  ]);

  return json({
    issue: {
      ...hydratedDetail,
      custom_fields: safeJsonParse(hydratedDetail.custom_fields_json, {}),
      star_count: starRow?.c || 0,
      is_watching: watcherList.some((w) => w.user_id === user.id),
      is_muted: isMuted,
    },
    comments: comments.map((cm) => ({
      ...withReactions(cm),
      change_log: safeJsonParse(cm.change_log_json, []),
    })),
    children: hydratedChildren,
    checklists,
    parent,
    attachments: listedFiles(c, attachments, hydratedDetail.description, ...comments.map((cm) => cm.content)),
    watchers: user.link ? [] : watcherList,
    githubEvents: user.link ? [] : ghEvents,
    ...(releaseIndex < 0 ? {} : { releases: batchRes[releaseIndex].results }),
    relations,
  });
});

// PATCH /api/issues/:keyOrId
export const PATCH = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;
  return updateIssue(request, env, ctx, user, issue, role);
});

// DELETE /api/issues/:keyOrId
export const DELETE = defineHandler(async (c) => {
  const { env, ctx } = apiContext(c);
  const { denied, user, issue } = await requireIssue(c);
  if (denied) return denied;

  const target = and(eq(issues.issue_key, issue.issue_key), connectorWriteWhere(user, issue.project_id));
  if (!(await deleteWithFiles(env, 'issue_id', issue.id, target)))
    return error('課題が変更されました。再度確認してください。', 409, 'CONFLICT');
  await deleteSearchIndex(env.DB, 'issue', issue.id);
  await recordActivity(env.DB, {
    projectId: issue.project_id,
    type: 4,
    content: { issue_key: issue.issue_key, summary: issue.summary },
    userId: user.id,
  });
  dispatchProjectWebhooks(env, ctx, {
    projectId: issue.project_id,
    event: 'issue.deleted',
    actor: user,
    payload: { issue_key: issue.issue_key, summary: issue.summary },
  });
  return json({ ok: true });
});
