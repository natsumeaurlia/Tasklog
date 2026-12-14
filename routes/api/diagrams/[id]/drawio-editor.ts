import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { drawioEditor } from '#server/diagrams/drawio-editor.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireSession(c.get('currentUser'), c.req.raw), drawioEditor));
