import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { parseAddressList } from '../../../src/agent-host/mail/mime/address';
import { decodeCharset, decodeWords, parseMailDate, parseParamHeader } from '../../../src/agent-host/mail/mime/headers';
import { MIME_LIMITS, mimeCodec } from '../../../src/agent-host/mail/mime/index';
import type { OutgoingMime } from '../../../src/agent-host/mail/types';
import { fixture } from './helpers';

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('utf8');

const OUT: OutgoingMime = {
  from: { name: 'The Shop', address: 'shop@example.test' },
  to: [{ name: 'Doe, John', address: 'John.Doe@Example.test' }],
  cc: [],
  bcc: [],
  subject: 'Your order',
  text: 'Thank you.\n',
  attachments: [],
  messageId: 'out-1@example.test',
  date: '2026-12-04T10:00:00Z',
};

describe('reading a message: nested parts', () => {
  const mail = mimeCodec.parse(fixture('nested.eml'));

  it('returns both the text and the html alternative, decoded', () => {
    expect(mail.text).toBe('Hello,\n\nthe invoice is attached. The onset= of the delay was Monday — sorry.\nFiles: draft..md and Q;A.md\n\nMaria');
    expect(mail.html).toContain('<p>Hello,</p>');
    expect(mail.text).not.toContain('preamble');
    expect(mail.text).not.toContain('epilogue');
  });

  it('tells attachments and inline parts apart and numbers them by position', () => {
    expect(mail.attachments.map((a) => [a.partId, a.filename, a.declaredMime, a.inline])).toEqual([
      ['1.2.2', 'attachment-1.2.2.png', 'image/png', true],
      ['2', 'invoice-1042.pdf', 'application/pdf', false],
      ['3', 'forwarded.eml', 'message/rfc822', false],
      ['4', 'Q;A.md', 'text/plain', false],
    ]);
  });

  it('P-318: an attachment comes out byte for byte as it was sent', () => {
    const pdf = mail.attachments.find((a) => a.filename === 'invoice-1042.pdf');
    expect(sha(pdf?.content ?? new Uint8Array())).toBe(sha(fixture('nested.pdf.bin')));
  });

  it('keeps a message inside the message as a file and does not open it', () => {
    const inner = mail.attachments.find((a) => a.declaredMime === 'message/rfc822');
    expect(text(inner?.content ?? new Uint8Array())).toContain('INNER BODY MUST NOT BE READ');
    expect(mail.text).not.toContain('INNER BODY');
    expect(mail.attachments.some((a) => a.filename === 'inner-secret.bin')).toBe(false);
    expect(mail.from.address).toBe('Maria.Lopez@Supplier.example.test');
  });

  it('reads the thread headers and the date', () => {
    expect(mail.messageId).toBe('nested-1@supplier.example.test');
    expect(mail.inReplyTo).toBe('order-77@example.test');
    expect(mail.references).toEqual(['order-70@example.test', 'order-77@example.test']);
    expect(mail.date).toBe('2026-12-04T09:15:30.000Z');
    expect(mail.autoSubmitted).toBe(false);
  });

  it('returns every Authentication-Results header in order, unfolded, without judging them', () => {
    expect(mail.authResults).toEqual([
      'mx.example.test; spf=pass smtp.mailfrom=supplier.example.test; dkim=pass header.d=supplier.example.test',
      'relay.elsewhere.test; spf=fail smtp.mailfrom=other.test',
    ]);
  });

  it('X-46: odd file names and "onset=" in prose pass through unchanged', () => {
    expect(mail.subject).toBe('Invoice 1042 and the draft..md you asked for');
    expect(mail.attachments.map((a) => a.filename)).toContain('Q;A.md');
    expect(text(mail.attachments[3]?.content ?? new Uint8Array())).toBe('Q: is onset= fine? A: yes.');
    const out = mimeCodec.parse(mimeCodec.compose({ ...OUT, subject: 'draft..md; onset=1 <script>', text: 'onset=1 and ../up and javascript: stay\n', attachments: [{ filename: 'draft..md', mime: 'text/markdown', content: Buffer.from('a') }, { filename: 'Q;A.md', mime: 'text/markdown', content: Buffer.from('b') }] }));
    expect(out.subject).toBe('draft..md; onset=1 <script>');
    expect(out.text).toBe('onset=1 and ../up and javascript: stay\n');
    expect(out.attachments.map((a) => a.filename)).toEqual(['draft..md', 'Q;A.md']);
  });

  it('fetches nothing remote, whatever the message links to', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const again = mimeCodec.parse(fixture('nested.eml'));
    expect(again.html).toContain('https://tracker.example.test/pixel.gif');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('reading a message: encodings', () => {
  it('decodes encoded words in several character sets, joining words that split one character', () => {
    const mail = mimeCodec.parse(fixture('encoded-words.eml'));
    expect(mail.subject).toBe('Café plain €uro – Größe見積書のお願い請求書Счёт на оплатуfallbäcklang tag');
    expect(mail.from).toEqual({ name: 'Jörg Müller, GmbH', address: 'joerg@mueller.example.test' });
    expect(mail.to).toEqual([
      { name: '山田 太郎', address: 'yamada@example.test' },
      { name: 'Иван', address: 'ivan@example.test' },
    ]);
    expect(mail.date).toBe('2026-12-03T23:59:59.000Z');
  });

  it('leaves text alone that only looks like an encoded word', () => {
    expect(decodeWords('price =?not really?= ok')).toBe('price =?not really?= ok');
    expect(decodeWords('=?utf-8?Q?a?= b =?utf-8?Q?c?=')).toBe('a b c');
  });

  it('reads a file name in RFC 2231 form: continued, percent-encoded, with a character set', () => {
    const mail = mimeCodec.parse(fixture('rfc2231.eml'));
    expect(mail.attachments.map((a) => a.filename)).toEqual([
      'Rechnung für Größe 42 – Jänner (final version, please check).pdf',
      '£ rates.csv',
      'Angebot – März.docx',
      'long name, part two.txt',
    ]);
    expect(mail.attachments.map((a) => [...a.content])).toEqual([[0, 1, 2], [3, 4, 5], [6, 7, 8], [9, 10, 11]]);
  });

  it('parses parameters with quotes, comments and semicolons inside quotes', () => {
    const header = parseParamHeader('Text/Plain (a comment); charset="utf-8"; name="a;b\\"c.txt"; format=flowed');
    expect(header.value).toBe('text/plain');
    expect(Object.fromEntries(header.params)).toEqual({ charset: 'utf-8', name: 'a;b"c.txt', format: 'flowed' });
  });

  it('removes quoted-printable soft line breaks and keeps what is not an escape', () => {
    const mail = mimeCodec.parse(fixture('qp-soft-breaks.eml'));
    expect(mail.text).toBe(
      'This line is long and was wrapped by the sender, so the comma follows without a space. Café costs £5. \n' +
        'A soft break with trailing blanks joins too. An equals sign that is not an escape: a=b and =ZZ stay.\n' +
        'Lower case hex works: é. End with a bare equals',
    );
  });

  it('falls back to Latin-1 for bytes that are not what their label says', () => {
    expect(decodeCharset(Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'utf-8')).toBe('café');
    expect(decodeCharset(Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'x-unknown')).toBe('café');
    expect(decodeCharset(Buffer.from('café', 'utf8'), undefined)).toBe('café');
  });

  it('reads dates in the forms mail uses and refuses nonsense', () => {
    expect(parseMailDate('Fri, 4 Dec 2026 10:15:30 +0100 (CET)')).toBe('2026-12-04T09:15:30.000Z');
    expect(parseMailDate('4 Dec 2026 09:00 EST')).toBe('2026-12-04T14:00:00.000Z');
    expect(parseMailDate('yesterday-ish')).toBe('');
    expect(parseMailDate(undefined)).toBe('');
  });
});

describe('reading a message: hostile and broken input', () => {
  it('gets through a huge header quickly and still reads what follows it', () => {
    const started = Date.now();
    const mail = mimeCodec.parse(fixture('huge-header.eml'));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(mail.subject).toBe('after the huge header');
    expect(mail.text).toBe('still readable\n');
    expect(mail.references.length).toBe(MIME_LIMITS.ids);
    const padding = mail.headers.find((h) => h.name === 'X-Padding');
    expect(padding?.value.length).toBeLessThanOrEqual(MIME_LIMITS.headerValueOut);
  });

  it('shows the text of a multipart whose boundary never appears', () => {
    const mail = mimeCodec.parse(fixture('malformed-boundary.eml'));
    expect(mail.text).toContain('The text a person would still want to see.');
    expect(mail.attachments).toEqual([]);
  });

  it('reads the parts of a multipart that was cut off before its closing line', () => {
    const mail = mimeCodec.parse(fixture('unterminated.eml'));
    expect(mail.text).toBe('first part\n--cut-not-a-boundary\nstill the first part');
    expect(mail.attachments.map((a) => [a.filename, [...a.content]])).toEqual([['cut.bin', [0, 1, 2]]]);
  });

  it('stops at ten levels of nesting and at two hundred parts', () => {
    let deep = 'Content-Type: text/plain\r\n\r\ndeepest\r\n';
    for (let level = 14; level >= 0; level -= 1) deep = `Content-Type: multipart/mixed; boundary=b${level}\r\n\r\n--b${level}\r\n${deep}\r\n--b${level}--\r\n`;
    const nested = mimeCodec.parse(Buffer.from(`Subject: deep\r\n${deep}`));
    expect(nested.subject).toBe('deep');
    expect(nested.text).toBeUndefined();

    const many = `Subject: many\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n${Array.from({ length: 450 }, (_, i) => `--m\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="f${i}.bin"\r\n\r\nx\r\n`).join('')}--m--\r\n`;
    expect(mimeCodec.parse(Buffer.from(many)).attachments.length).toBe(MIME_LIMITS.parts);
  });

  it('never throws: empty input, binary junk and a header-only message all give a result', () => {
    expect(mimeCodec.parse(new Uint8Array()).messageId).toBe('');
    expect(() => mimeCodec.parse(Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37) % 256)))).not.toThrow();
    const headerOnly = mimeCodec.parse(Buffer.from('Subject: only headers\r\nFrom: a@example.test'));
    expect(headerOnly.subject).toBe('only headers');
    expect(headerOnly.from.address).toBe('a@example.test');
  });

  it('takes only the last component of a file name that came with a path', () => {
    const raw = 'Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="..\\\\..\\\\Windows\\\\evil.dll"\r\n\r\nx';
    expect(mimeCodec.parse(Buffer.from(raw)).attachments[0]?.filename).toBe('evil.dll');
  });
});

describe('reading a message: addresses (X-05: addresses come out intact)', () => {
  const mail = mimeCodec.parse(fixture('address-list.eml'));

  it('keeps commas inside quoted names, reads groups, comments, routes and encoded names', () => {
    expect(mail.to).toEqual([
      { name: 'Doe, John', address: 'john.doe@example.test' },
      { name: 'Jane Roe', address: 'jane@example.test' },
      { name: 'Martínez, Ana', address: 'ana@example.test' },
      { name: 'Quote "Q" Master', address: 'quote@example.test' },
      { address: 'sales1@example.test' },
      { name: 'Two, Sales', address: 'sales2@example.test' },
      { address: 'routed@example.test' },
      { address: '"odd, local"@example.test' },
      { name: 'Pete', address: 'pete@example.test' },
      { address: 'user@[IPv6:2001:db8::1]' },
      { name: "O'Brien & Sons", address: "o'brien@example.test" },
    ]);
  });

  it('X-05: an address is neither lower-cased, shortened nor redacted, in headers or in the body', () => {
    expect(mail.from).toEqual({ name: 'Lopez, Maria (Accounts)', address: 'Maria.Lopez+billing@Supplier.Example.TEST' });
    expect(mail.replyTo).toEqual({ name: 'Accounts, Team', address: 'accounts@supplier.example.test' });
    expect(mail.text).toBe('Write to maria.lopez+billing@supplier.example.test or call. Card 4111 1111 1111 1111 is a test number.\n');
    expect(JSON.stringify(mail)).not.toMatch(/REDACTED|\[email|\*\*\*/i);
  });

  it('joins repeated Cc headers and reports Bcc when a message carries one', () => {
    expect(mail.cc).toEqual([{ address: 'first@example.test' }, { name: 'Second; Person', address: 'second@example.test' }]);
    expect(mail.bcc).toEqual([{ address: 'hidden@example.test' }]);
  });

  it('copes with broken lists without inventing addresses', () => {
    expect(parseAddressList('"unterminated <a@example.test>')).toEqual([]);
    expect(parseAddressList(', ,;')).toEqual([]);
    expect(parseAddressList('just words')).toEqual([]);
    expect(parseAddressList('<a@example.test')).toEqual([{ address: 'a@example.test' }]);
    expect(parseAddressList(undefined)).toEqual([]);
  });
});

describe('reading a message: sent by a machine', () => {
  it('marks auto-replies, bulk mail and list mail', () => {
    expect(mimeCodec.parse(fixture('auto-reply.eml')).autoSubmitted).toBe(true);
    expect(mimeCodec.parse(fixture('list.eml')).autoSubmitted).toBe(true);
    expect(mimeCodec.parse(Buffer.from('Auto-Submitted: no\r\n\r\nhi')).autoSubmitted).toBe(false);
    expect(mimeCodec.parse(Buffer.from('Precedence: first-class\r\n\r\nhi')).autoSubmitted).toBe(false);
  });

  it('returns the results a stranger wrote too, for the caller to tell apart by server name', () => {
    expect(mimeCodec.parse(fixture('auto-reply.eml')).authResults).toEqual([
      'mx.example.test;\tdkim=pass header.d=example.test;\tdmarc=pass',
      'spoofed.example.test; dkim=pass header.d=bank.example.test',
    ]);
  });
});

describe('writing a message', () => {
  it('writes the standard headers and never a Bcc header', () => {
    const raw = text(mimeCodec.compose({ ...OUT, cc: [{ address: 'copy@example.test' }], bcc: [{ address: 'hidden@example.test' }], inReplyTo: 'in-1@example.test', references: ['r-1@example.test', 'in-1@example.test'] }));
    const head = raw.slice(0, raw.indexOf('\r\n\r\n'));
    expect(head).toContain('From: The Shop <shop@example.test>');
    expect(head).toContain('To: "Doe, John" <John.Doe@Example.test>');
    expect(head).toContain('Cc: copy@example.test');
    expect(head).toContain('Date: Fri, 04 Dec 2026 10:00:00 +0000');
    expect(head).toContain('Message-ID: <out-1@example.test>');
    expect(head).toContain('In-Reply-To: <in-1@example.test>');
    expect(head).toContain('References: <r-1@example.test> <in-1@example.test>');
    expect(head).toContain('MIME-Version: 1.0');
    expect(raw.toLowerCase()).not.toContain('bcc');
    expect(raw).not.toContain('hidden@example.test');
  });

  it('round-trips subject, names, addresses, text and thread headers through the parser', () => {
    const message: OutgoingMime = {
      ...OUT,
      from: { name: 'Bäckerei Müller & Söhne', address: 'shop@example.test' },
      to: [{ name: 'Doe, John', address: 'John.Doe@Example.test' }, { name: '山田 太郎', address: 'yamada@example.test' }, { address: 'plain+tag@example.test' }],
      cc: Array.from({ length: 12 }, (_, i) => ({ name: `Person Number ${i}`, address: `person.number.${i}@a-long-domain-name.example.test` })),
      subject: 'Angebot für Größe 42 – 見積書 📦 and a long tail so that the subject needs more than one encoded word',
      text: 'Grüße,\n\n.a line that starts with a dot\nFrom the start of a line\nwith trailing space \n' + 'long '.repeat(40) + '\n=3D is literal here\n',
      inReplyTo: 'in-1@example.test',
      references: ['r-1@example.test', 'in-1@example.test'],
    };
    const raw = mimeCodec.compose(message);
    const back = mimeCodec.parse(raw);
    expect(back.subject).toBe(message.subject);
    expect(back.from).toEqual(message.from);
    expect(back.to).toEqual(message.to);
    expect(back.cc).toEqual(message.cc);
    expect(back.text).toBe(message.text);
    expect(back.messageId).toBe('out-1@example.test');
    expect(back.inReplyTo).toBe('in-1@example.test');
    expect(back.references).toEqual(['r-1@example.test', 'in-1@example.test']);
    expect(back.date).toBe('2026-12-04T10:00:00.000Z');
    for (const line of text(raw).split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
    expect(/\P{ASCII}/u.test(text(raw))).toBe(false);
  });

  it('P-318: attachment bytes are written exactly as given, in base64 lines of 76 columns', () => {
    const awkward = Buffer.concat([Buffer.from('line\r\n.\r\n..\nFrom here\r\n--=_wb_\0\xff', 'latin1'), Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 131) % 256))]);
    const attachments = [
      { filename: 'invoice 1042.pdf', mime: 'application/pdf', content: fixture('nested.pdf.bin') },
      { filename: 'Rechnung für Größe 42 – Jänner (final version, please check the totals).bin', mime: 'not a mime type', content: awkward },
      { filename: 'empty.txt', mime: 'text/plain', content: new Uint8Array() },
    ];
    const raw = mimeCodec.compose({ ...OUT, attachments });
    const back = mimeCodec.parse(raw);
    expect(back.text).toBe('Thank you.\n');
    expect(back.attachments.map((a) => a.filename)).toEqual(attachments.map((a) => a.filename));
    expect(back.attachments.map((a) => sha(a.content))).toEqual(attachments.map((a) => sha(a.content)));
    expect(back.attachments.map((a) => a.declaredMime)).toEqual(['application/pdf', 'application/octet-stream', 'text/plain']);
    expect(back.attachments.every((a) => !a.inline)).toBe(true);
    const lines = text(raw).split('\r\n');
    expect(lines.every((line) => line.length <= 78)).toBe(true);
    expect(lines.filter((line) => /^[A-Za-z0-9+/]{76}$/.test(line)).length).toBeGreaterThan(50);
    expect(Buffer.from(mimeCodec.compose({ ...OUT, attachments })).equals(Buffer.from(raw))).toBe(true);
  });

  it('header injection: line breaks in any header value cannot start a new header', () => {
    const raw = text(
      mimeCodec.compose({
        ...OUT,
        from: { name: 'Shop\r\nBcc: evil1@example.test', address: 'shop@example.test' },
        subject: 'Hello\r\nBcc: evil2@example.test\nX-Injected: yes',
        messageId: 'id\r\nX-Injected: yes@example.test',
        inReplyTo: 'a\r\nX-Injected: yes',
        references: ['b\nX-Injected: yes'],
        attachments: [{ filename: 'a.txt"\r\nX-Injected: yes', mime: 'text/plain\r\nX-Injected: yes', content: Buffer.from('x') }],
      }),
    );
    const headerNames = raw.split('\r\n').filter((line) => /^[A-Za-z-]+:/.test(line)).map((line) => line.slice(0, line.indexOf(':')).toLowerCase());
    expect(headerNames).not.toContain('bcc');
    expect(headerNames).not.toContain('x-injected');
    expect(raw).not.toMatch(/(^|[^\r])\n/);
  });

  it('header injection: an address holding a control character is refused, not repaired', () => {
    for (const address of ['a@example.test\r\nBcc: evil@example.test', 'a\n@example.test', 'a\0b@example.test', 'a b@example.test', 'a@example.test>, <evil@example.test', 'no-at-sign']) {
      expect(() => mimeCodec.compose({ ...OUT, to: [{ address }] })).toThrow(/address/);
      expect(() => mimeCodec.compose({ ...OUT, bcc: [{ address }] })).toThrow(/address/);
      expect(() => mimeCodec.compose({ ...OUT, from: { address } })).toThrow(/address/);
    }
  });

  it('X-05: an address is written exactly as given', () => {
    const raw = text(mimeCodec.compose({ ...OUT, to: [{ address: 'Maria.Lopez+billing@Supplier.Example.TEST' }] }));
    expect(raw).toContain('To: Maria.Lopez+billing@Supplier.Example.TEST\r\n');
  });

  it('refuses a message with nobody to go to or without a usable date', () => {
    expect(() => mimeCodec.compose({ ...OUT, to: [] })).toThrow();
    expect(() => mimeCodec.compose({ ...OUT, date: 'not a date' })).toThrow();
  });
});
