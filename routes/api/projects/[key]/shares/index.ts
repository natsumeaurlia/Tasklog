import { defineHandler } from 'void';
import { hashPassword, randomHex, sha256Hex } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { requireProjectAdmin } from '#server/projects.ts';
import type { RequestBody } from '#server/types.ts';

export const GET = defineHandler(async (c) => {
  const { denied, project } = await requireProjectAdmin(c);
  if (denied) return denied;
  const { results } = await c.env.DB.prepare(
    `SELECT l.id, l.password_hash IS NOT NULL AS has_password, u.name AS created_by_name, l.created_at
       FROM project_share_links l LEFT JOIN users u ON u.id = l.created_by
      WHERE l.project_id = ? ORDER BY l.id DESC`
  )
    .bind(project.id)
    .all<{ id: number; has_password: number; created_by_name: string | null; created_at: string }>();
  return json({ links: results.map((r) => ({ ...r, has_password: r.has_password === 1 })) });
});

export const POST = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, project, user } = await requireProjectAdmin(c);
  if (denied) return denied;
  // A body that is not a JSON object would lose the password it was sent with.
  const body = await request.json<RequestBody | null>().catch(() => null);
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return error('JSONオブジェクトを送ってください', 400, 'INVALID_INPUT');
  const { password } = body;
  if (password !== undefined && (typeof password !== 'string' || password.length < 8 || password.length > 128)) {
    return error('パスワードは8〜128文字で入力してください', 400, 'INVALID_INPUT');
  }
  const passwordHash = password === undefined ? null : await hashPassword(password);
  const token = randomHex(24);
  const created = await env.DB.prepare(
    'INSERT INTO project_share_links (project_id, token_hash, password_hash, created_by) VALUES (?, ?, ?, ?) RETURNING id, created_at'
  )
    .bind(project.id, await sha256Hex(token), passwordHash, user.id)
    .first<{ id: number; created_at: string }>();
  const link = { ...created!, has_password: passwordHash !== null, created_by_name: user.name };
  const sharePath = `#/share/project/${token}`;
  return json({ link, token, share_path: sharePath, share_url: `${url.origin}/${sharePath}` }, 201);
});
