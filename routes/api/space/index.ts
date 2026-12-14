import { eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { requireAuth, requireAdmin } from '#server/auth.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { spaceSettings } from '#server/schema.ts';
import { isThemeId } from '#server/themes.ts';

const { id, space_name, theme, allow_signup, github_default_token } = spaceSettings;
const has_github_token = sql<number>`CASE WHEN COALESCE(${github_default_token}, '') != '' THEN 1 ELSE 0 END`.as('has_github_token');

async function loadSpace(db: D1Database) {
  const space = await orm(db).select({ id, space_name, theme, allow_signup, has_github_token }).from(spaceSettings).where(eq(id, 1)).get();
  return space ?? null;
}

export const GET = defineHandler(async (c) => {
  const { denied } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return json({ space: await loadSpace(c.env.DB) });
});

/**
 * Changes the space name (the header and dashboard title), the default theme (pages outside a project),
 * self-signup, and the GitHub token used for repositories that have none of their own.
 * An empty `github_default_token` keeps the saved token; `clear_github_default_token: true` removes it.
 */
export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(c.req.raw);
  const updates: Partial<typeof spaceSettings.$inferInsert> = {};

  if (body.space_name !== undefined) {
    const name = String(body.space_name).trim();
    if (!name || name.length > 100) return error('スペース名は1〜100文字で入力してください', 400, 'INVALID_SETTING');
    updates.space_name = name;
  }
  if (body.theme !== undefined) {
    if (!isThemeId(body.theme)) return error(`テーマ ${String(body.theme)} はありません`, 400, 'INVALID_SETTING');
    updates.theme = body.theme;
  }
  if (body.allow_signup !== undefined) {
    if (typeof body.allow_signup !== 'boolean') return error('allow_signup は true か false で指定してください', 400, 'INVALID_SETTING');
    updates.allow_signup = body.allow_signup ? 1 : 0;
  }
  if (body.clear_github_default_token === true) {
    updates.github_default_token = '';
  } else if (typeof body.github_default_token === 'string' && body.github_default_token.trim()) {
    updates.github_default_token = body.github_default_token.trim();
  }

  // The form sends every field; the audit log names only the settings whose value changed.
  const db = orm(c.env.DB);
  const current = await db.select({ space_name, theme, allow_signup, github_default_token }).from(spaceSettings).where(eq(id, 1)).get();
  for (const column of ['space_name', 'theme', 'allow_signup', 'github_default_token'] as const) {
    if (current?.[column] === updates[column]) delete updates[column];
  }
  const columns = Object.keys(updates);
  if (columns.length > 0) {
    updates.updated_at = nowSql();
    await db.update(spaceSettings).set(updates).where(eq(id, 1));
    const space = await loadSpace(c.env.DB);
    await recordAuditLog(c.env.DB, {
      user,
      action: 'スペース設定を更新',
      category: 'space',
      target: space?.space_name ?? '',
      details: { changed: columns },
      request: c.req.raw,
    });
    return json({ space });
  }
  return json({ space: await loadSpace(c.env.DB) });
});
