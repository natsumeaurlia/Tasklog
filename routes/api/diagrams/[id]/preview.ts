import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { setRoomPreview } from '#server/diagrams/files.ts';

export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), setRoomPreview));
