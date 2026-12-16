import { asc, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { hydrateIssuesWithPeople } from '#server/assignees.ts';
import { ANY_CATEGORY_SQL, CATEGORIES_JSON_COLUMN } from '#server/categories.ts';
import { CHECKLIST_COUNT_COLUMNS, CHECKLIST_COUNTS_JOIN } from '#server/checklists.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody, csvEscape, safeJsonParse } from '#server/http.ts';
import { IssueValidationError, PRIORITY_MAP, checkIssueInput, createIssue, mergeCustomFields, visibleCommentsSql } from '#server/issues.ts';
import { buildFtsQuery, containsLikePattern, ensureSearchIndexBackfilled } from '#server/jp-search.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { requireProject } from '#server/projects.ts';
import { customFields as customFieldsTable } from '#server/schema.ts';
import { dueTimeOrderSql, resolveTimes } from '#server/time-of-day.ts';
import type { IssueRow } from '#server/types.ts';

type IssueListItem = IssueRow & {
  project_key: string;
  status_name: string | null;
  status_color: string | null;
  is_closed: number | null;
  issue_type_name: string | null;
  issue_type_color: string | null;
  assignee_name: string | null;
  assignee_handle: string | null;
  assignee_color: string | null;
  creator_name: string | null;
  category_name: string | null;
  category_color: string | null;
  categories_json?: string | null;
  milestone_name: string | null;
  child_count: number;
  child_closed_count: number;
  comment_count: number;
  attachment_count: number;
  star_count: number;
};

// List issues
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;

  const sp = url.searchParams;
  const where = ['i.project_id = ?'];
  const params: (string | number)[] = [project.id];

  const statusParam = sp.get('statusId');
  if (statusParam === 'not_closed') {
    where.push('COALESCE(st.is_closed, 0) = 0');
  } else if (statusParam) {
    const sids = statusParam.split(',').map(Number).filter(Boolean);
    if (sids.length) {
      where.push('i.status_id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(sids));
    }
  }

  for (const [qp, col] of [
    ['issueTypeId', 'i.issue_type_id'],
    ['categoryId', 'i.category_id'],
    ['milestoneId', 'i.milestone_id'],
    ['priorityId', 'i.priority_id'],
  ]) {
    const v = sp.get(qp);
    if (v) {
      const tokens = v.split(',');
      const nums = tokens.map(Number).filter(Boolean);
      const isCategory = col === 'i.category_id';
      const terms = nums.length ? [isCategory ? ANY_CATEGORY_SQL : `${col} IN (SELECT value FROM json_each(?))`] : [];
      // `none` stands for 未設定, as in the cross-project search.
      if (isCategory && tokens.includes('none')) terms.push(`${col} IS NULL`);
      if (terms.length) {
        where.push(`(${terms.join(' OR ')})`);
        if (nums.length) params.push(...Array<string>(isCategory ? 2 : 1).fill(JSON.stringify(nums)));
      }
    }
  }

  const assigneeParam = sp.get('assigneeId');
  if (assigneeParam === 'unassigned') {
    where.push("i.assignee_id IS NULL AND NOT EXISTS (SELECT 1 FROM issue_assignees ia WHERE ia.issue_id = i.id AND ia.role = 'assignee')");
  } else if (assigneeParam) {
    const nums = assigneeParam.split(',').map(Number).filter(Boolean);
    if (nums.length) {
      const jsonNums = JSON.stringify(nums);
      where.push(
        "(i.assignee_id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM issue_assignees ia WHERE ia.issue_id = i.id AND ia.role = 'assignee' AND ia.user_id IN (SELECT value FROM json_each(?))))"
      );
      params.push(jsonNums, jsonNums);
    }
  }

  const reviewerParam = sp.get('reviewerId');
  if (reviewerParam) {
    const nums = reviewerParam.split(',').map(Number).filter(Boolean);
    if (nums.length) {
      where.push(
        "EXISTS (SELECT 1 FROM issue_assignees ia WHERE ia.issue_id = i.id AND ia.role = 'reviewer' AND ia.user_id IN (SELECT value FROM json_each(?)))"
      );
      params.push(JSON.stringify(nums));
    }
  }

  const ballParam = sp.get('ballHolderId');
  if (ballParam === 'unassigned' || ballParam === 'none') {
    where.push('NOT EXISTS (SELECT 1 FROM issue_ball_holders ib WHERE ib.issue_id = i.id AND ib.user_id IS NOT NULL)');
  } else if (ballParam) {
    const nums = ballParam.split(',').map(Number).filter(Boolean);
    if (nums.length) {
      where.push(
        'EXISTS (SELECT 1 FROM issue_ball_holders ib WHERE ib.issue_id = i.id AND ib.user_id IN (SELECT value FROM json_each(?)))'
      );
      params.push(JSON.stringify(nums));
    }
  }

  const parentChild = sp.get('parentChild');
  if (parentChild === 'parent_only') where.push('EXISTS (SELECT 1 FROM issues ch WHERE ch.parent_issue_id = i.id)');
  if (parentChild === 'not_child') where.push('i.parent_issue_id IS NULL');
  if (parentChild === 'child_only') where.push('i.parent_issue_id IS NOT NULL');

  const creatorId = sp.get('creatorId');
  if (creatorId) {
    where.push('i.created_by = ?');
    params.push(Number(creatorId));
  }
  const dueFrom = (sp.get('dueDateFrom') || '').trim();
  const dueTo = (sp.get('dueDateTo') || '').trim();
  if (dueFrom) {
    where.push("i.due_date != '' AND i.due_date >= ?");
    params.push(dueFrom);
  }
  if (dueTo) {
    where.push("i.due_date != '' AND i.due_date <= ?");
    params.push(dueTo);
  }

  const keyword = (sp.get('keyword') || sp.get('q') || '').trim();
  if (keyword) {
    const ftsQuery = buildFtsQuery(keyword, { prefix: true, prefixPhrase: false });
    // The shared index includes internal comments. Links and connectors search only visible text.
    if (ftsQuery !== null && !user.link && !user.connector) {
      await ensureSearchIndexBackfilled(env.DB);
      where.push(
        `i.id IN (
          SELECT m.entity_id
            FROM search_index_fts
            JOIN search_index_meta m ON m.id = search_index_fts.rowid
           WHERE search_index_fts MATCH ? AND m.entity_type = 'issue' AND m.project_id = ?
        )`
      );
      params.push(ftsQuery, project.id);
    } else {
      // A link is not shown the address inbound mail put in a description, so it finds no issue by that description either.
      const unmailed = user.link ? "AND i.description NOT LIKE '%送信元: %'" : '';
      const comments = user.connector
        ? `OR EXISTS (SELECT 1 FROM issue_comments cm WHERE cm.issue_id=i.id ${visibleCommentsSql(user, role)} AND cm.content LIKE ? ESCAPE '\\')`
        : '';
      where.push(
        `(i.issue_key LIKE ? ESCAPE '\\' OR i.summary LIKE ? ESCAPE '\\' OR (i.description LIKE ? ESCAPE '\\' ${unmailed}) ${comments})`
      );
      const like = containsLikePattern(keyword);
      params.push(like, like, like);
      if (comments) params.push(like);
    }
  }

  const sortMap: Record<string, string> = {
    key: 'i.key_id',
    summary: 'i.summary',
    status: 'st.display_order',
    priority: 'i.priority_id',
    assignee: 'u.name',
    created: 'i.created_at',
    updated: 'i.updated_at',
    start_date: 'i.start_date',
    due_date: 'i.due_date',
    issue_type: 'it.display_order',
  };
  const sort = sp.get('sort') ?? '';
  const sortKey = Object.hasOwn(sortMap, sort) ? sort : 'key';
  const sortCol = sortMap[sortKey];
  const orderDir = sp.get('order') === 'asc' ? 'ASC' : 'DESC';
  const timeSort = { start_date: `, i.start_time ${orderDir}`, due_date: `, ${dueTimeOrderSql(orderDir)}` }[sortKey] ?? '';

  const isCsv = sp.get('format') === 'csv';
  if (isCsv && user.link) return error('共有リンクからは出力できません', 403, 'FORBIDDEN');
  // A CSV export holds every matching issue; a page of the list holds at most 500.
  const limit = isCsv ? -1 : Math.min(Math.max(Number(sp.get('limit')) || 100, 1), 500);
  const offset = Math.max(Number(sp.get('offset')) || 0, 0);

  const needsStatusInFilter = statusParam === 'not_closed';
  const countFrom = needsStatusInFilter ? 'FROM issues i LEFT JOIN statuses st ON st.id = i.status_id' : 'FROM issues i';

  if (isCsv) {
    const { id, name, project_id, display_order } = customFieldsTable;
    const cfItem = rawBatchItem(
      env.DB,
      orm(env.DB).select({ id, name }).from(customFieldsTable).where(eq(project_id, project.id)).orderBy(asc(display_order), asc(id))
    );
    const [csvRes, cfRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT i.*, p.project_key,
                st.name as status_name, st.color as status_color, st.is_closed,
                it.name as issue_type_name, it.color as issue_type_color,
                u.name as assignee_name, u.user_id as assignee_handle, u.avatar_color as assignee_color,
                cu.name as creator_name,
                c.name as category_name,
                c.color as category_color,
                ${CATEGORIES_JSON_COLUMN},
                m.name as milestone_name,
                0 as child_count, 0 as child_closed_count, 0 as comment_count, 0 as attachment_count, 0 as star_count
           FROM issues i
           JOIN projects p ON p.id = i.project_id
           LEFT JOIN statuses st ON st.id = i.status_id
           LEFT JOIN issue_types it ON it.id = i.issue_type_id
           LEFT JOIN users u ON u.id = i.assignee_id
           LEFT JOIN users cu ON cu.id = i.created_by
           LEFT JOIN categories c ON c.id = i.category_id
           LEFT JOIN milestones m ON m.id = i.milestone_id
           WHERE ${where.join(' AND ')}
           ORDER BY ${sortCol} ${orderDir}${timeSort}, i.key_id DESC`
      ).bind(...params),
      cfItem.statement,
    ]);
    const issues = await hydrateIssuesWithPeople(env.DB, csvRes.results as IssueListItem[]);
    const customFields = cfItem.rows(cfRes);
    const headers = [
      'キー',
      '種別',
      '件名',
      '詳細',
      '状態',
      '優先度',
      '担当者',
      'カテゴリー',
      'マイルストーン',
      '開始日',
      '期限日',
      '予定時間',
      '実績時間',
      '登録日',
      '更新日',
      ...customFields.map((f) => f.name),
      '開始時刻',
      '期限時刻',
    ];
    const lines = [headers.map(csvEscape).join(',')];
    for (const r of issues) {
      const assigneeText = r.assignees.length > 0 ? r.assignees.map((a) => a.name).join(', ') : r.assignee_name || '';
      const customValues = (customFields.length > 0 ? safeJsonParse(r.custom_fields_json, {}) : {}) as Record<string, unknown>;
      lines.push(
        [
          r.issue_key,
          r.issue_type_name || '',
          r.summary,
          r.description || '',
          r.status_name || '',
          PRIORITY_MAP[r.priority_id] || '中',
          assigneeText,
          r.category_name || '',
          r.milestone_name || '',
          r.start_date || '',
          r.due_date || '',
          r.estimated_hours ?? '',
          r.actual_hours ?? '',
          r.created_at,
          r.updated_at,
          ...customFields.map((f) => customValues[f.id] ?? ''),
          r.start_time,
          r.due_time,
        ]
          .map(csvEscape)
          .join(',')
      );
    }
    return new Response('\ufeff' + lines.join('\r\n'), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${project.project_key}-issues.csv"`,
      },
    });
  }

  const pageJoins: string[] = [];
  if (needsStatusInFilter || sortKey === 'status') pageJoins.push('LEFT JOIN statuses st ON st.id = i.status_id');
  if (sortKey === 'assignee') pageJoins.push('LEFT JOIN users u ON u.id = i.assignee_id');
  if (sortKey === 'issue_type') pageJoins.push('LEFT JOIN issue_types it ON it.id = i.issue_type_id');

  const [countRes, listRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) as total ${countFrom} WHERE ${where.join(' AND ')}`).bind(...params),
    env.DB.prepare(
      `WITH page AS (
         SELECT i.id
           FROM issues i
           ${pageJoins.join('\n           ')}
           WHERE ${where.join(' AND ')}
           ORDER BY ${sortCol} ${orderDir}${timeSort}, i.key_id DESC
           LIMIT ? OFFSET ?
       )
       SELECT i.*, p.project_key,
              st.name as status_name, st.color as status_color, st.is_closed,
              it.name as issue_type_name, it.color as issue_type_color,
              u.name as assignee_name, u.user_id as assignee_handle, u.avatar_color as assignee_color,
              cu.name as creator_name,
              c.name as category_name,
              c.color as category_color,
              ${CATEGORIES_JSON_COLUMN},
              m.name as milestone_name,
              COALESCE(chc.child_count, 0) as child_count,
              COALESCE(chc.child_closed_count, 0) as child_closed_count,
              COALESCE(cmc.comment_count, 0) as comment_count,
              ${user.link ? 0 : 'COALESCE(atc.attachment_count, 0)'} as attachment_count,
              COALESCE(src.star_count, 0) as star_count,
              ${CHECKLIST_COUNT_COLUMNS}
         FROM page
         -- Keep the limited page first, even when the outer ORDER BY matches a global issues index.
         CROSS JOIN issues i ON i.id = page.id
         JOIN projects p ON p.id = i.project_id
         LEFT JOIN statuses st ON st.id = i.status_id
         LEFT JOIN issue_types it ON it.id = i.issue_type_id
         LEFT JOIN users u ON u.id = i.assignee_id
         LEFT JOIN users cu ON cu.id = i.created_by
         LEFT JOIN categories c ON c.id = i.category_id
         LEFT JOIN milestones m ON m.id = i.milestone_id
         LEFT JOIN (
           SELECT ch.parent_issue_id,
                  COUNT(*) as child_count,
                  SUM(CASE WHEN COALESCE(cst.is_closed, 0) = 1 THEN 1 ELSE 0 END) as child_closed_count
             FROM issues ch
             LEFT JOIN statuses cst ON cst.id = ch.status_id
             WHERE ch.parent_issue_id IN (SELECT id FROM page)
             GROUP BY ch.parent_issue_id
         ) chc ON chc.parent_issue_id = i.id
         LEFT JOIN (
           SELECT issue_id, COUNT(*) as comment_count
             FROM issue_comments cm
             WHERE issue_id IN (SELECT id FROM page) ${visibleCommentsSql(user, role)}
             GROUP BY issue_id
         ) cmc ON cmc.issue_id = i.id
         LEFT JOIN (
           SELECT issue_id, COUNT(*) as attachment_count
             FROM attachments
             WHERE issue_id IN (SELECT id FROM page)
             GROUP BY issue_id
         ) atc ON atc.issue_id = i.id
         LEFT JOIN (
           SELECT target_id, COUNT(*) as star_count
             FROM stars
             WHERE target_type = 'issue' AND target_id IN (SELECT id FROM page)
             GROUP BY target_id
         ) src ON src.target_id = i.id
         ${CHECKLIST_COUNTS_JOIN}
         ORDER BY ${sortCol} ${orderDir}${timeSort}, i.key_id DESC`
    ).bind(...params, limit, offset),
  ]);

  const countRow = countRes.results[0] as { total: number } | undefined;
  const issues = await hydrateIssuesWithPeople(env.DB, listRes.results as IssueListItem[]);

  return json({ issues, total: countRow?.total || 0, limit, offset });
});

// Create issue
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;

  const body = await parseBody(request);
  if (!String(body.summary || '').trim()) return error('件名を入力してください', 400);
  const times = resolveTimes({}, body);
  if (times.error !== null) return error(times.error.message, 400, times.error.code);
  const checked = await checkIssueInput(env.DB, project.id, body);
  if (checked.error !== null) return error(checked.error, 400);
  const customFields = await mergeCustomFields(env.DB, project.id, body.custom_fields, {});
  if (customFields.error !== null) return error(customFields.error, 400);
  const origin = new URL(request.url).origin;
  try {
    const issue = await createIssue(env, ctx, user, project, checked.input, origin, customFields.values, times.value);
    return json({ issue }, 201);
  } catch (err) {
    if (err instanceof IssueValidationError) return error(err.message, 400);
    throw err;
  }
});
