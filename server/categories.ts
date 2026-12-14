import { and, eq, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import * as v from 'valibot';
import { safeJsonParse } from './http.ts';
import type { ChangeLogEntry } from './issues.ts';
import { orm, rawBatchItem } from './orm.ts';
import { issueCategories, issues } from './schema.ts';
import type { RequestBody } from './types.ts';

export interface IssueCategory {
  id: number;
  name: string;
}

export interface IssueCategoryHydration {
  /** Primary category (`issues.category_id`) first, then the rest sorted by name and id. */
  categories: IssueCategory[];
  category_ids: number[];
}

export type CategoryHydrationRow = IssueCategory & { issue_id: number; is_primary: number };
export interface CategoryChange {
  current: number[];
  next: number[];
  added: number[];
  /** The issue lists the same categories before and after: only the primary, which an old Worker cleared, is stored again. */
  restoresPrimary: boolean;
}

const BAD_ID = 'カテゴリーには正しいカテゴリーIDを指定してください';
const CategoryId = v.pipe(
  v.union([v.number(), v.string()], BAD_ID),
  v.transform((x) => (typeof x === 'string' && x.trim() === '' ? NaN : Number(x))),
  v.number(BAD_ID),
  v.integer(BAD_ID),
  v.minValue(1, BAD_ID)
);
const CategoryIdList = v.pipe(
  v.array(CategoryId, 'カテゴリーはカテゴリーIDの配列で指定してください'),
  v.transform((ids) => [...new Set(ids)])
);

/** Parses `category_ids` (or single `category_id`, with `category_ids` taking precedence). */
export function parseCategoryIds(body: RequestBody): { ids: number[] | undefined; error: null } | { ids: null; error: string } {
  const raw: unknown =
    body.category_ids !== undefined
      ? body.category_ids
      : body.category_id === undefined
        ? undefined
        : body.category_id === null || body.category_id === '' || body.category_id === 0 || body.category_id === '0'
          ? []
          : [body.category_id];
  if (raw === undefined) return { ids: undefined, error: null };
  const parsed = v.safeParse(CategoryIdList, raw, { abortEarly: true });
  return parsed.success ? { ids: parsed.output, error: null } : { ids: null, error: parsed.issues[0].message };
}

/** Matches issue `i` when its primary or any joined category is in the JSON id list (bound twice). */
export const ANY_CATEGORY_SQL =
  'i.id IN (SELECT id FROM issues WHERE category_id IN (SELECT value FROM json_each(?)) UNION SELECT issue_id FROM issue_categories WHERE category_id IN (SELECT value FROM json_each(?)))';

// The table holds the categories of an issue after its primary. The primary is `issues.category_id` alone, the column
// an old Worker still writes, so the category it clears or replaces there is not kept in a row here.
// The SELECTs of the two functions below fill the table by position: the columns in the order schema.ts declares them.

/** To batch with the insert of the issue `issueKey`. A category deleted meanwhile fails the batch on its foreign key. */
export function insertCategoriesOfNewIssue(d1: D1Database, issueKey: string, others: readonly number[]): BatchItem<'sqlite'> {
  return orm(d1)
    .insert(issueCategories)
    .select(sql`SELECT issues.id, value FROM issues, json_each(${JSON.stringify(others)}) WHERE issue_key = ${issueKey}`);
}

/** Statements that make `others` the categories of the issue after its primary, each under `guard`. One deleted meanwhile is left out. */
export function buildCategorySyncStatements(d1: D1Database, issueId: number, others: readonly number[], guard: SQL): BatchItem<'sqlite'>[] {
  const db = orm(d1);
  const stmts: BatchItem<'sqlite'>[] = [db.delete(issueCategories).where(and(eq(issueCategories.issue_id, issueId), sql`(${guard})`))];
  if (others.length > 0) {
    stmts.push(
      db
        .insert(issueCategories)
        .select(
          sql`SELECT ${issueId}, id FROM categories WHERE id IN (SELECT value FROM json_each(${JSON.stringify(others)})) AND ${guard}`
        )
    );
  }
  return stmts;
}

export function insertCategoriesByIssueKeyStatement(db: D1Database, issueKey: string, others: readonly number[]): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO issue_categories (issue_id, category_id)
       SELECT i.id, c.id FROM issues i JOIN categories c ON c.project_id = i.project_id AND c.id IN (SELECT value FROM json_each(?))
       WHERE i.issue_key = ?`
    )
    .bind(JSON.stringify(others), issueKey);
}

/** Single-column correlated subquery so list/detail reads see categories from the same SQL statement snapshot as `i.*`. */
export const CATEGORIES_JSON_COLUMN =
  "COALESCE((SELECT json_group_array(json_object('id', c_agg.id, 'name', c_agg.name) ORDER BY c_agg.id = i.category_id DESC, c_agg.name, c_agg.id) FROM categories c_agg WHERE c_agg.id = i.category_id OR c_agg.id IN (SELECT ic.category_id FROM issue_categories ic WHERE ic.issue_id = i.id)), '[]') AS categories_json";

export function categoryHydrationStatement(db: D1Database, idsJson: string): D1PreparedStatement {
  return db
    .prepare(
      `SELECT i.id AS issue_id, c.id, c.name, c.id IS i.category_id AS is_primary FROM issues i JOIN categories c
         ON c.id = i.category_id OR c.id IN (SELECT ic.category_id FROM issue_categories ic WHERE ic.issue_id = i.id)
       WHERE i.id IN (SELECT value FROM json_each(?)) ORDER BY i.id, is_primary DESC, c.name, c.id`
    )
    .bind(idsJson);
}

function groupBy<R, K extends keyof R, V>(rows: readonly R[], key: K, value: (row: R) => V): Map<R[K], V[]> {
  const out = new Map<R[K], V[]>();
  for (const row of rows) {
    const group = out.get(row[key]);
    if (group) group.push(value(row));
    else out.set(row[key], [value(row)]);
  }
  return out;
}

export function attachCategories<T extends { id: number; categories_json?: string | null }>(
  issues: T[],
  rows: readonly CategoryHydrationRow[]
): (Omit<T, 'categories_json'> & IssueCategoryHydration)[] {
  const byIssue = groupBy(rows, 'issue_id', ({ id, name }): IssueCategory => ({ id, name }));
  return issues.map((issue) => {
    const { categories_json, ...rest } = issue;
    const parsed = typeof categories_json === 'string' ? safeJsonParse(categories_json, null) : null;
    const categories: IssueCategory[] = Array.isArray(parsed) ? parsed : (byIssue.get(issue.id) ?? []);
    return { ...rest, categories, category_ids: categories.map((c) => c.id) };
  });
}

/** What `body` changes of the issue's categories: null when it names none, or names the ones the issue has with the primary it has. */
export async function readCategoryChange(
  db: D1Database,
  issue: { id: number },
  body: RequestBody
): Promise<{ error: string; change: null } | { error: null; change: CategoryChange | null; readAt?: string | null }> {
  const parsed = parseCategoryIds(body);
  if (parsed.error !== null) return { error: parsed.error, change: null };
  const next = parsed.ids;
  if (next === undefined) return { error: null, change: null };
  const version = rawBatchItem(db, orm(db).select({ updated_at: issues.updated_at }).from(issues).where(eq(issues.id, issue.id)));
  // Read in one batch, so the version is the one the list was read at. It is null when the issue is gone.
  const [{ results }, versionRes] = await db.batch<CategoryHydrationRow>([
    categoryHydrationStatement(db, JSON.stringify([issue.id])),
    version.statement,
  ]);
  const readAt = version.rows(versionRes)[0]?.updated_at ?? null;
  const current = results.map((row) => row.id);
  const sameList = current[0] === next[0] && current.length === next.length && current.every((id) => next.includes(id));
  // The first one listed is the primary, unless an old Worker cleared the primary: then it is one of the others, and
  // naming it stores it as the primary. `is_primary` is read with the list, so the two are of one moment.
  const restoresPrimary = sameList && results.length > 0 && !results[0].is_primary;
  if (sameList && !restoresPrimary) return { error: null, change: null, readAt };
  return { error: null, change: { current, next, added: next.filter((id) => !current.includes(id)), restoresPrimary }, readAt };
}

/** The order SQLite gives names. A plain sort puts a surrogate pair before the characters from U+E000 on. */
function byCodePoint(a: string, b: string): number {
  const [x, y] = [Array.from(a), Array.from(b)];
  const at = x.findIndex((ch, i) => ch !== y[i]);
  return at < 0 ? x.length - y.length : at >= y.length ? 1 : x[at].codePointAt(0)! - y[at].codePointAt(0)!;
}

export function categoryChangeLog({ current, next }: CategoryChange, nameOf: (table: 'categories', id: number) => string): ChangeLogEntry {
  // The primary first and the others by name, as the issue lists them once saved.
  const names = (ids: readonly number[]) => {
    const [primary, ...others] = ids.map((id) => nameOf('categories', id));
    return ids.length ? [primary, ...others.sort(byCodePoint)].join('、') : '未設定';
  };
  return { field: 'category_id', label: 'カテゴリー', old: names(current), new: names(next) };
}

const LOSES_CATEGORY = `project_id = ?2 AND (category_id = ?1 OR EXISTS (SELECT 1 FROM issue_categories ic WHERE ic.issue_id = issues.id AND ic.category_id = ?1))`;
const LATER_UPDATED_AT = `CASE WHEN COALESCE(updated_at, '') < ?3 THEN ?3 ELSE strftime('%Y-%m-%d %H:%M:%f', updated_at, '+0.001 seconds') END`;

/**
 * To run before the category is deleted. Every issue that loses it gets a later `updated_at`, which the search index
 * takes first, and the next category when it was the primary.
 */
export function categoryRemovalStatements(
  db: D1Database,
  projectId: number,
  categoryId: number,
  userId: number,
  now: string
): D1PreparedStatement[] {
  const q = orm(db);
  const projectIssues = q.select({ id: issues.id }).from(issues).where(eq(issues.project_id, projectId));
  const primary = q.select({ category_id: issues.category_id }).from(issues).where(eq(issues.id, issueCategories.issue_id));
  return [
    db
      .prepare(
        `UPDATE search_index_meta SET updated_at = (SELECT ${LATER_UPDATED_AT} FROM issues WHERE id = entity_id)
          WHERE entity_type = 'issue' AND entity_id IN (SELECT id FROM issues WHERE ${LOSES_CATEGORY})`
      )
      .bind(categoryId, projectId, now),
    db
      .prepare(
        `UPDATE issues
            SET category_id = CASE
                  WHEN category_id = ?1 THEN (
                    SELECT c.id FROM issue_categories ic JOIN categories c ON c.id = ic.category_id
                    WHERE ic.issue_id = issues.id AND ic.category_id != ?1 ORDER BY c.name, c.id LIMIT 1)
                  ELSE category_id
                END,
                updated_by = ?4,
                updated_at = ${LATER_UPDATED_AT}
          WHERE ${LOSES_CATEGORY}`
      )
      .bind(categoryId, projectId, now, userId),
    // The category that became the primary is no longer one of the others.
    rawBatchItem(
      db,
      q.delete(issueCategories).where(and(inArray(issueCategories.issue_id, projectIssues), eq(issueCategories.category_id, primary)))
    ).statement,
  ];
}
