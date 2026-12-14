import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { restore } from '#server/diagrams/writes.ts';

export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), restore));
