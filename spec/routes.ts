/**
 * How a URL template of the catalogue maps to the route file that serves it. Route files follow the
 * file-based routing of `routes/`: `[name]` is a parameter, `[...name]` takes the rest of the path,
 * and `index.ts` stands for its directory.
 */

/** Segments of the URL a route file serves, given its path under `routes/`, such as `api/issues/[key]/index.ts`. */
function fileSegments(file: string): string[] {
  const segments = file.replace(/\.ts$/, '').split('/');
  if (segments.at(-1) === 'index') segments.pop();
  return segments;
}

const isFileParam = (segment: string): boolean => segment.startsWith('[') && segment.endsWith(']');
const isTemplateParam = (segment: string): boolean => segment.startsWith('{') && segment.endsWith('}');

/** The router pattern of a route file: `api/issues/[key]/index.ts` is `/api/issues/:key`. */
export function routePattern(file: string): string {
  const segments = fileSegments(file).map((segment) => {
    if (!isFileParam(segment)) return segment;
    const name = segment.slice(1, -1);
    return name === '...' ? '*' : name.startsWith('...') ? `:${name.slice(3)}{.+}` : `:${name}`;
  });
  return `/${segments.join('/')}`;
}

/**
 * The route file that serves a URL template such as `/api/issues/{issue}/comments`, or null.
 * A template parameter needs a file parameter in its place. A fixed template segment is served by the
 * file with the same fixed segment, and otherwise by a file with a parameter there.
 */
export function findRouteFile(template: string, files: readonly string[]): string | null {
  const wanted = template.split('/').filter(Boolean);
  let best: { file: string; fixed: number } | null = null;
  for (const file of files) {
    const segments = fileSegments(file);
    if (segments.length !== wanted.length || segments.some((segment) => segment === '[...]')) continue;
    let fixed = 0;
    const serves = wanted.every((segment, index) => {
      const candidate = segments[index];
      if (isFileParam(candidate)) return true;
      if (isTemplateParam(segment) || candidate !== segment) return false;
      fixed++;
      return true;
    });
    if (serves && (!best || fixed > best.fixed)) best = { file, fixed };
  }
  return best ? best.file : null;
}
