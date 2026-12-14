import { and, eq, ne, sql } from 'drizzle-orm';
import * as v from 'valibot';
import { defineHandler } from 'void';
import { hashPassword, randomHex, sha256Hex } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { listFileShares, shareManagersOnly } from '#server/file-share.ts';
import { error, json, parseBody } from '#server/http.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { requireProject } from '#server/projects.ts';
import { attachments, fileShareLinkItems, fileShareLinks } from '#server/schema.ts';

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

export const GET = defineHandler(async (c) => {
  const { denied, project } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  return json({ links: await listFileShares(c.env.DB, project.id) });
});

export const POST = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, project, user } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  const parsed = v.safeParse(CreateShareBody, await parseBody(request), { abortEarly: true });
  if (!parsed.success) return error(parsed.issues[0].message, 400, 'INVALID_INPUT');
  const { attachment_ids: ids, password } = parsed.output;
  const wanted = [...new Set(ids)];
  const db = orm(env.DB);
  const sharedFiles = and(
    eq(attachments.project_id, project.id),
    sql`${attachments.is_shared_file} = 1`,
    sql`${attachments.is_folder} = 0`,
    sql`${attachments.id} IN (SELECT value FROM json_each(${JSON.stringify(wanted)}))`
  );
  if ((await db.$count(attachments, sharedFiles)) !== wanted.length) {
    return error('このプロジェクトの共有ファイルを選んでください。フォルダは共有できません', 400, 'INVALID_INPUT');
  }

  const token = randomHex(24);
  const tokenHash = await sha256Hex(token);
  const byToken = eq(fileShareLinks.token_hash, tokenHash);
  const passwordHash = password === undefined ? null : await hashPassword(password);
  const row = { project_id: project.id, token_hash: tokenHash, password_hash: passwordHash, created_by: user.id };
  const insertLink = rawBatchItem(env.DB, db.insert(fileShareLinks).values(row).returning({ id: fileShareLinks.id }));
  const linkId = sql<number>`${db.select({ id: fileShareLinks.id }).from(fileShareLinks).where(byToken)}`.as('link_id');
  const files = db.select({ link_id: linkId, attachment_id: attachments.id }).from(attachments).where(sharedFiles);
  const insertItems = rawBatchItem(env.DB, db.insert(fileShareLinkItems).select(files));
  // If any chosen file was deleted since the check above, drop the link inside the same batch and report a conflict.
  const itemCount = db.$count(fileShareLinkItems, eq(fileShareLinkItems.link_id, fileShareLinks.id));
  const incomplete = and(byToken, ne(itemCount, wanted.length));
  const dropLink = rawBatchItem(env.DB, db.delete(fileShareLinks).where(incomplete).returning({ id: fileShareLinks.id }));
  const [created, , dropped] = await env.DB.batch([insertLink.statement, insertItems.statement, dropLink.statement]);
  if (dropLink.rows(dropped).length) return error('選んだファイルの一部またはすべてが削除されています', 409, 'CONFLICT');
  const [link] = await listFileShares(env.DB, project.id, insertLink.rows(created)[0].id);
  const sharePath = `#/share/files/${token}`;
  return json({ link, token, share_path: sharePath, share_url: `${url.origin}/${sharePath}` }, 201);
});
