import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { diagramRevisionBlobs, issueShareLinks, projects, users } from '../schema.ts';

const now = sql`(datetime('now'))`;

// Mirrors 0018_project_share_links, which predates the crop table.
export const projectShareLinks = sqliteTable(
  'project_share_links',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    project_id: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    token_hash: text().notNull().unique(),
    password_hash: text(),
    created_by: integer().references(() => users.id, { onDelete: 'set null' }),
    created_at: text().notNull().default(now),
  },
  (t) => [index('idx_project_share_links_project').on(t.project_id)]
);

export const diagramPublicCrops = sqliteTable(
  'diagram_public_crops',
  {
    id: text().primaryKey(),
    diagram_id: text().notNull(),
    rev: integer().notNull(),
    page_id: text().notNull(),
    preview_id: text().notNull(),
    region_json: text().notNull(),
    width: integer().notNull(),
    height: integer().notNull(),
    image_sha256: text().notNull(),
    publisher_id: integer()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    project_id: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    issue_share_id: integer().references(() => issueShareLinks.id, { onDelete: 'cascade' }),
    project_share_id: integer().references(() => projectShareLinks.id, { onDelete: 'cascade' }),
    link_hash: text().notNull(),
    created_at: text().notNull().default(now),
  },
  (t) => [
    foreignKey({
      columns: [t.diagram_id, t.rev, t.preview_id],
      foreignColumns: [diagramRevisionBlobs.diagram_id, diagramRevisionBlobs.rev, diagramRevisionBlobs.blob_id],
    }),
    check('dpc_region', sql`json_valid(${t.region_json})`),
    check('dpc_width', sql`${t.width}>0`),
    check('dpc_height', sql`${t.height}>0`),
    check('dpc_sha', sql`length(${t.image_sha256})=64`),
    check('dpc_single_link', sql`(${t.issue_share_id} IS NULL) <> (${t.project_share_id} IS NULL)`),
    index('dpc_rev').on(t.diagram_id, t.rev, t.preview_id),
    index('dpc_issue').on(t.issue_share_id, t.created_at, t.id),
    index('dpc_project').on(t.project_share_id, t.created_at, t.id),
    index('dpc_publisher').on(t.publisher_id),
    index('dpc_scope').on(t.project_id),
  ]
);
