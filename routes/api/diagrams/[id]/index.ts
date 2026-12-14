import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { getDiagram, patchDiagram } from '#server/diagrams/catalog.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), getDiagram));
export const PATCH = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), patchDiagram));
