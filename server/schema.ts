// The tables as db/migrations leaves them, for typed queries. Migrations stay hand-written SQL: a schema under db/
// would make `void deploy` generate and check Drizzle migrations, and stop every existing deployment.
// Drizzle writes a declared DEFAULT itself, so a column whose DEFAULT differs in older databases is declared without
// one (see DEFAULT_DEPENDS_ON_DB_AGE in tests/unit/schema-parity.test.ts).
import { sql } from 'drizzle-orm';
import { integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const now = sql`(datetime('now'))`;

export const aiPrompts = sqliteTable('ai_prompts', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  title: text().notNull(),
  prompt: text().notNull(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
});

export const savedFilters = sqliteTable('saved_filters', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  project_id: integer(),
  name: text().notNull(),
  query_json: text().notNull().default('{}'),
  created_at: text().notNull().default(now),
});

export const projects = sqliteTable('projects', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_key: text().notNull(),
  name: text().notNull(),
  description: text().default(''),
  icon_color: text().notNull(),
  chart_enabled: integer().notNull().default(1),
  subtasking_enabled: integer().notNull().default(1),
  wiki_enabled: integer().notNull().default(1),
  files_enabled: integer().notNull().default(1),
  git_enabled: integer().notNull().default(1),
  issue_seq: integer().notNull().default(0),
  archived: integer().notNull().default(0),
  created_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  theme: text().notNull(),
});

export const issueTemplates = sqliteTable('issue_templates', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  issue_type_id: integer(),
  name: text().notNull(),
  summary_template: text().default(''),
  description_template: text().default(''),
  default_priority_id: integer().default(3),
  default_assignee_id: integer(),
  created_at: text().notNull().default(now),
});

export const issueTypes = sqliteTable('issue_types', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  name: text().notNull(),
  color: text().notNull(),
  display_order: integer().notNull().default(0),
});

export const projectMembers = sqliteTable(
  'project_members',
  {
    project_id: integer().notNull(),
    user_id: integer().notNull(),
    role: text().notNull().default('member'),
    pinned: integer().notNull().default(0),
    created_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.project_id, t.user_id] })]
);

export const issues = sqliteTable('issues', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  key_id: integer().notNull(),
  issue_key: text().notNull(),
  parent_issue_id: integer(),
  issue_type_id: integer(),
  summary: text().notNull(),
  description: text().default(''),
  status_id: integer(),
  priority_id: integer().notNull().default(3),
  resolution_id: integer(),
  assignee_id: integer(),
  category_id: integer(),
  milestone_id: integer(),
  start_date: text().default(''),
  due_date: text().default(''),
  estimated_hours: real(),
  actual_hours: real(),
  custom_fields_json: text().default('{}'),
  created_by: integer(),
  updated_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  start_time: text().notNull().default(''),
  due_time: text().notNull().default(''),
});
