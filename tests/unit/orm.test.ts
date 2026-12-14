import { expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import { insertEach, orm, rawBatchItem } from '../../server/orm.ts';
import { aiPrompts, issues, projects } from '../../server/schema.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';

test('a failed query throws the database error, without the SQL or the bound values', async () => {
  const { DB } = createMemoryDb();
  const db = orm(DB);
  const failures = [
    db.insert(aiPrompts).values({ user_id: 999, title: 'secret title', prompt: 'secret prompt' }).returning(),
    db.run(sql`SELECT * FROM missing WHERE name = ${'secret name'}`),
    db.batch([db.insert(aiPrompts).values({ user_id: 999, title: 'secret title', prompt: 'secret prompt' })]),
    DB.batch([rawBatchItem(DB, db.insert(aiPrompts).values({ user_id: 999, title: 'secret title', prompt: 'secret prompt' })).statement]),
  ];
  for (const failure of failures) {
    const err = (await failure.catch((e: unknown) => e)) as Error;
    expect(err.message).not.toMatch(/Failed query|secret/);
    expect(err.message).toMatch(/FOREIGN KEY|no such table/);
  }
});

test('a batch insert writes each row with its own values, and refuses a row of other columns', async () => {
  const { DB } = createMemoryDb();
  const insertProject = insertEach(DB, projects);
  const look = { icon_color: '#4655c4', theme: 'default' };
  await DB.batch([
    insertProject({ project_key: 'ONE', name: 'First', description: 'a', ...look }),
    insertProject({ project_key: 'TWO', name: 'Second', description: 'b', ...look }),
  ]);
  const stored = await orm(DB).select({ key: projects.project_key, name: projects.name, description: projects.description }).from(projects);
  expect(stored).toEqual([
    { key: 'ONE', name: 'First', description: 'a' },
    { key: 'TWO', name: 'Second', description: 'b' },
  ]);
  expect(() => insertProject({ project_key: 'LESS', name: 'Third', ...look })).toThrow('other columns');
  expect(() => insertProject({ project_key: 'MORE', name: 'Fourth', description: 'd', archived: 1, ...look })).toThrow('other columns');
  expect(() => insertProject({ project_key: 'SWAP', name: 'Fifth', archived: 1, ...look })).toThrow(
    'No value for placeholder "description"'
  );
});

test('a query in a raw batch, beside a raw statement, reads back the rows awaiting the query gives', async () => {
  const { DB } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const db = orm(DB);
  const same = async <T>(item: { statement: D1PreparedStatement; rows: (result: D1Result) => T }, direct: T) => {
    const [, result] = await DB.batch([DB.prepare('SELECT ? AS raw').bind('raw'), item.statement]);
    // Compared as JSON so that the order of the keys counts too.
    expect(JSON.stringify(item.rows(result))).toBe(JSON.stringify(direct));
  };
  const everything = db.select().from(projects);
  await same(rawBatchItem(DB, everything), await everything);
  const counted = db
    .select({
      key: projects.project_key,
      open: sql<number>`(SELECT COUNT(*) FROM issues WHERE project_id = ${projects.id})`.mapWith(Number),
      label: sql<string>`${'first'} || '-' || ${'second'}`,
      archived: sql<boolean>`${projects.archived} != 0`.mapWith(Boolean),
    })
    .from(projects);
  await same(rawBatchItem(DB, counted), await counted);
  const joined = db
    .select({ key: issues.issue_key, project: projects.name })
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.project_id));
  await same(rawBatchItem(DB, joined), await joined);
  const named = db
    .select({ issue: issues.id, project: sql<number>`${projects.id}`.as('project_id') })
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.project_id));
  await same(rawBatchItem(DB, named), await named);
  const none = db.select({ id: projects.id }).from(projects).where(eq(projects.id, -1));
  await same(rawBatchItem(DB, none), await none);

  const gone = rawBatchItem(DB, db.delete(issues).where(eq(issues.issue_key, 'TASK-1')));
  const renamed = rawBatchItem(
    DB,
    db
      .update(issues)
      .set({ summary: 'renamed' })
      .where(eq(issues.issue_key, 'TASK-3'))
      .returning({ key: issues.issue_key, summary: issues.summary })
  );
  const [, deleted, updated] = await DB.batch([
    DB.prepare("UPDATE issues SET summary = 'raw' WHERE issue_key = ?").bind('TASK-2'),
    gone.statement,
    renamed.statement,
  ]);
  expect(renamed.rows(updated)).toEqual([{ key: 'TASK-3', summary: 'renamed' }]);
  // @ts-expect-error A write without RETURNING has no rows to read.
  gone.rows(deleted);
  expect(
    await db
      .select({ key: issues.issue_key, summary: issues.summary })
      .from(issues)
      .where(sql`${issues.issue_key} IN ('TASK-1', 'TASK-2', 'TASK-3')`)
  ).toEqual([
    { key: 'TASK-2', summary: 'raw' },
    { key: 'TASK-3', summary: 'renamed' },
  ]);
});

test('a query in a raw batch throws on rows it would read wrong, and on a placeholder without a value', async () => {
  const { DB } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const db = orm(DB);
  const twoIds = rawBatchItem(
    DB,
    db.select({ issue: issues.id, project: projects.id }).from(issues).innerJoin(projects, eq(projects.id, issues.project_id))
  );
  const numbered = rawBatchItem(DB, db.select({ key: projects.project_key, one: sql<number>`1` }).from(projects));
  const [twoIdsResult, numberedResult] = await DB.batch([twoIds.statement, numbered.statement]);
  expect(() => twoIds.rows(twoIdsResult)).toThrow(TypeError);
  expect(() => numbered.rows(numberedResult)).toThrow(TypeError);

  const unset = db
    .select()
    .from(projects)
    .where(eq(projects.id, sql.placeholder('id')));
  const direct = (await unset.catch((e: unknown) => e)) as Error;
  expect(direct.message).toBe('No value for placeholder "id" was provided');
  expect(() => rawBatchItem(DB, unset)).toThrow(direct.message);
});
