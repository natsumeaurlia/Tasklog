import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import {
  MAX_IMPORT_PROJECTS,
  bundleListsError,
  cleanupInvitedUsers,
  cleanupStaleImports,
  createImportHeartbeat,
  deleteImportedProjects,
  finalizeProjectImports,
  linkBundleUsers,
  parseBundleUsers,
  stageProjectImports,
} from '#server/import-export.ts';
import type { RequestBody } from '#server/types.ts';

// Import portable JSON bundle (single project or multi-project space bundle).
// `user_links` maps a bundle user's ref to the Tasklog user id the importer picked, or null for no link.
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const multiProject = Array.isArray(body.projects) && body.projects.length > 0;
  const bundles: RequestBody[] = multiProject ? body.projects : body.project ? [body] : [];
  if (bundles.length === 0) return error('有効なTasklogエクスポートJSONを指定してください', 400);
  if (bundles.length > MAX_IMPORT_PROJECTS) return error('一度にインポートできるプロジェクト数の上限を超えています', 400, 'IMPORT_FAILED');
  const choices = body.user_links && typeof body.user_links === 'object' ? body.user_links : {};
  try {
    for (const bundle of bundles) {
      const listsError = bundleListsError(bundle);
      if (listsError) return error(listsError, 400, 'IMPORT_FAILED');
    }
    if (user.role === 'admin') await cleanupStaleImports(env.DB);
    const links = await linkBundleUsers(
      env.DB,
      user,
      bundles.map((b) => parseBundleUsers(b.users)),
      choices
    );
    let results;
    const activeIds: number[] = [];
    const stagedUserIds = [...(links.invitedIds ?? []), ...(links.reservedStagedIds ?? [])];
    const maybeTouch = createImportHeartbeat(env.DB, () => activeIds, stagedUserIds);
    try {
      const stagedImports = await stageProjectImports(env.DB, user, bundles, links, activeIds, maybeTouch);
      results = stagedImports.map(({ project, counts }) => ({ project, counts }));
      await finalizeProjectImports(env.DB, stagedImports, stagedUserIds, maybeTouch);
    } catch (cause) {
      let err = cause;
      try {
        await deleteImportedProjects(env.DB, activeIds, err);
      } catch (projectError) {
        err = projectError;
      }
      try {
        await cleanupInvitedUsers(env.DB, stagedUserIds);
      } catch (cleanupErr) {
        console.error('Failed to roll back invited users:', stagedUserIds, cleanupErr);
        throw new Error(`${(err as Error).message} (後始末に失敗: ${(cleanupErr as Error).message})`);
      }
      throw err;
    }
    const users = { linked: new Set(links.byBundle.flatMap((refs) => [...refs.values()])).size, invited: links.invited };
    if (multiProject) return json({ ok: true, multiProject: true, projects: results, users }, 201);
    return json({ ok: true, ...results[0], users }, 201);
  } catch (e) {
    return error((e as Error).message, 400, 'IMPORT_FAILED');
  }
});
