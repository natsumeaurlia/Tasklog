import { defineHandler } from 'void';
import { accountPolicy, requireAuth } from '#server/auth.ts';
import { error, json } from '#server/http.ts';
import { loadMfaAccount, mfaState, recoveryCodesRemaining } from '#server/mfa.ts';

/** Whether the caller's two-step verification is on, and whether the organization requires it. */
export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const [account, policy] = await Promise.all([loadMfaAccount(c.env.DB, user.id), accountPolicy(c.env.DB)]);
  if (!account) return error('ユーザーが見つかりません', 404, 'NOT_FOUND');
  const enabled = mfaState(account) === 'on';
  return json({
    enabled,
    enabled_at: account.mfa_enabled_at,
    recovery_codes_remaining: enabled ? recoveryCodesRemaining(account) : 0,
    required: policy.requireMfa,
  });
});
