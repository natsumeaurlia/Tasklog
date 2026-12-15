import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { composeDiagram } from '#server/diagrams/compose.ts';

export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), composeDiagram));
