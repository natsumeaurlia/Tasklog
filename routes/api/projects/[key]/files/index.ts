import { and, asc, desc, eq, getTableColumns, like } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { normalizeFolder } from '#server/files.ts';
import { json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { featureDisabled, requireProject } from '#server/projects.ts';
import { attachments, users } from '#server/schema.ts';

// List shared files in folder (+ search & recently updated)
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;
  const off = featureDisabled(project, 'files');
  if (off) return off;

  const folder = normalizeFolder(url.searchParams.get('folder') || '/');
  const q = (url.searchParams.get('q') || '').trim();
  const uploaderId = url.searchParams.get('uploaderId');

  const db = orm(env.DB);
  const sharedFiles = () =>
    db
      .select({ ...getTableColumns(attachments), uploader_name: users.name })
      .from(attachments)
      .leftJoin(users, eq(users.id, attachments.uploaded_by));
  const listed = sharedFiles()
    .where(
      and(
        eq(attachments.project_id, project.id),
        eq(attachments.is_shared_file, 1),
        q ? like(attachments.filename, `%${q}%`) : eq(attachments.folder_path, folder),
        uploaderId ? eq(attachments.uploaded_by, Number(uploaderId)) : undefined
      )
    )
    .orderBy(desc(attachments.is_folder), q ? desc(attachments.created_at) : asc(attachments.filename));
  const files = q ? listed.limit(100) : listed;
  if (user.connector) return json({ items: await files });
  const [items, recentFiles] = await db.batch([
    files,
    sharedFiles()
      .where(and(eq(attachments.project_id, project.id), eq(attachments.is_shared_file, 1), eq(attachments.is_folder, 0)))
      .orderBy(desc(attachments.created_at))
      .limit(8),
  ]);

  return json({ folder, items, recentFiles });
});
