import type { CloudContext } from 'void';
import type { AuthGuard } from '../auth.ts';
import { apiContext, type ApiContext } from '../context.ts';
import { conflict, error, parseBody } from '../http.ts';
import type { AuthUser } from '../types.ts';
import { diagramAccess, diagramsEnabled, type DiagramAccess } from './access.ts';
import { DiagramError, invalid, unavailable } from './errors.ts';
import { requestId } from './requests.ts';

export type DiagramContext = ApiContext & { user: AuthUser; id: string; key: string; params: Record<string, string> };
export type DiagramHandler = (context: DiagramContext) => Promise<Response>;

/** All routes remain behind the existing API middleware and its session, origin and role checks. */
export async function diagramRoute(c: CloudContext, guard: AuthGuard, handler: DiagramHandler): Promise<Response> {
  if (guard.denied) return guard.denied;
  if (guard.user.link || !diagramsEnabled(c.env)) return error('図が見つかりません', 404, 'NOT_FOUND');
  try {
    const params = c.req.param();
    const key = c.req.method === 'GET' ? '' : requestId(c.req.raw);
    return await handler({ ...apiContext(c), user: guard.user, id: params.id || '', key, params });
  } catch (err) {
    if (!(err instanceof DiagramError)) throw err;
    if (err.current !== undefined) return conflict(err.current, err.message);
    return error(err.message, err.status, err.code);
  }
}

export async function visibleDiagram(ctx: DiagramContext, includeArchived = false): Promise<DiagramAccess> {
  return (await diagramAccess(ctx.env.DB, ctx.id, ctx.user.id, includeArchived)) ?? unavailable();
}

export async function inputBody(ctx: DiagramContext): Promise<Record<string, unknown>> {
  return parseBody(ctx.request);
}

export function numberParam(value: unknown, allowZero = false): number {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1))
    return invalid('数値の指定が正しくありません');
  return value;
}
export function pageSize(url: URL) {
  return Math.min(100, numberParam(url.searchParams.get('limit') ?? 30));
}
export function nameField(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value.trim()).length > 200 || value.includes('\u0000'))
    return invalid('名前は1文字以上200文字以内で指定してください');
  return value.trim();
}
