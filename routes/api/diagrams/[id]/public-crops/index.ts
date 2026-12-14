import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { listPublicCrops, publishCrop } from '#server/diagrams/public-crop.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), listPublicCrops));
export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), publishCrop));
