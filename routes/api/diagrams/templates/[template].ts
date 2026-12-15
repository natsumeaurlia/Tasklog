import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { getTemplate } from '#server/diagrams/compose.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), getTemplate));
