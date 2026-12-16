-- Private votes belong to an immutable revision and an anchor of the same diagram.
CREATE TABLE diagram_votes (
  diagram_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  anchor_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(diagram_id,rev,anchor_id,user_id),
  FOREIGN KEY(diagram_id,rev) REFERENCES diagram_revisions(diagram_id,rev) ON DELETE CASCADE,
  FOREIGN KEY(diagram_id,anchor_id) REFERENCES diagram_anchors(diagram_id,id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX dv_user ON diagram_votes(user_id);
