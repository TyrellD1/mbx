import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addressOf, bodyText, buildMessage, cutQuoted, encodeAddresses, encodeWord, htmlToText, nameOf, parseBuilt, replySubject, splitAddresses } from '../src/mime.ts';

describe('reading mail', () => {
  it('prefers the plain part and decodes its charset', () => {
    const latin1 = Buffer.from('caf\xe9', 'latin1').toString('base64url');
    const payload = {
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="ISO-8859-1"' }], body: { data: latin1 } },
        { mimeType: 'text/html', body: { data: Buffer.from('<p>ignored</p>').toString('base64url') } },
      ],
    };
    assert.equal(bodyText(payload), 'café');
  });

  it('turns HTML-only mail into text with its links', () => {
    const text = htmlToText('<style>p{}</style><p>Hi &amp; welcome</p><ul><li>One</li></ul><a href="https://x.test/a">Open</a>');
    assert.equal(text, 'Hi & welcome\n- One\nOpen (https://x.test/a)');
  });

  it('cuts the quoted earlier message, and only when everything after the marker is quoted', () => {
    const reply = 'Sounds good.\n\nOn Tue, Dec 1, 2026 at 9:00 AM Alice <a@x.com>\nwrote:\n> Lunch?\n>';
    assert.deepEqual(cutQuoted(reply), { text: 'Sounds good.', cut: true });
    const inline = 'Answers below.\n\nOn Tue, Dec 1, 2026 Alice wrote:\n> Q1?\nA1.';
    assert.equal(cutQuoted(inline).cut, false);
  });

  it('splits and reads addresses', () => {
    assert.deepEqual(splitAddresses('"Doe, Jane" <j@x.com>, b@y.com'), ['"Doe, Jane" <j@x.com>', 'b@y.com']);
    assert.equal(addressOf('Jane <J@X.com>'), 'j@x.com');
    assert.equal(nameOf('"Doe, Jane" <j@x.com>'), 'Doe, Jane');
    assert.equal(nameOf('b@y.com'), 'b@y.com');
    assert.equal(replySubject('Re: Hi'), 'Re: Hi');
    assert.equal(replySubject('Hi'), 'Re: Hi');
  });
});

describe('writing mail', () => {
  it('encodes non-ASCII headers as RFC 2047 words', () => {
    assert.equal(encodeWord('plain'), 'plain');
    assert.match(encodeWord('café'), /^=\?UTF-8\?B\?.+\?=$/);
    assert.equal(encodeAddresses('José <j@x.com>, b@y.com'), `${encodeWord('José')} <j@x.com>, b@y.com`);
  });

  it('builds a plain message that reads back the same', () => {
    const rfc822 = buildMessage({ to: 'a@x.com', cc: 'c@x.com', bcc: 'd@x.com', subject: 'Hello ✓', body: 'Line 1\nLine 2\n', inReplyTo: '<m1@x>', references: '<m0@x> <m1@x>' });
    const back = parseBuilt(rfc822);
    assert.equal(back.headers.to, 'a@x.com');
    assert.equal(back.headers.bcc, 'd@x.com');
    assert.equal(back.headers['in-reply-to'], '<m1@x>');
    assert.equal(back.headers.subject, encodeWord('Hello ✓'));
    assert.equal(back.body, 'Line 1\nLine 2\n');
    assert.equal(back.headers.from, undefined, 'Gmail sets From unless an alias is given');
  });

  it('builds a multipart message with attachments', () => {
    const pdf = Buffer.from('%PDF-1.4 fake');
    const rfc822 = buildMessage({ to: 'a@x.com', subject: 'Files', body: 'See attached.', attachments: [{ name: 'report.pdf', type: 'application/pdf', data: pdf }, { name: 'résumé.txt', type: 'text/plain', data: Buffer.from('cv') }] }, 'B');
    assert.match(rfc822, /Content-Type: multipart\/mixed; boundary="B"/);
    assert.match(rfc822, /filename\*=UTF-8''r%C3%A9sum%C3%A9\.txt/);
    const back = parseBuilt(rfc822);
    assert.equal(back.body, 'See attached.');
    assert.deepEqual(
      back.attachments.map((a) => [a.name, a.type, a.data.toString()]),
      [
        ['report.pdf', 'application/pdf', '%PDF-1.4 fake'],
        ['résumé.txt', 'text/plain', 'cv'],
      ],
    );
  });

  it('refuses a line break in a header, so nothing can be injected', () => {
    assert.throws(() => buildMessage({ to: 'a@x.com', subject: 'Hi\r\nBcc: evil@x.com', body: '' }), /line break/);
  });
});
