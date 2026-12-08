import { defineHandler } from 'void';
import { reorderProjectResource, requireProject } from '#server/projects.ts';

export const PUT = defineHandler(async (c) =>
  reorderProjectResource(c, await requireProject(c, 'NOT_FOUND'), { table: 'categories', key: 'categories' })
);
