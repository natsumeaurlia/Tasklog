import { defineHandler } from 'void';
import { json } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { isIssueMuted, setIssueMute } from '#server/notification-prefs.ts';

// GET /api/issues/:key/mute
export const GET = defineHandler(async (c) => {
  const { denied, user, issue } = await requireIssue(c);
  if (denied) return denied;
  return json({ muted: await isIssueMuted(c.env.DB, issue.id, user.id) });
});

// POST /api/issues/:key/mute
export const POST = defineHandler(async (c) => {
  const { denied, user, issue } = await requireIssue(c);
  if (denied) return denied;
  await setIssueMute(c.env.DB, issue.id, user.id, true);
  return json({ muted: true });
});

// DELETE /api/issues/:key/mute
export const DELETE = defineHandler(async (c) => {
  const { denied, user, issue } = await requireIssue(c);
  if (denied) return denied;
  await setIssueMute(c.env.DB, issue.id, user.id, false);
  return json({ muted: false });
});
