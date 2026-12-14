import { and, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { RESOLUTIONS } from '#server/db.ts';
import { csvUnguard, json, error, parseBody, nowSql } from '#server/http.ts';
import { checkCustomFields, PRIORITY_MAP } from '#server/issues.ts';
import type { CustomFieldValues } from '#server/issues.ts';
import { insertEach, orm, rawBatchItem } from '#server/orm.ts';
import { requireProject } from '#server/projects.ts';
import { customFields, issues, issueTypes, milestones, projectMembers, projects, users } from '#server/schema.ts';
import { isIssueDate, isTimeOfDay } from '#server/time-of-day.ts';
import type { CategoryRow, StatusRow } from '#server/types.ts';

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && clean[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // A Tasklog export puts `'` before text that starts like a formula.
  return rows.map((cells) => cells.map(csvUnguard));
}

/** Accepted header names for each issue column (Japanese and English). */
const COLUMNS = {
  key: ['キー', 'Key', 'key', 'issue_key'],
  summary: ['件名', 'Summary', 'summary'],
  description: ['詳細', 'Description', 'description'],
  type: ['種別', 'Issue Type', 'issue_type'],
  status: ['状態', 'Status', 'status'],
  priority: ['優先度', 'Priority', 'priority'],
  resolution: ['完了理由', 'Resolution', 'resolution'],
  assignee: ['担当者', 'Assignee', 'assignee'],
  category: ['カテゴリー', 'カテゴリー名', 'Category', 'category'],
  milestone: ['マイルストーン', 'Milestone', 'milestone'],
  start: ['開始日', 'Start Date', 'start_date'],
  due: ['期限日', 'Due Date', 'due_date'],
  estimated: ['予定時間', 'Estimated Hours', 'estimated_hours'],
  actual: ['実績時間', 'Actual Hours', 'actual_hours'],
  parent: ['親課題', '親課題キー', 'Parent Issue', 'parent_issue_key'],
};

/** `2024/1/5` or `2024-01-05 10:00` as `2024-01-05`; null when the text is not a date. */
function csvDate(text: string): string | null {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(text);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}

/** `9:30` or `09:30:00` as `09:30`; null when the text is not a time of day. */
function csvTime(text: string): string | null {
  const m = /^(\d{1,2}):(\d{2})(?::[0-5]\d)?$/.exec(text);
  const time = m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
  return isTimeOfDay(time) ? time : null;
}

// Import a CSV of issues into an existing project
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const csvText = String(body.csv || '');
  if (!csvText.trim()) return error('CSVデータを入力してください', 400);

  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return error('CSVにデータ行がありません', 400);

  const header = rows[0].map((h) => h.trim());
  const col = Object.fromEntries(Object.entries(COLUMNS).map(([k, names]) => [k, header.findIndex((h) => names.includes(h))])) as Record<
    keyof typeof COLUMNS,
    number
  >;
  if (col.summary === -1) return error('CSVに「件名」または「Summary」列が必要です', 400);

  const db = env.DB;
  const q = orm(db);
  const typeItem = rawBatchItem(
    db,
    q
      .select({ id: issueTypes.id, name: issueTypes.name })
      .from(issueTypes)
      .where(eq(issueTypes.project_id, project.id))
      .orderBy(issueTypes.display_order)
  );
  const milestoneItem = rawBatchItem(
    db,
    q.select({ id: milestones.id, name: milestones.name }).from(milestones).where(eq(milestones.project_id, project.id))
  );
  const memberItem = rawBatchItem(
    db,
    q
      .select({ id: users.id, name: users.name, user_id: users.user_id })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.user_id))
      .where(eq(projectMembers.project_id, project.id))
  );
  const fieldItem = rawBatchItem(
    db,
    q.select().from(customFields).where(eq(customFields.project_id, project.id)).orderBy(customFields.display_order, customFields.id)
  );
  const [types, statuses, categories, milestoneRes, members, cfRes] = await db.batch([
    typeItem.statement,
    db.prepare('SELECT id, name FROM statuses WHERE project_id = ? ORDER BY display_order').bind(project.id),
    db.prepare('SELECT id, name FROM categories WHERE project_id = ?').bind(project.id),
    milestoneItem.statement,
    memberItem.statement,
    fieldItem.statement,
  ]);
  const typeRows = typeItem.rows(types);
  const statusRows = statuses.results as Pick<StatusRow, 'id' | 'name'>[];
  const categoryRows = categories.results as Pick<CategoryRow, 'id' | 'name'>[];
  const milestoneRows = milestoneItem.rows(milestoneRes);
  const memberRows = memberItem.rows(members);
  const cfRows = fieldItem.rows(cfRes);
  const byName = <T extends { id: number; name: string }>(list: T[]) => new Map(list.map((x) => [x.name, x.id]));
  const typeIds = byName(typeRows);
  const statusIds = byName(statusRows);
  const categoryIds = byName(categoryRows);
  const milestoneIds = byName(milestoneRows);
  const memberIds = new Map(memberRows.flatMap((m) => [[m.name, m.id] as const, [m.user_id, m.id] as const]));
  const priorityIds = new Map([
    ...Object.entries(PRIORITY_MAP).map(([id, name]) => [name, Number(id)] as const),
    ['High', 2],
    ['Normal', 3],
    ['Low', 4],
  ]);
  const resolutionIds = new Map(RESOLUTIONS.map((r) => [r.name, r.id]));
  const fieldColumns = cfRows.map((f) => ({ field: f, at: header.indexOf(f.name) })).filter((f) => f.at !== -1);
  // A project export puts the times last, after a custom field that may bear the same name.
  const fieldAt = new Set(fieldColumns.map((f) => f.at));
  const timeAt = (names: string[]) => header.findLastIndex((h, i) => names.includes(h) && !fieldAt.has(i));
  const timeCol = { start: timeAt(['開始時刻', 'Start Time', 'start_time']), due: timeAt(['期限時刻', 'Due Time', 'due_time']) };

  // Values that cannot be used are left empty and reported once per column and value.
  const unmatched = new Map<string, number>();
  const miss = (label: string, value: string, reason = 'このプロジェクトにない') => {
    const what = `${label}「${value}」は${reason}ため空欄にしました`;
    unmatched.set(what, (unmatched.get(what) ?? 0) + 1);
  };
  const pick = (r: string[], at: number) => (at === -1 ? '' : (r[at] || '').trim());
  const lookup = (r: string[], at: number, ids: Map<string, number>, label: string) => {
    const value = pick(r, at);
    if (!value) return null;
    // A cell may list several comma-separated categories; the first one this project knows is used.
    const id =
      value
        .split(/\s*,\s*/)
        .map((v) => ids.get(v))
        .find((v) => v !== undefined) ?? ids.get(value);
    if (id === undefined) miss(label, value);
    return id ?? null;
  };
  const date = (r: string[], at: number, label: string) => {
    const value = pick(r, at);
    if (!value) return '';
    const d = csvDate(value);
    if (d === null) miss(label, value, '日付として読めない');
    return d ?? '';
  };
  const hours = (r: string[], at: number, label: string) => {
    const value = pick(r, at);
    if (!value) return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) miss(label, value, '時間として読めない');
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const time = (r: string[], at: number, dateAt: number, label: string) => {
    const value = pick(r, at);
    if (!value) return '';
    const t = csvTime(value);
    const dated = isIssueDate(csvDate(pick(r, dateAt)));
    if (t === null) miss(label, value, '時刻として読めない');
    else if (!dated) miss(label, value, `${label.replace('時刻', '日')}が無い`);
    return (dated && t) || '';
  };

  const skipped: string[] = [];
  const prepared = [];
  for (const [i, r] of rows.slice(1).entries()) {
    const summary = pick(r, col.summary);
    if (!summary) continue;
    const input: Record<string, string> = {};
    for (const f of fieldColumns) input[String(f.field.id)] = r[f.at] || '';
    const fields = checkCustomFields(cfRows, input, {});
    if (fields.error !== null) {
      skipped.push(`${i + 2}行目「${summary}」: ${fields.error}`);
      continue;
    }
    prepared.push({
      id: 0,
      oldKey: pick(r, col.key),
      parentKey: pick(r, col.parent),
      values: {
        issue_type_id: lookup(r, col.type, typeIds, '種別') ?? typeRows.at(0)?.id ?? null,
        summary,
        description: col.description === -1 ? '' : r[col.description] || '',
        status_id: lookup(r, col.status, statusIds, '状態') ?? statusRows.at(0)?.id ?? null,
        priority_id: lookup(r, col.priority, priorityIds, '優先度') ?? 3,
        resolution_id: lookup(r, col.resolution, resolutionIds, '完了理由'),
        assignee_id: lookup(r, col.assignee, memberIds, '担当者'),
        category_id: lookup(r, col.category, categoryIds, 'カテゴリー'),
        milestone_id: lookup(r, col.milestone, milestoneIds, 'マイルストーン'),
        start_date: date(r, col.start, '開始日'),
        due_date: date(r, col.due, '期限日'),
        estimated_hours: hours(r, col.estimated, '予定時間'),
        actual_hours: hours(r, col.actual, '実績時間'),
        custom_fields_json: JSON.stringify(fields.values satisfies CustomFieldValues),
        start_time: time(r, timeCol.start, col.start, '開始時刻'),
        due_time: time(r, timeCol.due, col.due, '期限時刻'),
      },
    });
  }

  const now = nowSql();
  const newIds = new Map<string, number>();
  if (prepared.length > 0) {
    // Reserve the keys in one step so a concurrent issue cannot take one of them.
    // A project deleted in between still fails on null.
    const [reserved = null] = await q
      .update(projects)
      .set({ issue_seq: sql`${projects.issue_seq} + ${prepared.length}`, updated_at: now })
      .where(eq(projects.id, project.id))
      .returning({ issue_seq: projects.issue_seq });
    let seq = reserved!.issue_seq - prepared.length;
    const stamps = { created_by: user.id, updated_by: user.id, created_at: now, updated_at: now };
    const insertIssue = insertEach(db, issues);
    const insertRes = await db.batch(
      prepared.map((row) => {
        seq++;
        return insertIssue({ project_id: project.id, key_id: seq, issue_key: `${project.project_key}-${seq}`, ...row.values, ...stamps });
      })
    );
    prepared.forEach((row, idx) => {
      row.id = insertRes[idx].meta.last_row_id;
      if (row.oldKey) newIds.set(row.oldKey, row.id);
    });
  }

  // A parent named by the CSV's own key column, or an issue already in the project.
  const parentProblems: string[] = [];
  const unresolvedKeys = [...new Set(prepared.map((r) => r.parentKey).filter((k) => k && !newIds.has(k)))];
  const existingParents = new Map<string, number>();
  if (unresolvedKeys.length > 0 && project.subtasking_enabled) {
    const results = await q
      .select({ id: issues.id, issue_key: issues.issue_key })
      .from(issues)
      .where(
        and(eq(issues.project_id, project.id), sql`${issues.issue_key} IN (SELECT value FROM json_each(${JSON.stringify(unresolvedKeys)}))`)
      );
    for (const r of results) existingParents.set(r.issue_key, r.id);
  }
  const parentUpdates = [];
  for (const row of prepared) {
    if (!row.parentKey) continue;
    if (!project.subtasking_enabled) {
      parentProblems.push(`親課題「${row.parentKey}」を設定できませんでした: このプロジェクトでは親子課題を使用しない設定になっています`);
      continue;
    }
    const parentId = newIds.get(row.parentKey) ?? existingParents.get(row.parentKey);
    if (parentId === undefined) {
      parentProblems.push(`親課題「${row.parentKey}」を設定できませんでした: 親課題がこのプロジェクトにありません`);
      continue;
    }
    if (parentId === row.id) {
      parentProblems.push(`親課題「${row.parentKey}」を設定できませんでした: この課題自身やその子課題は親課題にできません`);
      continue;
    }
    parentUpdates.push(q.update(issues).set({ parent_issue_id: parentId }).where(eq(issues.id, row.id)));
  }
  if (parentUpdates.length > 0) {
    const [first, ...rest] = parentUpdates;
    await q.batch([first, ...rest]);
  }

  const read = new Set([...Object.values(col), ...Object.values(timeCol), ...fieldColumns.map((f) => f.at)]);
  const ignoredColumns = header.filter((h, i) => h && !read.has(i));
  const warnings = [...skipped, ...parentProblems, ...[...unmatched].map(([what, n]) => `${what}（${n}件）`)];
  return json({ ok: true, imported: prepared.length, skipped: skipped.length, warnings, ignoredColumns }, 201);
});
