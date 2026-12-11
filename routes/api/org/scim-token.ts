import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { requireAdmin, randomHex, sha256Hex } from '#server/auth.ts';
import { json, nowSql } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { orgSettings } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const rawToken = `scim_${randomHex(24)}`;
  const hash = await sha256Hex(rawToken);
  const prefix = rawToken.slice(0, 12) + '...';
  await orm(c.env.DB)
    .update(orgSettings)
    .set({ scim_enabled: 1, scim_token_hash: hash, scim_token_prefix: prefix, updated_at: nowSql() })
    .where(eq(orgSettings.id, 1));
  await recordAuditLog(c.env.DB, { user, action: 'SCIMプロビジョニングトークンを発行', category: 'security', request: c.req.raw });
  return json({ token: rawToken, prefix }, 201);
});
