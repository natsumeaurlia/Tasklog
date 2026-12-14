import { defineMiddleware } from 'void';
import { applyEdgeSecurity } from '#server/security.ts';

export default defineMiddleware(applyEdgeSecurity);
