import { defineHandler } from 'void';
import { register } from '#server/connector/oauth.ts';

export const POST = defineHandler((c) => register(c.env, c.req.raw));
