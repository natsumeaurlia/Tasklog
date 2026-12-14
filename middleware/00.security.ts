import { defineMiddleware } from 'void';
import { applyEdgeSecurity } from '#server/security.ts';
import { DEPLOYMENT_HEADER, deploymentHash } from '../spec/deployment.ts';

export default defineMiddleware(async (c, next) => {
  const result = await applyEdgeSecurity(c, next);
  const id = c.env.TASKLOG_VERSION_METADATA?.id;
  const path = c.req.path;
  if (id && (path === '/api/health' || (c.req.header(DEPLOYMENT_HEADER) === '1' && (path === '/' || path.startsWith('/assets/'))))) {
    c.header(DEPLOYMENT_HEADER, await deploymentHash(id));
    c.header('Cache-Control', 'no-store');
  }
  return result;
});
