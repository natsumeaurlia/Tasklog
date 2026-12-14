import { defineHandler } from 'void';
import { diagramRoute } from '#server/diagrams/api.ts';
import { listDiagrams } from '#server/diagrams/catalog.ts';
import { requireProject } from '#server/projects.ts';

export const GET = defineHandler(async (c) => {
  const guard = await requireProject(c);
  if (guard.denied) return guard.denied;
  return diagramRoute(c, guard, (ctx) => listDiagrams(ctx, guard.project.id));
});
