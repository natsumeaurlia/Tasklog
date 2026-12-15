import { defineHandler } from 'void';
import { exchange } from '#server/connector/oauth.ts';

export const POST = defineHandler((c) => exchange(c.env, c.req.raw));
