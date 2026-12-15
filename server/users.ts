import { BUILD } from '../spec/build.ts';
import { updateOperator } from './updates.ts';
import { count, eq, sql } from 'drizzle-orm';
import { aiAvailable } from './ai.ts';
import { accountPolicyFromOrg } from './auth.ts';
import type { ApiContext } from './context.ts';
import { PRIORITIES, RESOLUTIONS } from './db.ts';
import { resolveMailTransport } from './email.ts';
import { json } from './http.ts';
import { orm, rawBatchItem } from './orm.ts';
import { visibleInternalSql, visibleProjects } from './projects.ts';
import { orgSettings, projects, spaceSettings, users } from './schema.ts';
import { ssoReady } from './sso.ts';
import { DEFAULT_THEME } from './themes.ts';
import type { AuthUser } from './types.ts';

// Characters that let an address read as a link or markup in a mail client (`a@evil.example/login`) are refused.
const EMAIL = /^[^\s@/\\:?#<>"]+@[^\s@/\\:?#<>"]+$/;
const MAX_EMAIL_LENGTH = 254;

/** Sign-in accepts an email address or a user ID in one field, so an account's email must not look like a user ID. */
export function validEmail(email: string | undefined): email is string {
  return !!email && email.length <= MAX_EMAIL_LENGTH && EMAIL.test(email);
}

export const AVATAR_COLORS = ['#4263EB', '#1C7ED6', '#7048E8', '#AE3EC9', '#D6336C', '#E03131', '#E8590C', '#495057'];

/** Deletes a user. `projects.created_by` is the one reference to users without ON DELETE, so it is cleared first. */
export async function deleteUserRow(db: D1Database, userId: number): Promise<void> {
  await orm(db).update(projects).set({ created_by: null }).where(eq(projects.created_by, userId));
  await orm(db).delete(users).where(eq(users.id, userId));
}

/** A reaction can outlive access to an internal note. Use the same scope for the bell list and its counts. */
export function notificationScope(user: AuthUser) {
  const visible = visibleProjects(user, 'n.project_id');
  const internal = visibleInternalSql(user, 'n.project_id', 'cm.is_internal');
  return {
    sql: `n.user_id = ? AND (n.project_id IS NULL OR ${visible.sql})
      AND (n.reason != 'reaction' OR EXISTS (
        SELECT 1 FROM issue_comments cm JOIN comment_reactions cr ON cr.comment_id = cm.id
        WHERE cm.id = n.comment_id AND cm.issue_id = n.issue_id AND cr.user_id = n.sender_id AND ${internal.sql}
      ))`,
    params: [user.id, ...visible.params, ...internal.params],
  };
}

/** The bell counts active notifications across all projects the caller can open. */
export function unreadNotificationsStatement(db: D1Database, user: AuthUser): D1PreparedStatement {
  const scope = notificationScope(user);
  return db
    .prepare(
      `SELECT COUNT(*) as cnt
     FROM notifications n
     LEFT JOIN notification_snoozes ns ON ns.notification_id = n.id AND ns.user_id = n.user_id
     WHERE ${scope.sql}
       AND n.is_read = 0
       AND (ns.snoozed_until IS NULL OR ns.snoozed_until <= datetime('now'))`
    )
    .bind(...scope.params);
}

/** GET /api/bootstrap and GET /api/auth/me answer with the same payload. */
export async function bootstrapResponse({
  request,
  env,
  user,
  mfaSetupRequired,
}: Pick<ApiContext, 'request' | 'env' | 'user' | 'mfaSetupRequired'>): Promise<Response> {
  const db = orm(env.DB);
  const { id, space_name, theme, allow_signup } = spaceSettings;
  const spaceItem = rawBatchItem(env.DB, db.select({ id, space_name, theme, allow_signup }).from(spaceSettings).where(eq(id, 1)));
  const has_user = sql`1`.as('has_user');
  const anyUserItem = rawBatchItem(env.DB, db.select({ has_user }).from(users).limit(1));
  const orgItem = rawBatchItem(env.DB, db.select().from(orgSettings).where(eq(orgSettings.id, 1)));
  const stmts: D1PreparedStatement[] = [spaceItem.statement, anyUserItem.statement, orgItem.statement];
  let batchRes: D1Result[];
  let unreadNotifications = 0;
  let pendingUsers = 0;
  let fullUser: (AuthUser & { email_notifications?: number }) | null = user;
  if (user) {
    const { email_notifications } = users;
    const mailItem = rawBatchItem(env.DB, db.select({ email_notifications }).from(users).where(eq(users.id, user.id)));
    const cnt = count().as('cnt');
    const pendingItem = user.role === 'admin' && rawBatchItem(env.DB, db.select({ cnt }).from(users).where(eq(users.status, 'pending')));
    stmts.push(unreadNotificationsStatement(env.DB, user), mailItem.statement);
    if (pendingItem) stmts.push(pendingItem.statement);
    batchRes = await env.DB.batch(stmts);
    const nRow = batchRes[3].results[0] as { cnt: number } | undefined;
    unreadNotifications = nRow?.cnt || 0;
    fullUser = { ...user, email_notifications: mailItem.rows(batchRes[4]).at(0)?.email_notifications ?? 1 };
    if (pendingItem) pendingUsers = pendingItem.rows(batchRes[5]).at(0)?.cnt || 0;
  } else {
    batchRes = await env.DB.batch(stmts);
  }
  const space = spaceItem.rows(batchRes[0]).at(0) ?? null;
  const hasUser = anyUserItem.rows(batchRes[1]).length > 0;
  const org = orgItem.rows(batchRes[2]).at(0) ?? null;
  const sso = ssoReady(org) ? org : null;
  const policy = accountPolicyFromOrg(org);
  const mail = await resolveMailTransport(env, org);
  return json({
    space: space || { space_name: 'Tasklog Space', theme: DEFAULT_THEME, allow_signup: 1 },
    user: fullUser,
    build: BUILD,
    canUpdate: !!(await updateOperator({ request, user, env, mfaSetupRequired })),
    needsSetup: !hasUser,
    setupTokenRequired: !hasUser && !!env.SETUP_TOKEN,
    ssoEnabled: !!sso,
    ssoProviderName: sso?.sso_provider_name || 'SSO',
    aiAvailable: aiAvailable(env, org),
    importProjectGuest: true,
    unreadNotifications,
    pendingUsers,
    /** The organization requires two-step verification and this session has not set it up: the app shows enrolment only. */
    mfaSetupRequired,
    passwordMinLength: policy.passwordMinLength,
    /** Only admins may sign in with a password; everyone else signs in through SSO. */
    ssoEnforced: policy.ssoEnforced,
    /** A reset link can reach its owner only when this deployment can send mail, so the sign-in screen offers it only then. */
    passwordResetByMail: mail.ready,
    priorities: PRIORITIES,
    resolutions: RESOLUTIONS,
  });
}
