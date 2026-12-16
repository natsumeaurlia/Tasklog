import { marked, type Token, type Tokens } from 'marked';

export interface DiagramReference {
  id: string;
  anchor_id?: string;
  rev?: number;
  view: 'link' | 'embed';
}

const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/;

export function parseDiagramLink(href: string, base: string): DiagramReference | undefined {
  if (!href.startsWith('/') && !/^https?:\/\//i.test(href)) return;
  if (href.startsWith('//') || href.includes('\\')) return;
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return;
  }
  if (url.origin !== new URL(base).origin || url.hash || url.username || url.password) return;
  const id = url.pathname.match(/^\/diagrams\/([^/]+)$/)?.[1];
  if (!id || !ID.test(id)) return;
  const fields = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    if (!['view', 'anchor', 'rev'].includes(key) || fields.has(key)) return;
    fields.set(key, value);
  }
  const anchor_id = fields.get('anchor');
  const rawRev = fields.get('rev');
  const rawView = fields.get('view');
  if (anchor_id !== undefined && !ID.test(anchor_id)) return;
  if (rawView !== undefined && rawView !== 'embed') return;
  const rev = rawRev === undefined ? undefined : Number(rawRev);
  if (rev !== undefined && (!/^[1-9]\d*$/.test(rawRev ?? '') || !Number.isSafeInteger(rev))) return;
  return { id, anchor_id, rev, view: rawView === 'embed' ? 'embed' : 'link' };
}

/** Only paired, top-level markers open a fold. Leave unfinished Markdown
 * and examples in code fences untouched for the normal Markdown lexer. */
export function replaceDetails(markdown: string, render: (title: string, body: string) => string): string {
  if (!markdown.includes(':::details')) return markdown;
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const parts: string[] = [];
  let from = 0;
  let opening = -1;
  let fence = '';
  for (const [i, line] of lines.entries()) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = '';
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }
    if (opening < 0) {
      if (/^:::details(?:[ \t]|$)/.test(line)) opening = i;
    } else if (/^:::[ \t]*$/.test(line)) {
      parts.push(
        lines.slice(from, opening).join('\n'),
        render(
          lines[opening].slice(10).trim(),
          lines
            .slice(opening + 1, i)
            .join('\n')
            .trim()
        )
      );
      opening = -1;
      from = i + 1;
    }
  }
  parts.push(lines.slice(from).join('\n'));
  return parts.join('\n');
}

function isList(token: Token): token is Tokens.List {
  return token.type === 'list' && Array.isArray(token.items);
}

function isTable(token: Token): token is Tokens.Table {
  return token.type === 'table' && Array.isArray(token.header) && Array.isArray(token.rows);
}

export function diagramRefs(markdown: string, origin: string): DiagramReference[] {
  const refs: DiagramReference[] = [];
  function findInline(tokens: Token[], standalone: boolean): void {
    for (const token of tokens) {
      if (token.type === 'link' && typeof token.href === 'string') {
        const ref = parseDiagramLink(token.href, origin);
        if (ref) refs.push({ ...ref, view: standalone ? ref.view : 'link' });
        continue;
      }
      if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
        findInline(token.tokens ?? [], false);
      }
    }
  }
  function blocks(tokens: Token[], topLevel: boolean) {
    for (const token of tokens) {
      if (token.type === 'paragraph' || token.type === 'heading' || token.type === 'text') {
        const entries = token.tokens ?? [];
        findInline(entries, topLevel && token.type === 'paragraph' && entries.length === 1 && entries[0]?.type === 'link');
      } else if (isList(token)) {
        for (const item of token.items) blocks(item.tokens, false);
      } else if (isTable(token)) {
        for (const row of [token.header, ...token.rows]) for (const cell of row) findInline(cell.tokens, false);
      }
    }
  }
  blocks(marked.lexer(replaceDetails(markdown, (_title, body) => '\n' + body + '\n')), true);
  return refs;
}
