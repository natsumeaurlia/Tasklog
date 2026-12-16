-- The five-minute connector sweep filters by expiry alone. The existing
-- user, project and grant indexes cannot narrow this range.
CREATE INDEX IF NOT EXISTS mcp_grants_expiry ON mcp_grants(expires_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mcp_subscriptions_expiry ON mcp_subscriptions(expires_at);
--> statement-breakpoint
-- Periodic challenge cleanup spans all accounts, irrespective of user_id.
CREATE INDEX IF NOT EXISTS idx_mfa_challenges_created ON mfa_challenges(created_at);
