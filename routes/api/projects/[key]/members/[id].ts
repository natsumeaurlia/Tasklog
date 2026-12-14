import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { snapshotRooms } from '#server/diagrams/recheck.ts';
import { deleteProjectResource, requireProjectAdmin } from '#server/projects.ts';

export const DELETE = defineHandler(async (c) => {
  const guard = await requireProjectAdmin(c, 'NOT_FOUND');
  if (guard.denied) return guard.denied;
  const refresh = await snapshotRooms(apiContext(c), { project: guard.project.id });
  const result = await deleteProjectResource(c, guard, 'project_members', { idCol: 'user_id' });
  if (result.ok) refresh?.();
  return result;
});
