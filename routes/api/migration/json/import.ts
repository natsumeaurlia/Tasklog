import { defineHandler } from 'void';
import { requireNonGuest } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import { bundleListsError } from '#server/import-chunks.ts';
import { importTasklogBundle, linkBundleUsers, parseBundleUsers } from '#server/import-export.ts';
import type { ImportedProject } from '#server/import-export.ts';
import type { RequestBody } from '#server/types.ts';

// Import portable JSON bundle (single project or multi-project space bundle).
// `user_links` maps a bundle user's ref to the Tasklog user id the importer picked, or null for no link.
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  // A JSON `null` is a body too, and `parseBody` passes it through.
  const body = ((await parseBody(request)) as RequestBody | null) ?? {};
  const multiProject = Array.isArray(body.projects) && body.projects.length > 0;
  const bundles: RequestBody[] = multiProject ? body.projects : body.project ? [body] : [];
  if (bundles.length === 0) return error('有効なTasklogエクスポートJSONを指定してください', 400);
  const choices = body.user_links && typeof body.user_links === 'object' ? body.user_links : {};
  try {
    // Every project is checked before anyone is invited or any project is made.
    for (const bundle of bundles) {
      const listsError = bundleListsError(bundle);
      if (listsError) return error(listsError, 400, 'IMPORT_FAILED');
    }
    const links = await linkBundleUsers(
      env.DB,
      user,
      bundles.flatMap((b) => parseBundleUsers(b.users)),
      choices
    );
    const results: ImportedProject[] = [];
    for (const bundle of bundles) results.push(await importTasklogBundle(env.DB, user, bundle, links));
    const users = { linked: links.byRef.size, invited: links.invited };
    if (multiProject) return json({ ok: true, multiProject: true, projects: results, users }, 201);
    return json({ ok: true, ...results[0], users }, 201);
  } catch (e) {
    return error((e as Error).message, 400, 'IMPORT_FAILED');
  }
});
