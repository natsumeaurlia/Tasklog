import { aiAvailable } from './ai.ts';
import { accountPolicyFromOrg } from './auth.ts';
import type { ApiContext } from './context.ts';
import { PRIORITIES, RESOLUTIONS } from './db.ts';
import { resolveMailTransport } from './email.ts';
import { json } from './http.ts';
import { visibleProjects } from './projects.ts';
import { ssoReady } from './sso.ts';
import { DEFAULT_THEME } from './themes.ts';
import type { AuthUser, OrgSettingsRow, SpaceSettingsRow, UserRow } from './types.ts';

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** Sign-in accepts an email address or a user ID in one field, so an account's email must not look like a user ID. */
export function validEmail(email: string | undefined): email is string {
  return !!email && EMAIL.test(email);
}

export const AVATAR_COLORS = ['#4263EB', '#1C7ED6', '#7048E8', '#AE3EC9', '#D6336C', '#E03131', '#E8590C', '#495057'];

type BootstrapSpace = Pick<SpaceSettingsRow, 'id' | 'space_name' | 'theme' | 'allow_signup'>;

/** GET /api/bootstrap and GET /api/auth/me answer with the same payload. */
/** Deletes a user. `projects.created_by` is the one reference to users without ON DELETE, so it is cleared first. */
export async function deleteUserRow(db: D1Database, userId: number): Promise<void> {
  await db.prepare('UPDATE projects SET created_by = NULL WHERE created_by = ?').bind(userId).run();
  await db.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
}

export async function bootstrapResponse({
  env,
  user,
  mfaSetupRequired,
}: Pick<ApiContext, 'env' | 'user' | 'mfaSetupRequired'>): Promise<Response> {
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare('SELECT id, space_name, theme, allow_signup FROM space_settings WHERE id = 1'),
    env.DB.prepare('SELECT 1 as has_user FROM users LIMIT 1'),
    env.DB.prepare('SELECT * FROM org_settings WHERE id = 1'),
  ];
  if (user) {
    const visible = visibleProjects(user, 'n.project_id');
    stmts.push(
      env.DB.prepare(
        `SELECT COUNT(*) as cnt
         FROM notifications n
         LEFT JOIN notification_snoozes ns ON ns.notification_id = n.id AND ns.user_id = n.user_id
         WHERE n.user_id = ?
           AND n.is_read = 0
           AND (n.project_id IS NULL OR ${visible.sql})
           AND (ns.snoozed_until IS NULL OR ns.snoozed_until <= datetime('now'))`
      ).bind(user.id, ...visible.params),
      env.DB.prepare('SELECT email_notifications FROM users WHERE id = ?').bind(user.id)
    );
    if (user.role === 'admin') {
      stmts.push(env.DB.prepare("SELECT COUNT(*) as cnt FROM users WHERE status = 'pending'"));
    }
  }
  const batchRes = await env.DB.batch(stmts);
  const space = (batchRes[0].results[0] as BootstrapSpace | undefined) ?? null;
  const hasUser = batchRes[1].results.length > 0;
  const org = (batchRes[2].results[0] as OrgSettingsRow | undefined) ?? null;
  const sso = ssoReady(org) ? org : null;
  const policy = accountPolicyFromOrg(org);
  const mail = await resolveMailTransport(env, org);
  let unreadNotifications = 0;
  let pendingUsers = 0;
  let fullUser: (AuthUser & { email_notifications?: number }) | null = user;
  if (user) {
    const nRow = batchRes[3].results[0] as { cnt: number } | undefined;
    const uRow = batchRes[4].results[0] as Pick<UserRow, 'email_notifications'> | undefined;
    unreadNotifications = nRow?.cnt || 0;
    fullUser = { ...user, email_notifications: uRow?.email_notifications ?? 1 };
    if (user.role === 'admin') {
      const pRow = batchRes[5].results[0] as { cnt: number } | undefined;
      pendingUsers = pRow?.cnt || 0;
    }
  }
  return json({
    space: space || { space_name: 'Tasklog Space', theme: DEFAULT_THEME, allow_signup: 1 },
    user: fullUser,
    needsSetup: !hasUser,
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
