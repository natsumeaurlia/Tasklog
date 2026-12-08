/** Sidebar themes the stylesheet defines (`[data-project-theme='...']` in src/css/tasklog.css). */
const THEME_IDS = ['indigo', 'teal', 'emerald', 'charcoal', 'rose', 'navy', 'sky', 'forest', 'lavender', 'warm-orange'] as const;

export function isThemeId(value: unknown): value is (typeof THEME_IDS)[number] {
  return typeof value === 'string' && (THEME_IDS as readonly string[]).includes(value);
}

/** The theme a new space or project gets. */
export const DEFAULT_THEME = 'indigo';
