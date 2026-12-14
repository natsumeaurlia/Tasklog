import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import { IssueValidationError, checkIssueInput, createIssue, mergeCustomFields } from '#server/issues.ts';
import type { CheckedIssueInput } from '#server/issues.ts';
import { requireProject } from '#server/projects.ts';

// Batch create multiple issues ("一括登録")
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const rows: Record<string, unknown>[] = (Array.isArray(body.issues) ? body.issues : [])
    .slice(0, 100)
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
    .map((item) => ({ ...item, summary: typeof item.summary === 'string' ? item.summary.trim() : '' }))
    .filter((item) => item.summary !== '');
  if (rows.length === 0) return error('登録する課題を入力してください', 400);
  // Required custom fields cannot be filled in from the batch form, so the batch is refused before anything is added.
  const customFields = await mergeCustomFields(env.DB, project.id, {}, {});
  if (customFields.error !== null)
    return error(`${customFields.error}。一括登録では入力できないため、課題の追加画面から登録してください`, 400);

  // Every row is checked before the first one is added, so a refused batch adds nothing.
  const inputs: CheckedIssueInput[] = [];
  for (const [index, item] of rows.entries()) {
    const checked = await checkIssueInput(env.DB, project.id, item);
    if (checked.error !== null) return error(`${index + 1}行目: ${checked.error}`, 400);
    inputs.push(checked.input);
  }

  const createdKeys: string[] = [];
  for (const item of inputs) {
    try {
      const issue = await createIssue(env, ctx, user, project, item, new URL(request.url).origin);
      createdKeys.push(issue.issue_key);
    } catch (err) {
      if (err instanceof IssueValidationError) return error(`${createdKeys.length + 1}行目: ${err.message}`, 400);
      throw err;
    }
  }
  return json({ created: createdKeys.length, issueKeys: createdKeys }, 201);
});
