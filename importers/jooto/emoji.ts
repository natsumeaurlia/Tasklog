/**
 * The old CSV export writes emoji in comments as shortcodes (`:thumbsup:`). Only the shortcodes in this table are
 * turned back; any other `:word:` stays as written. Escapes keep the characters out of the source text.
 */
const SHORTCODES: Readonly<Partial<Record<string, string>>> = {
  thumbsup: '\u{1F44D}',
  blush: '\u{1F60A}',
  rocket: '\u{1F680}',
  pray: '\u{1F64F}',
  person_bowing: '\u{1F647}',
};

const SHORTCODE = /:([a-z0-9_+-]+):/g;

/**
 * Replaces the known shortcodes in a text. A `:word:` is replaced only when the word is in the table, so a time such
 * as `09:00:00` is left as it is. A colon that ends an unknown word may start the next shortcode.
 */
export function restoreEmoji(text: string): string {
  let out = '';
  let copied = 0;
  SHORTCODE.lastIndex = 0;
  for (let match = SHORTCODE.exec(text); match !== null; match = SHORTCODE.exec(text)) {
    const emoji = Object.hasOwn(SHORTCODES, match[1]) ? SHORTCODES[match[1]] : undefined;
    if (emoji === undefined) {
      SHORTCODE.lastIndex = match.index + match[0].length - 1;
      continue;
    }
    out += text.slice(copied, match.index) + emoji;
    copied = match.index + match[0].length;
  }
  return out + text.slice(copied);
}
