-- An optional time of day for an issue's start and due dates. '' means the date has no time.
ALTER TABLE issues ADD COLUMN start_time TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE issues ADD COLUMN due_time TEXT NOT NULL DEFAULT '';
