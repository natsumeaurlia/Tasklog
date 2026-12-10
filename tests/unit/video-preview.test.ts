import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as downloadRoute from '../../routes/api/attachments/[id]/download.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import { parseByteRange } from '../../server/byte-range.ts';
import { attachmentContentType } from '../../server/files.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// Computed paths keep the root type check out of the client code, which has its own tsconfig with the DOM types.
const markdownModulePath = '../../src/markdown.ts';
const videoModulePath = '../../src/video-embed.ts';
const { isEmbeddedFile, renderMarkdown } = await import(markdownModulePath);
const { isVideoFilename, videoEmbedFor } = await import(videoModulePath);

const { window } = new JSDOM('');
const dom = { purify: createDOMPurify(window), document: window.document };
const render = (md: string, opts: { allowExternalImages?: boolean } = {}): string => renderMarkdown(md, { ...opts, dom });

/** The rendered Markdown parsed back into nodes, to assert on structure rather than on spelling. */
function parse(md: string) {
  const tpl = window.document.createElement('template');
  tpl.innerHTML = render(md);
  return tpl.content;
}

const PLAYER =
  '<figure class="md-video-embed"><video class="md-video-player" controls="" playsinline="" preload="metadata" src="/api/attachments/1/download"></video>';

describe('video links in Markdown', () => {
  it('plays a same-origin .mp4 link or embed inline in a figure with a download caption', () => {
    for (const md of ['[demo.mp4](/api/attachments/1/download)', '![demo.mp4](/api/attachments/1/download)']) {
      assert.equal(
        render(md),
        `${PLAYER}<figcaption class="md-video-caption"><a href="/api/attachments/1/download" download="demo.mp4">demo.mp4</a></figcaption></figure>\n`
      );
    }
  });

  it('recognizes every video extension in any case, from the label or from the path', () => {
    for (const md of [
      '[clip.webm](/api/attachments/1/download)',
      '[CLIP.MOV](/api/attachments/1/download)',
      '[clip.m4v](/api/attachments/1/download)',
      '![clip.ogv](/api/attachments/1/download)',
      '[demo](/files/demo.MP4?v=2#t=3)',
    ]) {
      const fragment = parse(md);
      assert.equal(fragment.querySelectorAll('figure.md-video-embed > video.md-video-player').length, 1, md);
      assert.equal(fragment.querySelector('p'), null, md);
    }
    assert.equal(parse('[demo](/files/demo.MP4?v=2#t=3)').querySelector('video')!.getAttribute('src'), '/files/demo.MP4?v=2#t=3');
    assert.equal(parse('[clip.webm](/api/attachments/1/download)').querySelector('figcaption a')!.textContent, 'clip.webm');
  });

  it('never nests the figure in a paragraph and keeps the sentence around an inline video', () => {
    const fragment = parse('Watch [demo.mp4](/api/attachments/1/download) before the call.');
    assert.equal(fragment.querySelector('p figure'), null);
    assert.deepEqual(
      [...fragment.children].map((el) => [el.tagName, el.textContent]),
      [
        ['P', 'Watch'],
        ['FIGURE', 'demo.mp4'],
        ['P', 'before the call.'],
      ]
    );
  });

  it('splits paragraphs with soft line breaks around the player without stray breaks', () => {
    const html = render('Intro line\n![demo.mp4](/api/attachments/1/download)\nAfter line');
    assert.ok(html.startsWith('<p>Intro line</p>\n<figure class="md-video-embed">'), html);
    assert.ok(html.endsWith('</figure>\n<p>After line</p>\n'), html);
  });

  it('plays a video standing alone in a list item', () => {
    const fragment = parse('- [demo.mp4](/api/attachments/1/download)\n- notes');
    assert.equal(fragment.querySelectorAll('li > figure.md-video-embed > video').length, 1);
    assert.equal(fragment.querySelectorAll('li')[1].textContent, 'notes');
  });

  it('leaves a video nested in emphasis as a link, so the paragraph stays intact', () => {
    const fragment = parse('See **[demo.mp4](/api/attachments/1/download)** now');
    assert.equal(fragment.querySelector('video'), null);
    assert.equal(fragment.querySelector('p strong a')!.getAttribute('href'), '/api/attachments/1/download');
  });

  it('keeps external and protocol-relative video URLs as links, since CSP plays media only from this origin', () => {
    for (const md of [
      '[a.mp4](https://example.com/a.mp4)',
      '![a.mp4](https://example.com/a.mp4)',
      '[a.mp4](//evil.com/a.mp4)',
      '[a.mp4](/\\evil.com/a.mp4)',
      '[a.mp4](/x/..//evil.com/a.mp4)',
    ]) {
      const fragment = parse(md);
      assert.equal(fragment.querySelector('video'), null, md);
      assert.equal(fragment.querySelector('a[href^="//"], a[href^="/\\\\"]'), null, md);
    }
    assert.equal(parse('[a.mp4](//evil.com/a.mp4)').textContent.trim(), 'a.mp4');
    assert.equal(parse('[a.mp4](https://example.com/a.mp4)').querySelector('a')!.getAttribute('href'), 'https://example.com/a.mp4');
  });

  it('turns embeds of videos this origin cannot play into links or plain text, never broken images', () => {
    const external = parse('![a.mp4](https://example.com/a.mp4)');
    assert.equal(external.querySelector('img'), null);
    assert.equal(external.querySelector('p > a')!.getAttribute('href'), 'https://example.com/a.mp4');
    assert.equal(external.querySelector('p > a')!.textContent, 'a.mp4');
    for (const md of ['![a.mp4](//evil.com/a.mp4)', '![a.mp4](data:video/mp4;base64,AAAA)', '![a.mp4](javascript:alert(1))']) {
      const fragment = parse(md);
      assert.equal(fragment.querySelector('img, a, video'), null, md);
      assert.equal(fragment.textContent.trim(), 'a.mp4', md);
    }
    assert.equal(parse('![](/x/..//evil.com/a.mp4)').querySelector('img, a[href^="//"], video'), null);
  });

  it('removes script from video payloads and unsafe schemes', () => {
    const raw = render('<video src=x onerror=alert(1) autoplay></video>');
    assert.ok(!/onerror|autoplay|<video/i.test(raw), raw);

    const js = parse('[a.mp4](javascript:alert(1))');
    assert.equal(js.querySelector('video'), null);
    assert.ok(!/javascript:/i.test(render('[a.mp4](javascript:alert(1))')));
    assert.equal(parse('[a.mp4](data:video/mp4;base64,AAAA)').querySelector('video'), null);

    const own = render(
      '<video src="/api/attachments/1/download" autoplay onplay="alert(1)" style="color:red" poster="https://evil/p.png"></video>'
    );
    assert.equal(own, '<p><video src="/api/attachments/1/download" controls=""></video></p>\n');

    const sourced = parse('<video><source src="https://evil.com/a.mp4"></video><video><source src="/api/attachments/2/download"></video>');
    assert.deepEqual(
      [...sourced.querySelectorAll('video source')].map((s) => s.getAttribute('src')),
      ['/api/attachments/2/download']
    );
    assert.equal(sourced.querySelectorAll('video').length, 1);
  });

  it('decodes character references in the URL once, so queries stay intact and encoded schemes are caught', () => {
    const query = parse('[demo.mp4](/files/demo.mp4?a=1&amp;b=2)');
    assert.equal(query.querySelector('video')!.getAttribute('src'), '/files/demo.mp4?a=1&b=2');
    assert.equal(query.querySelector('figcaption a')!.getAttribute('href'), '/files/demo.mp4?a=1&b=2');
    for (const md of [
      '![demo.mp4](javascript&#58;alert(1))',
      '[demo.mp4](javascript&colon;alert(1))',
      '![demo.mp4](&#47;/evil.com/a.mp4)',
    ]) {
      const fragment = parse(md);
      assert.equal(fragment.querySelector('img, a, video'), null, md);
      assert.equal(fragment.textContent.trim(), 'demo.mp4', md);
    }
  });

  it('keeps responsive image sources in <picture>', () => {
    const fragment = parse('<picture><source srcset="https://example.com/a.webp" type="image/webp"><img src="/a.png" alt="a"></picture>');
    assert.equal(fragment.querySelector('picture source')!.getAttribute('srcset'), 'https://example.com/a.webp');
  });

  it('escapes the filename it shows in the caption', () => {
    const fragment = parse('[<img src=x onerror=alert(1)>.mp4](/api/attachments/1/download)');
    assert.equal(fragment.querySelector('img'), null);
    assert.equal(fragment.querySelectorAll('figure video').length, 1);
  });

  it('keeps a caption whose filename looks like an issue key intact, and still links keys outside links', () => {
    const fragment = parse('[DEMO-1.mp4](/api/attachments/1/download)\n\nSee DEMO-2 and [DEMO-3 notes](/docs/3)');
    const caption = fragment.querySelector('figcaption')!;
    assert.equal(caption.innerHTML, '<a href="/api/attachments/1/download" download="DEMO-1.mp4">DEMO-1.mp4</a>');
    assert.deepEqual(
      [...fragment.querySelectorAll('p a')].map((a) => [a.getAttribute('href'), a.textContent]),
      [
        ['/view/DEMO-2', 'DEMO-2'],
        ['/docs/3', 'DEMO-3 notes'],
      ]
    );
  });

  it('keeps relative video links clickable and never nests a link inside a link', () => {
    for (const md of ['[video](./demo.mp4)', '[demo.mp4](demo.mp4)']) {
      const link = parse(md).querySelector('p > a')!;
      assert.equal(link.getAttribute('href'), md.slice(md.indexOf('(') + 1, -1), md);
    }
    assert.equal(parse('![demo.mp4](./demo.mp4)').querySelector('p > a')!.getAttribute('href'), './demo.mp4');

    for (const md of ['[![demo.mp4](/api/attachments/1/download)](/docs/1)', '[**![a.mp4](https://example.com/a.mp4)**](/docs/1)']) {
      const fragment = parse(md);
      assert.equal(fragment.querySelectorAll('a').length, 1, md);
      assert.equal(fragment.querySelector('a')!.getAttribute('href'), '/docs/1', md);
      assert.ok(fragment.querySelector('a')!.textContent.endsWith('.mp4'), md);
      assert.equal(fragment.querySelector('img, video'), null, md);
    }
  });

  it('leaves other attachments as ordinary links', () => {
    const fragment = parse('[spec.pdf](/api/attachments/5/download)');
    assert.equal(fragment.querySelector('video'), null);
    assert.equal(fragment.querySelector('p > a')!.getAttribute('href'), '/api/attachments/5/download');
  });

  it('plays videos inside collapsible :::details blocks too', () => {
    const fragment = parse(':::details Demo\n[demo.mp4](/api/attachments/1/download)\n:::');
    assert.equal(fragment.querySelectorAll('details .fold-toggle-body > figure.md-video-embed > video').length, 1);
  });
});

describe('video helpers', () => {
  it('matches video names and same-origin paths only', () => {
    assert.ok(isVideoFilename('Demo.WebM'));
    assert.ok(!isVideoFilename('demo.mp4.txt'));
    assert.deepEqual(videoEmbedFor('/files/a.mov', ''), { src: '/files/a.mov', filename: 'a.mov' });
    assert.equal(videoEmbedFor('/\tevil.com/a.mp4', 'a.mp4'), null);
    assert.equal(videoEmbedFor('relative/a.mp4', 'a.mp4'), null);
    assert.equal(videoEmbedFor('/x/..//evil.com/a.mp4', 'a.mp4'), null);
  });

  it('inserts uploaded images and videos as embeds and other files as links', () => {
    assert.ok(isEmbeddedFile({ name: 'shot.png', type: 'image/png' }));
    assert.ok(isEmbeddedFile({ name: 'demo.mp4', type: 'video/mp4' }));
    assert.ok(isEmbeddedFile({ name: 'demo.mov', type: '' }));
    assert.ok(!isEmbeddedFile({ name: 'spec.pdf', type: 'application/pdf' }));
  });
});

describe('Range header parsing', () => {
  it('resolves explicit, open-ended and suffix ranges', () => {
    assert.deepEqual(parseByteRange('bytes=0-3', 10), { start: 0, end: 3 });
    assert.deepEqual(parseByteRange('bytes=4-', 10), { start: 4, end: 9 });
    assert.deepEqual(parseByteRange('bytes=-3', 10), { start: 7, end: 9 });
    assert.deepEqual(parseByteRange('bytes=-30', 10), { start: 0, end: 9 });
    assert.deepEqual(parseByteRange('bytes=5-99', 10), { start: 5, end: 9 });
  });

  it('rejects malformed, multiple and unsatisfiable ranges', () => {
    for (const header of ['bytes=10-', 'bytes=5-2', 'bytes=-0', 'bytes=-', 'items=0-1', 'bytes=0-1,3-4', 'bytes=abc']) {
      assert.equal(parseByteRange(header, 10), null, header);
    }
    assert.equal(parseByteRange('bytes=-5', 0), null);
  });

  it('names a video type for generic stored types only', () => {
    assert.equal(attachmentContentType('application/octet-stream', 'demo.mp4'), 'video/mp4');
    assert.equal(attachmentContentType('', 'demo.MOV'), 'video/quicktime');
    assert.equal(attachmentContentType(null, 'demo.webm'), 'video/webm');
    assert.equal(attachmentContentType('', 'demo.ogv'), 'video/ogg');
    assert.equal(attachmentContentType('', 'demo.m4v'), 'video/mp4');
    assert.equal(attachmentContentType('image/png', 'demo.mp4'), 'image/png');
    assert.equal(attachmentContentType('application/octet-stream', 'data.bin'), 'application/octet-stream');
    assert.equal(attachmentContentType('', 'data.bin'), 'application/octet-stream');
    assert.equal(attachmentContentType('', 'demo.constructor'), 'application/octet-stream');
    assert.equal(attachmentContentType('application/octet-stream', 'demo.__proto__'), 'application/octet-stream');
  });
});

describe('attachment download with Range', () => {
  const BYTES = '0123456789';

  async function uploaded(filename: string, contentType: string) {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp({ DB, STORAGE: createMemoryBucket(), APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/attachments/:id/download': downloadRoute,
      '/api/projects/:key/files/upload': uploadRoute,
    });
    const headers = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
    const up = await app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers,
      body: { filename, content_type: contentType, content_base64: Buffer.from(BYTES).toString('base64') },
    });
    assert.equal(up.status, 201);
    const url = `/api/attachments/${up.data.attachment.id}/download`;
    return (range?: string) => app.request(url, { headers: range === undefined ? headers : { ...headers, Range: range } });
  }

  it('serves the whole file with Accept-Ranges and Content-Length', async () => {
    const download = await uploaded('demo.mp4', 'video/mp4');
    const res = await download();
    assert.equal(res.status, 200);
    assert.equal(res.data, BYTES);
    assert.equal(res.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(res.headers.get('Content-Length'), '10');
    assert.equal(res.headers.get('Content-Type'), 'video/mp4');
    assert.equal(res.headers.get('Content-Disposition'), "inline; filename*=UTF-8''demo.mp4");
  });

  it('answers explicit, open-ended and suffix ranges with exact 206 slices', async () => {
    const download = await uploaded('demo.mp4', 'video/mp4');
    const cases: [string, string, string][] = [
      ['bytes=2-5', '2345', 'bytes 2-5/10'],
      ['bytes=7-', '789', 'bytes 7-9/10'],
      ['bytes=-4', '6789', 'bytes 6-9/10'],
      ['bytes=8-100', '89', 'bytes 8-9/10'],
    ];
    for (const [range, body, contentRange] of cases) {
      const res = await download(range);
      assert.equal(res.status, 206, range);
      assert.equal(res.data, body, range);
      assert.equal(res.headers.get('Content-Range'), contentRange, range);
      assert.equal(res.headers.get('Content-Length'), String(body.length), range);
      assert.equal(res.headers.get('Accept-Ranges'), 'bytes', range);
      assert.equal(res.headers.get('Content-Type'), 'video/mp4', range);
    }
  });

  it('refuses malformed and out-of-bounds ranges with 416 and the total size', async () => {
    const download = await uploaded('demo.mp4', 'video/mp4');
    for (const range of ['bytes=10-', 'bytes=6-2', 'pages=1-2', 'bytes=0-1,4-5']) {
      const res = await download(range);
      assert.equal(res.status, 416, range);
      assert.equal(res.headers.get('Content-Range'), 'bytes */10', range);
      assert.equal(res.headers.get('Accept-Ranges'), 'bytes', range);
    }
  });

  it('plays video and audio stored with parameters inline under their bare types', async () => {
    for (const [name, stored, bare] of [
      ['clip.webm', 'video/webm;codecs=vp9', 'video/webm'],
      ['note.ogg', 'audio/ogg;codecs=opus', 'audio/ogg'],
    ]) {
      const res = await (await uploaded(name, stored))('bytes=0-3');
      assert.equal(res.status, 206);
      assert.equal(res.data, '0123');
      assert.equal(res.headers.get('Content-Type'), bare);
      assert.equal(res.headers.get('Content-Disposition'), `inline; filename*=UTF-8''${name}`);
    }
  });

  it('serves an .mp4 stored as application/octet-stream inline as video/mp4', async () => {
    const download = await uploaded('upload.mp4', 'application/octet-stream');
    const res = await download();
    assert.equal(res.headers.get('Content-Type'), 'video/mp4');
    assert.equal(res.headers.get('Content-Disposition'), "inline; filename*=UTF-8''upload.mp4");
    assert.equal(res.headers.get('Content-Security-Policy'), null);
  });

  it('serves a file whose extension names an Object property as a generic attachment', async () => {
    const download = await uploaded('demo.constructor', 'application/octet-stream');
    const res = await download();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'application/octet-stream');
    assert.equal(res.headers.get('Content-Disposition'), "attachment; filename*=UTF-8''demo.constructor");
  });

  it('still saves other generic files as attachments', async () => {
    const download = await uploaded('data.bin', 'application/octet-stream');
    const res = await download('bytes=0-1');
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('Content-Type'), 'application/octet-stream');
    assert.equal(res.headers.get('Content-Disposition'), "attachment; filename*=UTF-8''data.bin");
    assert.equal(res.headers.get('Content-Security-Policy'), "sandbox; default-src 'none'");
  });
});
