import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { RESOLUTIONS } from '#server/db.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { checkCustomFields, PRIORITY_MAP } from '#server/issues.ts';
import type { CustomFieldValues } from '#server/issues.ts';
import { requireProject } from '#server/projects.ts';
import { isIssueDate, isTimeOfDay } from '#server/time-of-day.ts';
import type { CategoryRow, CustomFieldRow, IssueTypeRow, MilestoneRow, ProjectRow, StatusRow, UserRow } from '#server/types.ts';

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
  return rows;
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
  const [types, statuses, categories, milestones, members, customFields] = await db.batch([
    db.prepare('SELECT id, name FROM issue_types WHERE project_id = ? ORDER BY display_order').bind(project.id),
    db.prepare('SELECT id, name FROM statuses WHERE project_id = ? ORDER BY display_order').bind(project.id),
    db.prepare('SELECT id, name FROM categories WHERE project_id = ?').bind(project.id),
    db.prepare('SELECT id, name FROM milestones WHERE project_id = ?').bind(project.id),
    db
      .prepare('SELECT u.id, u.name, u.user_id FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ?')
      .bind(project.id),
    db.prepare('SELECT * FROM custom_fields WHERE project_id = ? ORDER BY display_order, id').bind(project.id),
  ]);
  const typeRows = types.results as Pick<IssueTypeRow, 'id' | 'name'>[];
  const statusRows = statuses.results as Pick<StatusRow, 'id' | 'name'>[];
  const categoryRows = categories.results as Pick<CategoryRow, 'id' | 'name'>[];
  const milestoneRows = milestones.results as Pick<MilestoneRow, 'id' | 'name'>[];
  const memberRows = members.results as Pick<UserRow, 'id' | 'name' | 'user_id'>[];
  const cfRows = customFields.results as CustomFieldRow[];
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
      values: [
        lookup(r, col.type, typeIds, '種別') ?? typeRows.at(0)?.id ?? null,
        summary,
        col.description === -1 ? '' : r[col.description] || '',
        lookup(r, col.status, statusIds, '状態') ?? statusRows.at(0)?.id ?? null,
        lookup(r, col.priority, priorityIds, '優先度') ?? 3,
        lookup(r, col.resolution, resolutionIds, '完了理由'),
        lookup(r, col.assignee, memberIds, '担当者'),
        lookup(r, col.category, categoryIds, 'カテゴリー'),
        lookup(r, col.milestone, milestoneIds, 'マイルストーン'),
        date(r, col.start, '開始日'),
        date(r, col.due, '期限日'),
        hours(r, col.estimated, '予定時間'),
        hours(r, col.actual, '実績時間'),
        JSON.stringify(fields.values satisfies CustomFieldValues),
        time(r, timeCol.start, col.start, '開始時刻'),
        time(r, timeCol.due, col.due, '期限時刻'),
      ],
    });
  }

  const now = nowSql();
  const newIds = new Map<string, number>();
  if (prepared.length > 0) {
    // Reserve the keys in one step so a concurrent issue cannot take one of them.
    const reserved = await db
      .prepare('UPDATE projects SET issue_seq = issue_seq + ?, updated_at = ? WHERE id = ? RETURNING issue_seq')
      .bind(prepared.length, now, project.id)
      .first<Pick<ProjectRow, 'issue_seq'>>();
    let seq = reserved!.issue_seq - prepared.length;
    const insertRes = await db.batch(
      prepared.map((row) => {
        seq++;
        return db
          .prepare(
            `INSERT INTO issues (project_id, key_id, issue_key, issue_type_id, summary, description, status_id, priority_id, resolution_id,
               assignee_id, category_id, milestone_id, start_date, due_date, estimated_hours, actual_hours, custom_fields_json,
               start_time, due_time, created_by, updated_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(project.id, seq, `${project.project_key}-${seq}`, ...row.values, user.id, user.id, now, now);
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
    const { results } = await db
      .prepare('SELECT id, issue_key FROM issues WHERE project_id = ? AND issue_key IN (SELECT value FROM json_each(?))')
      .bind(project.id, JSON.stringify(unresolvedKeys))
      .all<{ id: number; issue_key: string }>();
    for (const r of results) existingParents.set(r.issue_key, r.id);
  }
  const parentUpdates: D1PreparedStatement[] = [];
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
    parentUpdates.push(db.prepare('UPDATE issues SET parent_issue_id = ? WHERE id = ?').bind(parentId, row.id));
  }
  if (parentUpdates.length > 0) await db.batch(parentUpdates);

  const read = new Set([...Object.values(col), ...Object.values(timeCol), ...fieldColumns.map((f) => f.at)]);
  const ignoredColumns = header.filter((h, i) => h && !read.has(i));
  const warnings = [...skipped, ...parentProblems, ...[...unmatched].map(([what, n]) => `${what}（${n}件）`)];
  return json({ ok: true, imported: prepared.length, skipped: skipped.length, warnings, ignoredColumns }, 201);
});
