-- Normalize any unrecognized stored theme identifier to the default theme ('indigo').
UPDATE projects
SET theme = 'indigo'
WHERE theme NOT IN ('indigo', 'teal', 'emerald', 'charcoal', 'rose', 'navy', 'sky', 'forest', 'lavender', 'warm-orange');
--> statement-breakpoint
UPDATE space_settings
SET theme = 'indigo'
WHERE theme NOT IN ('indigo', 'teal', 'emerald', 'charcoal', 'rose', 'navy', 'sky', 'forest', 'lavender', 'warm-orange');
