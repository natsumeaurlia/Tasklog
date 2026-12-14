import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { setMember } from '#server/diagrams/spaces.ts';

export const PUT = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), setMember));
export const DELETE = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), setMember));
