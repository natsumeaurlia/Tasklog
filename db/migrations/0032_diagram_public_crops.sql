-- No rows are backfilled. An existing share alone never publishes a diagram.
CREATE TABLE diagram_public_crops (
  id TEXT PRIMARY KEY NOT NULL,
  diagram_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  page_id TEXT NOT NULL,
  preview_id TEXT NOT NULL,
  region_json TEXT NOT NULL CHECK(json_valid(region_json)),
  width INTEGER NOT NULL CHECK(width>0),
  height INTEGER NOT NULL CHECK(height>0),
  image_sha256 TEXT NOT NULL CHECK(length(image_sha256)=64),
  publisher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  issue_share_id INTEGER REFERENCES issue_share_links(id) ON DELETE CASCADE,
  project_share_id INTEGER REFERENCES project_share_links(id) ON DELETE CASCADE,
  link_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK((issue_share_id IS NULL) <> (project_share_id IS NULL)),
  FOREIGN KEY(diagram_id,rev,preview_id) REFERENCES diagram_revision_blobs(diagram_id,rev,blob_id)
);
--> statement-breakpoint
CREATE INDEX dpc_rev ON diagram_public_crops(diagram_id,rev,preview_id);
--> statement-breakpoint
CREATE INDEX dpc_issue ON diagram_public_crops(issue_share_id,created_at,id);
--> statement-breakpoint
CREATE INDEX dpc_project ON diagram_public_crops(project_share_id,created_at,id);
--> statement-breakpoint
CREATE INDEX dpc_publisher ON diagram_public_crops(publisher_id);
--> statement-breakpoint
CREATE INDEX dpc_scope ON diagram_public_crops(project_id);
--> statement-breakpoint
-- Disabling, then re-enabling a link must not silently republish old crops.
CREATE TRIGGER dpc_issue_reset AFTER UPDATE OF enabled,token_hash,issue_id ON issue_share_links
WHEN NEW.enabled<>1 OR NEW.token_hash<>OLD.token_hash OR NEW.issue_id<>OLD.issue_id
BEGIN
  DELETE FROM diagram_public_crops WHERE issue_share_id=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER dpc_project_reset AFTER UPDATE OF token_hash,password_hash,project_id ON project_share_links
WHEN NEW.token_hash<>OLD.token_hash OR NEW.password_hash IS NOT OLD.password_hash OR NEW.project_id<>OLD.project_id
BEGIN
  DELETE FROM diagram_public_crops WHERE project_share_id=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER dpc_issue_move AFTER UPDATE OF project_id ON issues
WHEN NEW.project_id<>OLD.project_id
BEGIN
  DELETE FROM diagram_public_crops WHERE issue_share_id IN (SELECT id FROM issue_share_links WHERE issue_id=OLD.id);
END;
--> statement-breakpoint
CREATE TRIGGER dpc_diagram_reset AFTER UPDATE OF archived_at,space_id ON diagrams
WHEN NEW.archived_at IS NOT NULL OR NEW.space_id<>OLD.space_id
BEGIN
  DELETE FROM diagram_public_crops WHERE diagram_id=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER dpc_project_archive AFTER UPDATE OF archived ON projects
WHEN NEW.archived=1
BEGIN
  DELETE FROM diagram_public_crops WHERE project_id=OLD.id;
END;
