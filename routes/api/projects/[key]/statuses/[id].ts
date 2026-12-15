import { defineHandler } from 'void';
import { deleteProjectResource, requireProjectAdmin, updateProjectResource } from '#server/projects.ts';

export const PATCH = defineHandler(async (c) =>
  updateProjectResource(c, await requireProjectAdmin(c, 'NOT_FOUND'), {
    table: 'statuses',
    key: 'status',
    emptyNameError: '状態名を入力してください',
  })
);

export const DELETE = defineHandler(async (c) => deleteProjectResource(c, await requireProjectAdmin(c, 'NOT_FOUND'), 'statuses'));
