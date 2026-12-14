import { count, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { attachments, documents, issueComments, issues, projects, users, wikis } from '#server/schema.ts';

/** Cloudflare R2's free storage allowance, which the usage screen measures stored files against. */
const R2_FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024;

// Space usage, counted from D1. Every file Tasklog stores in R2 has an `attachments` row with its size.
export const GET = defineHandler(async (c) => {
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const db = orm(c.env.DB);
  const counted = { c: count().as('c') };
  const sized = { ...counted, bytes: sql<number>`COALESCE(SUM(${attachments.size_bytes}), 0)`.as('bytes') };
  const [projectRows, issueRows, commentRows, wikiRows, docRows, userRows, fileRows] = await db.batch([
    db.select(counted).from(projects).where(eq(projects.archived, 0)),
    db.select(counted).from(issues),
    db.select(counted).from(issueComments),
    db.select(counted).from(wikis),
    db.select(counted).from(documents),
    db.select(counted).from(users).where(eq(users.status, 'active')),
    db.select(sized).from(attachments).where(eq(attachments.is_folder, 0)),
  ]);
  const fileStats = fileRows.at(0);
  return json({
    projects: projectRows.at(0)?.c || 0,
    issues: issueRows.at(0)?.c || 0,
    comments: commentRows.at(0)?.c || 0,
    wikis: wikiRows.at(0)?.c || 0,
    documents: docRows.at(0)?.c || 0,
    users: userRows.at(0)?.c || 0,
    files: fileStats?.c || 0,
    storageBytes: fileStats?.bytes || 0,
    storageQuotaBytes: R2_FREE_TIER_BYTES,
  });
});
