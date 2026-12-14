import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { listSpaces, createTeam } from '#server/diagrams/spaces.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), listSpaces));
export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), createTeam));
