import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { diagramContent, updateDiagramContent } from '#server/diagrams/compose.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), diagramContent));
export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), updateDiagramContent));
