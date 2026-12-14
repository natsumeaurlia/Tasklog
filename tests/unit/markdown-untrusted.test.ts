import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';

// Computed path keeps the root type check out of the client code, which has its own tsconfig with the DOM types.
const markdownModulePath = '../../src/markdown.ts';
const { renderMarkdown } = await import(markdownModulePath);

const { window } = new JSDOM('');
const dom = { purify: createDOMPurify(window), document: window.document };
const render = (md: string, opts: { allowExternalImages?: boolean } = {}): string => renderMarkdown(md, { ...opts, dom });

describe(':::details blocks', () => {
  it('stay linear in size when the text smuggles placeholders of later blocks', () => {
    const blocks = Array.from({ length: 30 }, (_, i) => {
      const next = `TASKLOGDETAILBLOCKTASKLOGDETAILBLOCK${i + 1}END${i + 1}END`;
      return `:::details b${i}\n${next} ${next}\n:::`;
    }).join('\n\n');
    const html = render(blocks);
    assert.ok(html.length < 50_000, `grew to ${html.length}`);
    assert.equal((html.match(/<details/g) ?? []).length, 30);
  });

  it('still render in place', () => {
    const html = render('前\n\n:::details 見出し\n中身\n:::\n\n後');
    assert.ok(/前[\s\S]*<details[\s\S]*見出し[\s\S]*中身[\s\S]*<\/details>[\s\S]*後/.test(html), html);
  });
});

describe('model output with external images blocked', () => {
  const blocked = (md: string) => render(md, { allowExternalImages: false });

  it('loads nothing from another origin', () => {
    const html = blocked(
      [
        '<img src="//evil.example/a.png">',
        '<img src="/\\evil.example/b.png">',
        '<img src="/files/ok.png" srcset="https://evil.example/c.png 2x">',
        '<picture><source srcset="https://evil.example/d.png"><img src="/files/p.png"></picture>',
        '<svg><image href="https://evil.example/e.png"></image><filter><feImage href="https://evil.example/f.png"/></filter></svg>',
        '<math><mglyph src="https://evil.example/j.png"></mglyph></math>',
        '<table background="https://evil.example/g.png"><tr><td background="https://evil.example/h.png">x</td></tr></table>',
        '![md](https://evil.example/i.png)',
      ].join('\n\n')
    );
    assert.ok(!html.includes('evil.example'), html);
    assert.ok(html.includes('/files/ok.png'));
  });

  it('leaves user content as it was', () => {
    assert.ok(render('![md](https://cdn.example/i.png)').includes('https://cdn.example/i.png'));
  });
});
