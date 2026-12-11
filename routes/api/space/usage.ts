import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { json } from '#server/http.ts';

type CountRow = { c: number };

/** Cloudflare R2's free storage allowance, which the usage screen measures stored files against. */
const R2_FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024;

// Space usage, counted from D1. Every file Tasklog stores in R2 has an `attachments` row with its size.
export const GET = defineHandler(async (c) => {
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const [projRes, issueRes, commentRes, wikiRes, docRes, userRes, fileRes] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT COUNT(*) as c FROM projects WHERE archived = 0'),
    c.env.DB.prepare('SELECT COUNT(*) as c FROM issues'),
    c.env.DB.prepare('SELECT COUNT(*) as c FROM issue_comments'),
    c.env.DB.prepare('SELECT COUNT(*) as c FROM wikis'),
    c.env.DB.prepare('SELECT COUNT(*) as c FROM documents'),
    c.env.DB.prepare("SELECT COUNT(*) as c FROM users WHERE status = 'active'"),
    c.env.DB.prepare('SELECT COUNT(*) as c, COALESCE(SUM(size_bytes), 0) as bytes FROM attachments WHERE is_folder = 0'),
  ]);
  const projCnt = projRes.results[0] as CountRow | undefined;
  const issueCnt = issueRes.results[0] as CountRow | undefined;
  const commentCnt = commentRes.results[0] as CountRow | undefined;
  const wikiCnt = wikiRes.results[0] as CountRow | undefined;
  const docCnt = docRes.results[0] as CountRow | undefined;
  const userCnt = userRes.results[0] as CountRow | undefined;
  const fileStats = fileRes.results[0] as (CountRow & { bytes: number }) | undefined;
  return json({
    projects: projCnt?.c || 0,
    issues: issueCnt?.c || 0,
    comments: commentCnt?.c || 0,
    wikis: wikiCnt?.c || 0,
    documents: docCnt?.c || 0,
    users: userCnt?.c || 0,
    files: fileStats?.c || 0,
    storageBytes: fileStats?.bytes || 0,
    storageQuotaBytes: R2_FREE_TIER_BYTES,
  });
});
