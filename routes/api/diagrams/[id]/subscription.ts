import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { readDiagramUpdates, setDiagramSubscription } from '#server/diagrams/subscriptions.ts';

export const PUT = defineHandler((c) => diagramRoute(c, requireSession(c.get('currentUser'), c.req.raw), setDiagramSubscription));
export const PATCH = defineHandler((c) => diagramRoute(c, requireSession(c.get('currentUser'), c.req.raw), readDiagramUpdates));
