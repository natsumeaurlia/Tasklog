import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { sendSignupApprovedEmail } from '#server/account-email.ts';
import { recordAuditLog } from '#server/audit.ts';
import { requireAdmin } from '#server/auth.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { ownsDiagramSpace } from '#server/diagrams/access.ts';
import { snapshotRooms } from '#server/diagrams/recheck.ts';
import { deleteOwnerWithHandoff } from '#server/diagrams/spaces.ts';
import { describeMailResult } from '#server/email.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { resumeCopies } from '#server/memory.ts';
import { orm } from '#server/orm.ts';
import { users } from '#server/schema.ts';
import type { AuthUser, UserRow } from '#server/types.ts';
import { deleteUserRow } from '#server/users.ts';

type TargetGuard = { denied: Response; user: null; targetId: null } | { denied: null; user: AuthUser; targetId: number };

/** What both handlers check first: `:id` is a number, then the caller is an admin. */
function requireAdminAndTarget(c: CloudContext): TargetGuard {
  const id = digitsParam(c, 'id');
  if (id === null) return { denied: apiNotFound(c), user: null, targetId: null };
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return { denied, user: null, targetId: null };
  return { denied: null, user, targetId: Number(id) };
}

/**
 * Updates a user's role, approves a pending signup, or reactivates a suspended account, from the Organization Users tab.
 * An approval mails the user that they can sign in; `mail` says whether it went out.
 */
export const PATCH = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, user, targetId } = requireAdminAndTarget(c);
  if (denied) return denied;
  const visible = await env.DB.prepare('SELECT id FROM users WHERE id = ? AND import_staging = 0').bind(targetId).first();
  if (!visible) return error('ユーザーが見つかりません', 404, 'NOT_FOUND');
  const body = await parseBody(request);
  let mail: ReturnType<typeof describeMailResult> | undefined;
  if (body.status === 'active') {
    const res = await env.DB.prepare(
      "UPDATE users SET status = 'active', updated_at = ? WHERE id = ? AND status = 'pending' AND import_staging = 0"
    )
      .bind(nowSql(), targetId)
      .run();
    if (res.meta.changes) {
      await recordAuditLog(env.DB, { user, action: 'ユーザー登録を承認', category: 'user', target: `user#${targetId}`, request });
      // A row deleted in between still fails on null.
      const approved = ((await orm(env.DB)
        .select({ name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, targetId))
        .get()) ?? null)!;
      mail = describeMailResult(await sendSignupApprovedEmail(env, { origin: url.origin, user: approved }), approved.email);
    } else {
      const resumed = await env.DB.prepare(
        "UPDATE users SET status = 'active', updated_at = ? WHERE id = ? AND status = 'suspended' AND import_staging = 0"
      )
        .bind(nowSql(), targetId)
        .run();
      if (resumed.meta.changes) {
        await recordAuditLog(env.DB, { user, action: 'ユーザーの停止を解除', category: 'user', target: `user#${targetId}`, request });
        await resumeCopies(env, targetId);
      }
    }
  }
  if (body.role && ['admin', 'member', 'guest'].includes(body.role)) {
    const refresh = await snapshotRooms(apiContext(c), { user: targetId });
    const roleRes = await env.DB.prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ? AND import_staging = 0')
      .bind(body.role, nowSql(), targetId)
      .run();
    if (roleRes.meta.changes) {
      refresh?.();
      if (body.role === 'guest') {
        // A guest is at most a project member. Left stored, the administrator role would come back if the user is made a member again.
        await env.DB.prepare("UPDATE project_members SET role = 'member' WHERE user_id = ? AND role = 'admin'").bind(targetId).run();
      }
      await recordAuditLog(env.DB, {
        user,
        action: 'ユーザー権限を変更',
        category: 'user',
        target: `user#${targetId} -> ${body.role}`,
        request,
      });
    }
  }
  const updated = await env.DB.prepare(
    'SELECT id, user_id, email, name, role, avatar_color, created_at FROM users WHERE id = ? AND import_staging = 0'
  )
    .bind(targetId)
    .first<Pick<UserRow, 'id' | 'user_id' | 'email' | 'name' | 'role' | 'avatar_color' | 'created_at'>>();
  if (!updated) return error('ユーザーが見つかりません', 404, 'NOT_FOUND');
  return json({ user: updated, mail });
});

export const DELETE = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user, targetId } = requireAdminAndTarget(c);
  if (denied) return denied;
  if (targetId === user.id) return error('自分自身は削除できません', 400);
  const target = await env.DB.prepare('SELECT email FROM users WHERE id = ? AND import_staging = 0')
    .bind(targetId)
    .first<Pick<UserRow, 'email'>>();
  if (!target) return error('ユーザーが見つかりません', 404, 'NOT_FOUND');
  const owned = await ownsDiagramSpace(env.DB, targetId);
  if (owned && new URL(request.url).searchParams.get('transfer_diagrams_to') !== String(user.id))
    return error('所有者本人が図のスペースを移管するか、削除時に管理者が引き継いでください', 409, 'DIAGRAM_SPACE_OWNER');
  const refresh = await snapshotRooms(apiContext(c), { user: targetId });
  if (owned) {
    if (!(await deleteOwnerWithHandoff(env.DB, targetId, user.id))) return error('削除できませんでした', 409);
  } else await deleteUserRow(env.DB, targetId);
  refresh?.();
  await recordAuditLog(env.DB, {
    user,
    action: owned ? '図の所有権を引き継いでユーザーを削除' : 'ユーザーを削除',
    category: 'user',
    target: target.email,
    request,
  });
  return json({ ok: true });
});
