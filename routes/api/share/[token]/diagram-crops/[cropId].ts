import { defineHandler } from 'void';
import { sha256Hex } from '#server/auth.ts';
import { rawParam } from '#server/context.ts';
import { cropUnavailable, servePublicCrop } from '#server/diagrams/public-crop.ts';
import { decodeShareToken } from '#server/share.ts';

export const GET = defineHandler(async (c) => {
  const token = decodeShareToken(rawParam(c, 'token'));
  if (!token) return cropUnavailable();
  return servePublicCrop(c.env, c.req.raw, rawParam(c, 'cropId'), { kind: 'issue', tokenHash: await sha256Hex(token) });
});
