import { expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { insertEach, orm } from '../../server/orm.ts';
import { aiPrompts, projects } from '../../server/schema.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';

test('a failed query throws the database error, without the SQL or the bound values', async () => {
  const db = orm(createMemoryDb().DB);
  const failures = [
    db.insert(aiPrompts).values({ user_id: 999, title: 'secret title', prompt: 'secret prompt' }).returning(),
    db.run(sql`SELECT * FROM missing WHERE name = ${'secret name'}`),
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
