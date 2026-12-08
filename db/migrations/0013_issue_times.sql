-- Optional time of day for the start and due dates. '' means the date has no time.
ALTER TABLE issues ADD COLUMN start_time TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE issues ADD COLUMN due_time TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE issue_checklist_items ADD COLUMN start_time TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE issue_checklist_items ADD COLUMN due_time TEXT NOT NULL DEFAULT '';
