import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { listDiagrams, createDiagram } from '#server/diagrams/catalog.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), listDiagrams));
export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), createDiagram));
