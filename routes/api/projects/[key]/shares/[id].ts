import { defineHandler } from 'void';
import { deleteProjectResource, requireProjectAdmin } from '#server/projects.ts';

export const DELETE = defineHandler(async (c) =>
  deleteProjectResource(c, await requireProjectAdmin(c), 'project_share_links', { notFoundMessage: '共有リンクが見つかりません' })
);
