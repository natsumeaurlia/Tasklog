import { defineHandler } from 'void';
import { deleteProjectResource, requireProjectAdmin, updateProjectResource } from '#server/projects.ts';

export const PATCH = defineHandler(async (c) =>
  updateProjectResource(c, await requireProjectAdmin(c, 'NOT_FOUND'), {
    table: 'categories',
    key: 'category',
    emptyNameError: 'カテゴリー名を入力してください',
  })
);

export const DELETE = defineHandler(async (c) => deleteProjectResource(c, await requireProjectAdmin(c, 'NOT_FOUND'), 'categories'));
