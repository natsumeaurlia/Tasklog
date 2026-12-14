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

/** The selection must be one complete, top-level Mermaid fence, never a code example or a partial selection. */
export function selectedMermaidSource(selection: string): string | undefined {
  const block = /^(?: {0,3})(`{3,}|~{3,})mermaid[ \t]*\r?\n/i.exec(selection.trimEnd());
  if (!block) return;
  const trimmed = selection.trimEnd();
  const end = trimmed.slice(0, trimmed.lastIndexOf('\n') + 1);
  const close = trimmed.slice(end.length).trim();
  if (close.length < block[1].length || close !== block[1][0].repeat(close.length)) return;
  const tokens = marked.lexer(trimmed).filter((token) => token.type !== 'space');
  if (tokens.length !== 1 || tokens[0].type !== 'code' || tokens[0].lang?.toLowerCase() !== 'mermaid') return;
  const source = end.slice(block[0].length);
  return source.trim() ? source : undefined;
}

/** Check the surrounding Markdown as well as the selection, so examples inside other fences stay examples. */
export function selectedTopLevelMermaid(markdown: string, start: number, end: number): string | undefined {
  if (start < 0 || end <= start || end > markdown.length) return;
  const selected = markdown.slice(start, end);
  const source = selectedMermaidSource(selected);
  if (!source) return;
  let offset = 0;
  for (const token of marked.lexer(markdown)) {
    const cursor = markdown.indexOf(token.raw, offset);
    if (cursor < 0) return;
    offset = cursor + token.raw.length;
    if (cursor > start) return;
    if (cursor !== start) continue;
    if (token.type === 'code' && token.lang?.toLowerCase() === 'mermaid' && token.raw.trimEnd() === selected.trimEnd() && end <= offset) {
      return source;
    }
    return;
  }
}

export function diagramRefs(markdown: string, origin: string): DiagramReference[] {
  const refs: DiagramReference[] = [];
  function findInline(tokens: Token[], standalone: boolean): void {
    for (const token of tokens) {
      if (token.type === 'link') {
        const link = token as Tokens.Link;
        const ref = parseDiagramLink(link.href, origin);
        if (ref) refs.push({ ...ref, view: standalone ? ref.view : 'link' });
        continue;
      }
      if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
        findInline((token as Tokens.Strong).tokens, false);
      }
    }
  }
  const tokens = marked.lexer(markdown.replaceAll(/(^|\n):::details[^\n]*\n|(^|\n):::[ \t]*(?=\n|$)/g, '$1$2\n\n'));
  for (const token of tokens) {
    if (token.type === 'paragraph') {
      const entries = (token as Tokens.Paragraph).tokens;
      findInline(entries, entries.length === 1 && entries[0]?.type === 'link');
    }
    if (token.type === 'heading') findInline((token as Tokens.Heading).tokens, false);
  }
  return refs;
}
