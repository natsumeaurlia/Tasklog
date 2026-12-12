import { defineHandler } from 'void';
import { json } from '#server/http.ts';
import { BUILD } from '../../spec/build.ts';
import { DEPLOYMENT_HEADER, deploymentHash } from '../../spec/deployment.ts';

const health = defineHandler(async (c) => {
  const versionId = c.env.TASKLOG_VERSION_METADATA?.id;
  const response = json({ status: 'ok', service: 'tasklog', build: BUILD, timestamp: new Date().toISOString() });
  if (versionId) response.headers.set(DEPLOYMENT_HEADER, await deploymentHash(versionId));
  return response;
});

export const GET = health;
export const POST = health;
export const PUT = health;
export const PATCH = health;
export const DELETE = health;
