import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const read = (path: string) => readFileSync(require.resolve(path), 'utf8');

// Only ship the name-to-glyph table. The original stylesheets, brand source URLs and
// metadata are not needed in the editor. Store names in scenes: code points can change.
export function buildDiagramIcons() {
  type Entry = [string, string, string?, string?];
  const result: Entry[] = [];
  for (const [, name, code] of read('@mdi/font/scss/_variables.scss').matchAll(/"([\w-]+)":\s*([\da-f]+)/gi))
    result.push(['mdi:' + name, String.fromCodePoint(parseInt(code, 16))]);
  const tabler = new Map<string, Entry>();
  for (const [, name, code] of read('@tabler/icons-webfont/dist/tabler-icons.css').matchAll(
    /\.ti-([\w-]+):before\s*\{\s*content:\s*"\\([\da-f]+)"/gi
  )) {
    // Tabler lists some glyphs twice under alternate names. Search both, show one.
    const existing = tabler.get(code);
    if (existing) existing[3] = name;
    else tabler.set(code, ['tabler:' + name, String.fromCodePoint(parseInt(code, 16))]);
  }
  result.push(...tabler.values());
  const bootstrap: Record<string, number> = JSON.parse(read('bootstrap-icons/font/bootstrap-icons.json'));
  for (const [name, code] of Object.entries(bootstrap)) result.push(['bi:' + name, String.fromCodePoint(code)]);
  const brands: { slug: string; code: string; title: string }[] = JSON.parse(read('simple-icons-font/font/simple-icons.min.json'));
  for (const { slug, code, title } of brands) result.push(['simple:' + slug, String.fromCodePoint(parseInt(code, 16)), title]);
  return result;
}
