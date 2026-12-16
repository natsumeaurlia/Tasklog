-- Store one private read cursor per viewer and diagram. Committed revisions
-- themselves are the notification events; no room presence or retry can create a second event.
CREATE TABLE diagram_watchers (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  diagram_id TEXT NOT NULL REFERENCES diagrams(id) ON DELETE CASCADE,
  seen_rev INTEGER NOT NULL CHECK(seen_rev >= 0),
  PRIMARY KEY(user_id,diagram_id)
);
--> statement-breakpoint
CREATE INDEX dw_diagram ON diagram_watchers(diagram_id);
