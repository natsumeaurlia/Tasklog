import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createInboundTestHarness } from 'void/email/testing';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import inboundHandler from '../../email/_default.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';

const refusal = 'Tasklog takes mail for a project only from the registered address of one of its members.';
const SATO = 'sato@tasklog.example';
const TO = 'TASK@tasklog.example.com';

async function inbox() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const harness = createInboundTestHarness({ routes: { _default: inboundHandler }, env: { DB }, slug: null });
  const send = (raw: string) => harness.deliver({ from: SATO, to: TO, raw });
  const issues = () => (sqlite.prepare('SELECT COUNT(*) AS c FROM issues').get() as { c: number }).c;
  return { harness, send, issues, sqlite };
}

/** A whole message, so the From header and the authentication results are exactly these. */
const rawMail = (from: string, extra: string[], subject: string) =>
  [`From: ${from}`, `To: ${TO}`, `Subject: ${subject}`, ...extra, 'Content-Type: text/plain; charset=utf-8', '', 'x', ''].join('\r\n');

// Laid out from RFC 8601 and Cloudflare's Email Workers docs: its MX puts its own folded result above every other header.
const arrived = (results: string[], headers: string[]) =>
  [
    `Authentication-Results: mx.cloudflare.net;\r\n\t${results.join(';\r\n\t')}`,
    'Received: from mail.sender.example (mail.sender.example [192.0.2.41])\r\n\tby mx.cloudflare.net with ESMTPS; Thu, 10 Dec 2026 01:02:03 +0000',
    ...headers,
    `To: ${TO}`,
    'Date: Thu, 10 Dec 2026 10:02:00 +0900',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="000000000000a1b2c3"',
    '',
    '--000000000000a1b2c3',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('ログイン画面が開きません。\r\n').toString('base64'),
    '--000000000000a1b2c3',
    'Content-Type: text/html; charset="UTF-8"',
    '',
    '<div dir="ltr">ログイン画面が開きません。</div>',
    '--000000000000a1b2c3--',
    '',
  ].join('\r\n');

const spf = (verdict: string, ip: string) =>
  `spf=${verdict} (mx.cloudflare.net: domain of ${SATO} ${verdict === 'pass' ? 'designates' : 'does not designate'} ${ip} as permitted sender) smtp.mailfrom=${SATO}`;

describe('inbound mail sender checks', () => {
  it('refuses mail whose From header names someone else, or whose authentication failed', async () => {
    const { harness, send, issues } = await inbox();
    const before = issues();
    await send(rawMail('Sato <sato@attacker.example>', [], 'spoofed'));
    await send(
      rawMail(
        SATO,
        ['Authentication-Results: mx.example; spf=softfail smtp.mailfrom=tasklog.example; dmarc=fail header.from=tasklog.example'],
        'dmarc failed'
      )
    );
    await send(rawMail(SATO, ['Authentication-Results: mx.example; spf=fail smtp.mailfrom=tasklog.example'], 'spf failed'));
    // RFC 8601 lets a result put spaces around its `=`.
    await send(rawMail(SATO, ['Authentication-Results: mx.example; spf = fail smtp.mailfrom=tasklog.example'], 'spaced spf failed'));
    // A DKIM pass of another domain, or one in a header of its own, does not excuse the platform's SPF failure.
    await send(
      rawMail(
        SATO,
        [
          'Authentication-Results: mx.example; spf=softfail smtp.mailfrom=tasklog.example; dkim=pass header.d=attacker.example',
          'Authentication-Results: forged.example; dkim=pass header.d=tasklog.example',
        ],
        'other signer'
      )
    );
    assert.equal(issues(), before);
    assert.deepEqual(harness.rejects, Array(5).fill(refusal));

    await send(
      rawMail(
        '=?UTF-8?B?5L2Q6Jek?= <Sato@Tasklog.example>',
        ['Authentication-Results: mx.example; spf=softfail; dkim=pass header.d=tasklog.example'],
        'signed'
      )
    );
    await send(
      rawMail(SATO, ['Authentication-Results: mx.example; spf = softfail; dkim = pass header.d = tasklog.example'], 'spaced signed')
    );
    assert.equal(issues(), before + 2);
  });

  it('stops one member at 60 mails an hour', async () => {
    const { harness, issues } = await inbox();
    const before = issues();
    for (let n = 0; n < 61; n++) {
      await harness.deliver({ from: SATO, to: TO, subject: `mail ${n}`, text: 'x' });
    }
    assert.equal(issues(), before + 60);
    assert.deepEqual(harness.rejects, [refusal]);
  });

  it('takes mail straight from Gmail, and refuses it forwarded, failing SPF or signed by another domain', async () => {
    const { harness, send, issues, sqlite } = await inbox();
    const before = issues();
    // Forwarded by the member's own server: the envelope is the member, the From header is whoever wrote it.
    await send(
      arrived(
        [
          'dkim=pass header.d=customer.example header.s=s1',
          'dmarc=pass header.from=customer.example',
          spf('pass', '192.0.2.41'),
          'arc=pass',
        ],
        [
          'ARC-Authentication-Results: i=1; mx.tasklog.example; dkim=pass header.d=customer.example; spf=pass smtp.mailfrom=customer.example',
          'From: Customer <customer@customer.example>',
          'Subject: Fwd: Login',
        ]
      )
    );
    // Sent from a server outside the domain's SPF, under a pass the sender wrote below Cloudflare's result.
    await send(
      arrived(
        ['dkim=none', 'dmarc=none header.from=tasklog.example', spf('fail', '203.0.113.9'), 'arc=none'],
        [
          'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass header.d=tasklog.example; dmarc=pass',
          `From: Sato <${SATO}>`,
          'Subject: SPF failed',
        ]
      )
    );
    await send(
      arrived(
        [
          'dkim=pass header.d=attacker.example header.s=s1 header.b=QXR0YWNr',
          'dmarc=none header.from=tasklog.example',
          spf('softfail', '203.0.113.9'),
          'arc=none',
        ],
        [
          'DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=attacker.example; s=s1;\r\n\th=from:to:subject:date; bh=47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=; b=QXR0YWNr',
          `From: Sato <${SATO}>`,
          'Subject: Signed by another domain',
        ]
      )
    );
    assert.equal(issues(), before);
    assert.deepEqual(harness.rejects, [refusal, refusal, refusal]);

    await send(
      arrived(
        [
          'dkim=pass header.d=tasklog.example header.s=google header.b=U2F0bw',
          'dmarc=pass header.from=tasklog.example policy.dmarc=reject',
          spf('pass', '192.0.2.41'),
          'arc=none smtp.remote-ip=192.0.2.41',
        ],
        [
          'DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=tasklog.example; s=google;\r\n\th=mime-version:from:date:message-id:subject:to; bh=47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=; b=U2F0bw',
          `From: =?UTF-8?B?${Buffer.from('佐藤 花子').toString('base64')}?= <${SATO}>`,
          'Message-ID: <CAJx0Q9bE1@mail.gmail.com>',
          `Subject: =?UTF-8?B?${Buffer.from('ログインできない').toString('base64')}?=`,
        ]
      )
    );
    assert.equal(issues(), before + 1);
    const issue = sqlite.prepare('SELECT summary, description FROM issues ORDER BY id DESC LIMIT 1').get() as Record<string, string>;
    assert.deepEqual({ ...issue }, { summary: 'ログインできない', description: `送信元: ${SATO}\n\nログイン画面が開きません。` });
  });
});
