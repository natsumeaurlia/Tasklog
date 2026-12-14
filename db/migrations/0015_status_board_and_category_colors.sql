-- Statuses kept off the board, and coloured categories in an order set by hand. A display order of 0 lists by name.
ALTER TABLE statuses ADD COLUMN hidden_on_board INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE categories ADD COLUMN color TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE categories ADD COLUMN display_order INTEGER NOT NULL DEFAULT 0;
