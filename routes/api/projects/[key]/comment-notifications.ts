import { defineHandler } from 'void';
import { inboxPage } from '#server/notification-inbox.ts';
import { requireProject } from '#server/projects.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  return inboxPage(c, user, { id: project.id, role });
});
