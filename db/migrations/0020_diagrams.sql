-- Diagram spaces and immutable revisions. Object data lives in the existing private R2 bucket.
CREATE TABLE diagram_spaces (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('personal','team','project')),
  name TEXT NOT NULL,
  owner_id INTEGER REFERENCES users(id),
  project_id INTEGER UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  CHECK ((kind='project' AND project_id IS NOT NULL AND owner_id IS NULL)
      OR (kind IN ('personal','team') AND owner_id IS NOT NULL AND project_id IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX ds_personal ON diagram_spaces(owner_id) WHERE kind='personal';
--> statement-breakpoint
CREATE TABLE diagram_members (
  space_id TEXT NOT NULL REFERENCES diagram_spaces(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('viewer','commenter','editor')),
  PRIMARY KEY(space_id,user_id)
);
--> statement-breakpoint
CREATE INDEX dm_user ON diagram_members(user_id,space_id);
--> statement-breakpoint
CREATE TABLE diagrams (
  id TEXT PRIMARY KEY NOT NULL,
  space_id TEXT NOT NULL REFERENCES diagram_spaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  format TEXT NOT NULL CHECK(format IN ('scene','drawio','mermaid')),
  write_mode TEXT NOT NULL DEFAULT 'single' CHECK(write_mode IN ('single','room')),
  epoch INTEGER NOT NULL DEFAULT 1 CHECK(epoch>=1),
  head INTEGER NOT NULL DEFAULT 0 CHECK(head>=0),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  archived_at TEXT
);
--> statement-breakpoint
CREATE INDEX dg_list ON diagrams(space_id,archived_at,updated_at DESC,id DESC);
--> statement-breakpoint
CREATE TABLE diagram_revisions (
  diagram_id TEXT NOT NULL REFERENCES diagrams(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL CHECK(rev>0),
  request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
  source_key TEXT NOT NULL, manifest_key TEXT NOT NULL, sha256 TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('auto','manual','review','restore','import')),
  preview_pending INTEGER NOT NULL DEFAULT 0 CHECK(preview_pending IN (0,1)),
  room_seq INTEGER, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(diagram_id,rev), UNIQUE(diagram_id,request_id)
);
--> statement-breakpoint
CREATE TABLE diagram_anchors (
  diagram_id TEXT NOT NULL REFERENCES diagrams(id) ON DELETE CASCADE,
  id TEXT NOT NULL, target_json TEXT NOT NULL CHECK(json_valid(target_json)),
  created_rev INTEGER NOT NULL,
  PRIMARY KEY(diagram_id,id),
  FOREIGN KEY(diagram_id,created_rev) REFERENCES diagram_revisions(diagram_id,rev)
);
--> statement-breakpoint
CREATE TABLE diagram_mentions (
  source_type TEXT NOT NULL CHECK(source_type IN ('issue','comment','wiki','document')),
  source_id INTEGER NOT NULL, occurrence INTEGER NOT NULL, body_hash TEXT NOT NULL,
  diagram_id TEXT NOT NULL REFERENCES diagrams(id) ON DELETE CASCADE,
  anchor_id TEXT, pinned_rev INTEGER, embedded INTEGER NOT NULL CHECK(embedded IN (0,1)),
  PRIMARY KEY(source_type,source_id,occurrence),
  FOREIGN KEY(diagram_id,anchor_id) REFERENCES diagram_anchors(diagram_id,id),
  FOREIGN KEY(diagram_id,pinned_rev) REFERENCES diagram_revisions(diagram_id,rev)
);
--> statement-breakpoint
CREATE INDEX dmn_target ON diagram_mentions(diagram_id,anchor_id,source_type,source_id);
--> statement-breakpoint
CREATE TABLE diagram_issue_links (
  id TEXT PRIMARY KEY NOT NULL, diagram_id TEXT NOT NULL, anchor_id TEXT NOT NULL,
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('work','bug','review','test')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY(diagram_id,anchor_id) REFERENCES diagram_anchors(diagram_id,id) ON DELETE CASCADE,
  UNIQUE(diagram_id,anchor_id,issue_id,role)
);
--> statement-breakpoint
CREATE INDEX dil_issue ON diagram_issue_links(issue_id,diagram_id);
--> statement-breakpoint
CREATE TABLE diagram_threads (
  id TEXT PRIMARY KEY NOT NULL, diagram_id TEXT NOT NULL, anchor_id TEXT NOT NULL,
  rev INTEGER NOT NULL, resolved_at TEXT,
  FOREIGN KEY(diagram_id,anchor_id) REFERENCES diagram_anchors(diagram_id,id) ON DELETE CASCADE,
  FOREIGN KEY(diagram_id,rev) REFERENCES diagram_revisions(diagram_id,rev)
);
--> statement-breakpoint
CREATE INDEX dt_target ON diagram_threads(diagram_id,anchor_id,resolved_at);
--> statement-breakpoint
CREATE TABLE diagram_messages (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES diagram_threads(id) ON DELETE CASCADE,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 10000),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX dmsg_list ON diagram_messages(thread_id,created_at,id);
--> statement-breakpoint
CREATE TABLE diagram_requests (
  actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  op TEXT NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK(json_valid(result_json)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(actor_id,op,request_id)
);
--> statement-breakpoint
CREATE TABLE diagram_blob_uploads (
  diagram_id TEXT NOT NULL REFERENCES diagrams(id) ON DELETE CASCADE,
  actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blob_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(diagram_id,actor_id,blob_id)
);
--> statement-breakpoint
CREATE INDEX dbu_actor ON diagram_blob_uploads(actor_id);
--> statement-breakpoint
CREATE INDEX dbu_blob ON diagram_blob_uploads(diagram_id,blob_id);

-- A hash is not a capability. Only the blobs in this revision are downloadable.
--> statement-breakpoint
CREATE TABLE diagram_revision_blobs (
  diagram_id TEXT NOT NULL, rev INTEGER NOT NULL, blob_id TEXT NOT NULL,
  PRIMARY KEY(diagram_id,rev,blob_id),
  FOREIGN KEY(diagram_id,rev) REFERENCES diagram_revisions(diagram_id,rev) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX drb_blob ON diagram_revision_blobs(diagram_id,blob_id);

--> statement-breakpoint
CREATE TABLE diagram_effects (
  event_id TEXT NOT NULL, issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  effect TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retry_after TEXT,
  payload_json TEXT CHECK(payload_json IS NULL OR json_valid(payload_json)),
  PRIMARY KEY(event_id,effect)
);
--> statement-breakpoint
CREATE INDEX de_pending ON diagram_effects(state,retry_after);
--> statement-breakpoint
CREATE INDEX de_issue ON diagram_effects(issue_id);

-- Keep the prefix after a project cascades its diagrams. Collection is a separate, delayed job.
--> statement-breakpoint
CREATE TABLE diagram_cleanup (
  prefix TEXT PRIMARY KEY NOT NULL,
  queued_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE TRIGGER diagram_queue_cleanup BEFORE DELETE ON diagrams
BEGIN
  INSERT OR IGNORE INTO diagram_cleanup(prefix) VALUES ('diagrams/v1/' || OLD.id || '/');
END;
--> statement-breakpoint
CREATE TRIGGER diagram_forget_issue AFTER DELETE ON issues
BEGIN
  DELETE FROM diagram_mentions WHERE source_type = 'issue' AND source_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER diagram_forget_comment AFTER DELETE ON issue_comments
BEGIN
  DELETE FROM diagram_mentions WHERE source_type = 'comment' AND source_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER diagram_forget_wiki AFTER DELETE ON wikis
BEGIN
  DELETE FROM diagram_mentions WHERE source_type = 'wiki' AND source_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER diagram_forget_document AFTER DELETE ON documents
BEGIN
  DELETE FROM diagram_mentions WHERE source_type = 'document' AND source_id = OLD.id;
END;
