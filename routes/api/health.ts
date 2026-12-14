import { defineHandler } from 'void';
import { json } from '#server/http.ts';
import { BUILD } from '../../spec/build.ts';

const health = defineHandler(() => json({ status: 'ok', service: 'tasklog', build: BUILD, timestamp: new Date().toISOString() }));

export const GET = health;
export const POST = health;
export const PUT = health;
export const PATCH = health;
export const DELETE = health;
