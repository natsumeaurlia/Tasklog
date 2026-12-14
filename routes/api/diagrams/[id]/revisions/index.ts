import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { listRevisions } from '#server/diagrams/catalog.ts';
import { save } from '#server/diagrams/writes.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), listRevisions));
export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), save));
