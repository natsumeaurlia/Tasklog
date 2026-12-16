import { describe, expect, test } from 'bun:test';
import { diagramRefs, parseDiagramLink } from '../../spec/diagrams/markdown.ts';
import { selectedMermaidSource, selectedTopLevelMermaid } from '../../spec/diagrams/mermaid-fence.ts';

const origin = 'https://tasklog.example';
describe('diagram references', () => {
  test('indexes ordinary links but only embeds standalone paragraphs', () => {
    const text = [
      '[受付](/diagrams/d_1?view=embed&anchor=a_1&rev=7)',
      '補足 [受付](/diagrams/d_1?view=embed&anchor=a_2)',
      ':::details 折りたたみ',
      '[比較](/diagrams/d_2?view=embed)',
      ':::',
    ].join('\n\n');
    expect(diagramRefs(text, origin)).toEqual([
      { id: 'd_1', anchor_id: 'a_1', rev: 7, view: 'embed' },
      { id: 'd_1', anchor_id: 'a_2', rev: undefined, view: 'link' },
      { id: 'd_2', anchor_id: undefined, rev: undefined, view: 'embed' },
    ]);
  });
  test('treats unfinished details, lists and table cells as links, not standalone embeds', () => {
    const ref = '[図](/diagrams/d_1?view=embed)';
    expect(diagramRefs(':::details 名前\n' + ref, origin).map((r) => r.view)).toEqual(['link']);
    expect(diagramRefs(':::details 名前\n' + ref + '\n:::', origin).map((r) => r.view)).toEqual(['embed']);
    expect(diagramRefs('- ' + ref + '\n  - ' + ref + '\n\n|' + ref + '|\n|---|\n|' + ref + '|', origin).map((r) => r.view)).toEqual([
      'link',
      'link',
      'link',
      'link',
    ]);
    expect(diagramRefs('~~~md\n:::details sample\n' + ref + '\n:::\n~~~', origin)).toEqual([]);
  });
  test('ignores code, quotations, pictures and HTML markup', () => {
    const code = '~~BAD~~'.replace('~~BAD~~', '```md\n[例](/diagrams/d_1?view=embed)\n```');
    expect(diagramRefs(code + '\n\n> [引用](/diagrams/d_1)\n\n![画像](/diagrams/d_2)\n\n<a href="/diagrams/d_3">図</a>', origin)).toEqual(
      []
    );
  });
  test('accepts only known query keys, without duplicates', () => {
    expect(parseDiagramLink('/diagrams/d_1?rev=1&rev=2', origin)).toBeUndefined();
    expect(parseDiagramLink('/diagrams/d_1?rev=0', origin)).toBeUndefined();
    expect(parseDiagramLink('https://elsewhere.example/diagrams/d_1', origin)).toBeUndefined();
    expect(parseDiagramLink('/diagrams/d_1?view=embed&foo=1', origin)).toBeUndefined();
  });
});

describe('selected Mermaid fence', () => {
  test('recognizes one complete top-level block and preserves source whitespace', () => {
    expect(selectedMermaidSource('```mermaid\nflowchart LR\n  a-->b \n```\n')).toBe('flowchart LR\n  a-->b \n');
    expect(selectedMermaidSource('~~~mermaid\r\nflowchart LR\r\n~~~~')).toBe('flowchart LR\r\n');
  });
  test('rejects a valid-looking selection inside a surrounding Markdown fence', () => {
    const block = '```mermaid\nflowchart LR\n  a-->b\n```';
    const prefix = '文書\n\n';
    const valid = prefix + block + '\n\n後続';
    const nested = prefix + '````md\n' + block + '\n````';
    expect(selectedTopLevelMermaid(valid, prefix.length, prefix.length + block.length)).toBe('flowchart LR\n  a-->b\n');
    expect(selectedTopLevelMermaid(nested, nested.indexOf(block), nested.indexOf(block) + block.length)).toBeUndefined();
  });
  test('accepts only whitespace after a complete fence and at most three spaces before the closer', () => {
    const source = '~~~mermaid\ngraph TD\n';
    expect(selectedMermaidSource(source + '    ~~~')).toBeUndefined();
    expect(selectedMermaidSource(source + '\t~~~')).toBeUndefined();
    const full = source + '   ~~~\n\n  ';
    expect(selectedTopLevelMermaid(full + '後続', 0, full.length)).toBe('graph TD\n');
    expect(selectedTopLevelMermaid(full + '後続', 0, full.length + 1)).toBeUndefined();
    const crlf = full.replaceAll('\n', '\r\n');
    expect(selectedTopLevelMermaid(crlf, 0, crlf.length)).toBe('graph TD\r\n');
  });
  test('rejects quoted, unfinished, empty, mixed or nested code examples', () => {
    for (const selection of [
      '> ```mermaid\n> graph LR\n> ```',
      '```mermaid\ngraph LR',
      '```mermaid\n  \n```',
      '```mermaid\ngraph LR\n```\nAfter',
      '````md\n```mermaid\ngraph LR\n```\n````',
      '```mermaid\ngraph LR\n````~',
    ])
      expect(selectedMermaidSource(selection)).toBeUndefined();
  });
});
