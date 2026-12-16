ALTER TABLE diagrams ADD COLUMN voting_enabled INTEGER NOT NULL DEFAULT 0
  CONSTRAINT diagram_voting CHECK (voting_enabled IN (0,1));
