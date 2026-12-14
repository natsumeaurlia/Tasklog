-- Register the selected operator and the scheduled Worker in one statement, including on reconfiguration.
ALTER TABLE update_install ADD COLUMN registered_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE TRIGGER register_update_operator
AFTER INSERT ON update_install
WHEN NEW.registered_by IS NOT NULL
BEGIN
  INSERT INTO update_operators(user_id)
    SELECT id FROM users WHERE id = NEW.registered_by AND role = 'admin' AND status = 'active'
    ON CONFLICT(user_id) DO NOTHING;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM update_operators o JOIN users u ON o.user_id = u.id
      WHERE u.id = NEW.registered_by AND u.role = 'admin' AND u.status = 'active'
  ) THEN RAISE(ABORT, 'inactive update operator') END;
END;
--> statement-breakpoint
-- A rejected approval consumed its request ID, but no traffic moved. Require a new approval.
CREATE TRIGGER renew_update_approval
AFTER UPDATE OF status ON update_jobs
WHEN OLD.status IN ('queued','checking') AND NEW.status = 'failed'
     AND NEW.reason = 'permission' AND NEW.target_worker IS NULL
BEGIN
  UPDATE update_install SET candidate_id = NEW.id
  WHERE id = 1 AND candidate_id = NEW.candidate_id AND worker_version = NEW.source_worker AND build_id = NEW.source_build;
END;
