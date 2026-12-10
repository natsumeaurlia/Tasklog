import * as v from 'valibot';
import { defineHandler } from 'void';
import { hashPassword, randomHex, sha256Hex } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { listFileShares, shareManagersOnly } from '#server/file-share.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireProject } from '#server/projects.ts';

const MAX_FILES = 50;
const ID_MSG = `共有するファイルを1〜${MAX_FILES}件選んでください`;
const PW_MSG = 'パスワードは8〜128文字で入力してください';
const CreateShareBody = v.object(
  {
    attachment_ids: v.message(
      v.pipe(v.array(v.pipe(v.number(), v.safeInteger(), v.minValue(1))), v.minLength(1), v.maxLength(MAX_FILES)),
      ID_MSG
    ),
    password: v.optional(v.message(v.pipe(v.string(), v.minLength(8), v.maxLength(128)), PW_MSG)),
  },
  ID_MSG
);
const SHARED_FILES = `FROM attachments WHERE project_id = ? AND is_shared_file = 1 AND is_folder = 0 AND id IN (SELECT value FROM json_each(?))`;

export const GET = defineHandler(async (c) => {
  const { denied, project } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  return json({ links: await listFileShares(apiContext(c).env.DB, project.id) });
});

export const POST = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, project, user } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  const parsed = v.safeParse(CreateShareBody, await parseBody(request), { abortEarly: true });
  if (!parsed.success) return error(parsed.issues[0].message, 400, 'INVALID_INPUT');
  const { attachment_ids: ids, password } = parsed.output;
  const wanted = [...new Set(ids)];
  const found = await env.DB.prepare(`SELECT COUNT(*) AS n ${SHARED_FILES}`)
    .bind(project.id, JSON.stringify(wanted))
    .first<{ n: number }>();
  if (found?.n !== wanted.length) {
    return error('このプロジェクトの共有ファイルを選んでください。フォルダは共有できません', 400, 'INVALID_INPUT');
  }

  const token = randomHex(24);
  const tokenHash = await sha256Hex(token);
  // If any chosen file was deleted since the check above, drop the link inside the same batch and report a conflict.
  const [created, , dropped] = await env.DB.batch<{ id: number }>([
    env.DB.prepare(
      'INSERT INTO file_share_links (project_id, token_hash, password_hash, created_by) VALUES (?, ?, ?, ?) RETURNING id'
    ).bind(project.id, tokenHash, password === undefined ? null : await hashPassword(password), user.id),
    env.DB.prepare(
      `INSERT INTO file_share_link_items (link_id, attachment_id)
       SELECT (SELECT id FROM file_share_links WHERE token_hash = ?), id ${SHARED_FILES}`
    ).bind(tokenHash, project.id, JSON.stringify(wanted)),
    env.DB.prepare(
      `DELETE FROM file_share_links WHERE token_hash = ?
         AND (SELECT COUNT(*) FROM file_share_link_items WHERE link_id = file_share_links.id) != ? RETURNING id`
    ).bind(tokenHash, wanted.length),
  ]);
  if (dropped.results.length) return error('選んだファイルの一部またはすべてが削除されています', 409, 'CONFLICT');
  const [link] = await listFileShares(env.DB, project.id, created.results[0].id);
  const sharePath = `#/share/files/${token}`;
  return json({ link, token, share_path: sharePath, share_url: `${url.origin}/${sharePath}` }, 201);
});
