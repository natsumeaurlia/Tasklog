import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { listDiagramUpdates } from '#server/diagrams/subscriptions.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireSession(c.get('currentUser'), c.req.raw), listDiagramUpdates));
