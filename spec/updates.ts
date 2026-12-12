/** Re-evaluated in the same D1 statement as each approval and the Worker cutover. */
export const OPERATOR_SQL = `EXISTS (
  SELECT 1 FROM update_operators o
  JOIN users u ON u.id = o.user_id
  JOIN sessions s ON s.user_id = u.id
  JOIN org_settings org ON org.id = 1
  WHERE u.id = ? AND s.id = ? AND s.expires_at > datetime('now')
    AND u.role = 'admin' AND u.status = 'active'
    AND (s.auth_method <> 'password' OR org.require_mfa = 0 OR u.mfa_enabled_at IS NOT NULL)
)`;
export const RUNNING_SQL = "status IN ('queued','checking','switching','verifying','unknown')";
export const AVAILABLE_SQL = 'NOT EXISTS (SELECT 1 FROM update_maintenance)';
export const FRESH_SQL =
  AVAILABLE_SQL +
  ' AND ' +
  'checked_at BETWEEN unixepoch() - 129600 AND unixepoch() AND reason IS NULL AND last_seen BETWEEN unixepoch()-300 AND unixepoch()';
export interface Installation {
  runner_id: string;
  last_seen: number | null;
  worker_version: string;
  build_id: string;
  candidate_id: string | null;
  target_version: string | null;
  target_build: string | null;
  integrity: string | null;
  checked_at: number | null;
  reason: string | null;
}
export interface UpdateJob {
  id: string;
  target_version: string;
  status: 'queued' | 'checking' | 'switching' | 'verifying' | 'unknown' | 'done' | 'failed' | 'restored';
  created_at: number;
  reason: string | null;
}
