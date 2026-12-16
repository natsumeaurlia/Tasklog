import { defineHandler } from 'void';
import { inboxResponses } from '#server/notification-inbox.ts';
import { requireProject } from '#server/projects.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  return inboxResponses(c, user, { id: project.id, role });
});
