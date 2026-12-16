-- Release membership is independent of the milestone planned on each issue.
CREATE TABLE project_releases (
  id TEXT PRIMARY KEY NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repo_id INTEGER REFERENCES github_repos(id) ON DELETE CASCADE,
  github_id INTEGER,
  tag TEXT NOT NULL,
  published_at TEXT NOT NULL,
  milestone_id INTEGER REFERENCES milestones(id) ON DELETE SET NULL,
  notes TEXT NOT NULL DEFAULT '',
  coverage TEXT NOT NULL,
  snapshot_json TEXT,
  UNIQUE(repo_id, github_id)
);
CREATE UNIQUE INDEX idx_release_tag ON project_releases(project_id, ifnull(repo_id, 0), tag);
CREATE INDEX idx_release_project ON project_releases(project_id, published_at DESC, id DESC);
CREATE INDEX idx_release_milestone ON project_releases(milestone_id, published_at DESC);
CREATE TABLE release_pulls (
  release_id TEXT NOT NULL REFERENCES project_releases(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY(release_id, number)
);
CREATE INDEX idx_release_pull_number ON release_pulls(number, release_id);
CREATE TABLE release_issues (
  release_id TEXT NOT NULL REFERENCES project_releases(id) ON DELETE CASCADE,
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  -- Zero marks an explicit key in the release or a commit. Other links came from a PR backfill.
  pull_number INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(release_id, issue_id, pull_number)
);
CREATE INDEX idx_release_issue ON release_issues(issue_id, release_id);
CREATE INDEX idx_merged_pull ON github_events(repo_id, ref_number, id DESC)
  WHERE event_type = 'pull_request' AND state = 'merged';
CREATE INDEX idx_github_links_event ON github_event_issues(event_id, project_id, issue_key);
CREATE INDEX idx_milestone_moves ON issue_comments(created_at, issue_id)
  WHERE instr(change_log_json, '"milestone_id"') > 0;
-- A key may be added to or removed from a merged PR after publication.
CREATE VIEW release_issue_links AS
  SELECT l.release_id, l.issue_id FROM release_issues l
  JOIN project_releases r ON r.id = l.release_id
  WHERE l.pull_number = 0 OR NOT EXISTS (
    SELECT 1 FROM github_events e WHERE e.repo_id = r.repo_id AND e.ref_number = l.pull_number
      AND e.event_type = 'pull_request' AND e.state = 'merged'
  )
  UNION ALL
  SELECT p.release_id, i.id AS issue_id
  FROM release_pulls p
  JOIN project_releases r ON r.id = p.release_id
  JOIN github_events ev ON ev.repo_id = r.repo_id AND ev.ref_number = p.number AND ev.id = (
    SELECT e.id FROM github_events e
    WHERE e.repo_id = r.repo_id AND e.ref_number = p.number AND e.event_type = 'pull_request' AND e.state = 'merged'
    ORDER BY e.id DESC LIMIT 1
  )
  JOIN github_event_issues l ON l.project_id = ev.project_id AND l.event_id = ev.id
  JOIN issues i ON i.project_id = l.project_id AND i.issue_key = l.issue_key;
