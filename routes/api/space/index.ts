import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { requireAuth, requireAdmin } from '#server/auth.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { isThemeId } from '#server/themes.ts';
import type { SpaceSettingsRow } from '#server/types.ts';

type SpaceView = Pick<SpaceSettingsRow, 'id' | 'space_name' | 'theme' | 'allow_signup'> & { has_github_token: number };

function loadSpace(db: D1Database): Promise<SpaceView | null> {
  return db
    .prepare(
      "SELECT id, space_name, theme, allow_signup, CASE WHEN COALESCE(github_default_token, '') != '' THEN 1 ELSE 0 END AS has_github_token FROM space_settings WHERE id = 1"
    )
    .first<SpaceView>();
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
  const updates = new Map<string, string | number>();

  if (body.space_name !== undefined) {
    const name = String(body.space_name).trim();
    if (!name || name.length > 100) return error('スペース名は1〜100文字で入力してください', 400, 'INVALID_SETTING');
    updates.set('space_name', name);
  }
  if (body.theme !== undefined) {
    if (!isThemeId(body.theme)) return error(`テーマ ${String(body.theme)} はありません`, 400, 'INVALID_SETTING');
    updates.set('theme', body.theme);
  }
  if (body.allow_signup !== undefined) {
    if (typeof body.allow_signup !== 'boolean') return error('allow_signup は true か false で指定してください', 400, 'INVALID_SETTING');
    updates.set('allow_signup', body.allow_signup ? 1 : 0);
  }
  if (body.clear_github_default_token === true) {
    updates.set('github_default_token', '');
  } else if (typeof body.github_default_token === 'string' && body.github_default_token.trim()) {
    updates.set('github_default_token', body.github_default_token.trim());
  }

  // The form sends every field; the audit log names only the settings whose value changed.
  const current = await c.env.DB.prepare('SELECT * FROM space_settings WHERE id = 1').first<Record<string, unknown>>();
  for (const [column, value] of updates) {
    if (current?.[column] === value) updates.delete(column);
  }
  if (updates.size > 0) {
    const columns = [...updates.keys()];
    await c.env.DB.prepare(`UPDATE space_settings SET ${columns.map((col) => `${col} = ?`).join(', ')}, updated_at = ? WHERE id = 1`)
      .bind(...updates.values(), nowSql())
      .run();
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
