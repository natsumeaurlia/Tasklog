-- Updating a source invalidates its index in the same transaction. Old
-- targets are evidence for unchanged references, never visible backlinks.
CREATE TRIGGER diagram_invalidate_issue AFTER UPDATE OF description ON issues
WHEN NEW.description IS NOT OLD.description
BEGIN
  DELETE FROM diagram_mentions WHERE source_type='issue' AND source_id=NEW.id
    AND instr(COALESCE(NEW.description,''),'/diagrams/')=0;
  UPDATE diagram_mentions SET body_hash='' WHERE source_type='issue' AND source_id=NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER diagram_invalidate_comment AFTER UPDATE OF content ON issue_comments
WHEN NEW.content IS NOT OLD.content
BEGIN
  DELETE FROM diagram_mentions WHERE source_type='comment' AND source_id=NEW.id
    AND instr(COALESCE(NEW.content,''),'/diagrams/')=0;
  UPDATE diagram_mentions SET body_hash='' WHERE source_type='comment' AND source_id=NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER diagram_invalidate_wiki AFTER UPDATE OF content ON wikis
WHEN NEW.content IS NOT OLD.content
BEGIN
  DELETE FROM diagram_mentions WHERE source_type='wiki' AND source_id=NEW.id
    AND instr(COALESCE(NEW.content,''),'/diagrams/')=0;
  UPDATE diagram_mentions SET body_hash='' WHERE source_type='wiki' AND source_id=NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER diagram_invalidate_document AFTER UPDATE OF content ON documents
WHEN NEW.content IS NOT OLD.content
BEGIN
  DELETE FROM diagram_mentions WHERE source_type='document' AND source_id=NEW.id
    AND instr(COALESCE(NEW.content,''),'/diagrams/')=0;
  UPDATE diagram_mentions SET body_hash='' WHERE source_type='document' AND source_id=NEW.id;
END;
