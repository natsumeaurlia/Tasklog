import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { transferSpace } from '#server/diagrams/spaces.ts';

export const PATCH = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), transferSpace));
