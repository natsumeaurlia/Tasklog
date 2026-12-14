import { expect, test } from 'bun:test';
import { and, like, not, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { orm } from '../../server/orm.ts';
import { visibleInternalWhere, visibleProjectsWhere } from '../../server/projects.ts';
import { wikis } from '../../server/schema.ts';
import type { AuthUser } from '../../server/types.ts';
import { seededEnv } from '../helpers/org.ts';

// The demo space already has sato in TASK and WEB, and only the admin in MKT.
const { env, sqlite } = await seededEnv();
sqlite.exec(`
  INSERT INTO users (user_id, email, name, password_hash, role) VALUES
    ('mixed', 'mixed@example.test', 'mixed', 'x', 'member'),
    ('guesty', 'guesty@example.test', 'guesty', 'x', 'guest'),
    ('loner', 'loner@example.test', 'loner', 'x', 'member');
  INSERT INTO project_members (project_id, user_id, role)
    SELECT p.id, u.id, m.column3 FROM (VALUES ('TASK', 'mixed', 'member'), ('WEB', 'mixed', 'guest'), ('TASK', 'guesty', 'member')) m
      JOIN projects p ON p.project_key = m.column1 JOIN users u ON u.user_id = m.column2;
  INSERT INTO wikis (project_id, name, is_internal) SELECT p.id, 'v-' || p.project_key || '-' || f.value, f.value FROM projects p, json_each('[0,1]') f;
`);
const user = (handle: string) => sqlite.prepare('SELECT id, role FROM users WHERE user_id = ?').get(handle) as unknown as AuthUser;
const db = orm(env.DB);
const pages = (where: SQL | undefined) =>
  db
    .select({ name: wikis.name })
    .from(wikis)
    .where(and(like(wikis.name, 'v-%'), where))
    .orderBy(wikis.name)
    .then((rows) => rows.map((r) => r.name));

test('each role sees the pages of its projects, and internal pages only where it is not a guest', async () => {
  const visible = (u: AuthUser) =>
    pages(and(visibleProjectsWhere(u, wikis.project_id), visibleInternalWhere(u, wikis.project_id, wikis.is_internal)));
  expect(await visible(user('admin'))).toEqual(['v-MKT-0', 'v-MKT-1', 'v-TASK-0', 'v-TASK-1', 'v-WEB-0', 'v-WEB-1']);
  expect(await visible(user('sato'))).toEqual(['v-TASK-0', 'v-TASK-1', 'v-WEB-0', 'v-WEB-1']);
  expect(await visible(user('mixed'))).toEqual(['v-TASK-0', 'v-TASK-1', 'v-WEB-0']);
  expect(await visible(user('guesty'))).toEqual(['v-TASK-0']);
  expect(await visible(user('loner'))).toEqual([]);
});

test("an admin's conditions hold inside OR and NOT as well", async () => {
  const admin = user('admin');
  expect(await pages(or(like(wikis.name, 'none'), visibleProjectsWhere(admin, wikis.project_id)))).toHaveLength(6);
  expect(await pages(not(sql`(${visibleInternalWhere(admin, wikis.project_id, wikis.is_internal)})`))).toEqual([]);
});

test('NOT keeps the parentheses of the raw fragment around an expression with a bare OR', async () => {
  // Unwrapped, `not()` would read this as `NOT is_internal OR 0 = 0`, which holds for every row.
  const internal = visibleInternalWhere(user('guesty'), wikis.project_id, sql`${wikis.is_internal} OR 0`);
  expect(await pages(not(sql`(${internal})`))).toEqual([]);
});
