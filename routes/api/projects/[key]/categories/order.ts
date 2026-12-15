import { defineHandler } from 'void';
import { reorderProjectResource, requireProjectAdmin } from '#server/projects.ts';

export const PUT = defineHandler(async (c) =>
  reorderProjectResource(c, await requireProjectAdmin(c, 'NOT_FOUND'), { table: 'categories', key: 'categories' })
);
