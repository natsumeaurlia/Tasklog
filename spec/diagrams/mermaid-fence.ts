import { marked } from 'marked';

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
