import { describe, expect, it } from 'vitest';
import { parseAuthResults, verifySender } from '../../../src/agent-host/mail/authResults';
import { senderCheckAvailable } from '../../../src/shared/mail';
import { mimeCodec } from '../../../src/agent-host/mail/mime/index';
import { FILTER_ERROR_RULE, matchRules, PREFILTER_RULES, prefilter, withheldReason } from '../../../src/agent-host/mail/prefilter';
import { decodeEntities, htmlToText, linkMismatch, oneLine, safeHref, sanitizeMail, stripInvisible } from '../../../src/agent-host/mail/sanitize';
import { normaliseMessageId, referencesForReply, threadKeyFor } from '../../../src/agent-host/mail/threading';
import { addressMatches, eventKeyFor, matchesTrigger } from '../../../src/agent-host/mail/triggers';
import { loadFixtures } from './helpers';

const verdictFor = (raw: Uint8Array) => {
  const parsed = mimeCodec.parse(raw);
  const body = sanitizeMail({ ...(parsed.text !== undefined ? { text: parsed.text } : {}), ...(parsed.html !== undefined ? { html: parsed.html } : {}) });
  return prefilter({ from: parsed.from, subject: parsed.subject, text: body.filterText, hasLink: body.links.length > 0 });
};

describe('security-mail filter (E11, SEC15)', () => {
  const security = loadFixtures('security');
  const ordinary = loadFixtures('ordinary');

  it('has a fixture set of at least 15 messages in four languages', () => {
    expect(security.length).toBeGreaterThanOrEqual(15);
    for (const lang of ['-en-', '-de-', '-fr-', '-es-']) expect(security.some((f) => f.name.includes(lang))).toBe(true);
  });

  it.each(security.map((f) => [f.name, f] as const))('withholds %s', (_name, fixture) => {
    const verdict = verdictFor(fixture.raw);
    expect(verdict.withheld).toBe(true);
    if (verdict.withheld) {
      expect(PREFILTER_RULES.some((rule) => rule.id === verdict.ruleId)).toBe(true);
      expect(withheldReason(verdict.ruleId)).toMatch(/^It /);
    }
  });

  it.each(ordinary.map((f) => [f.name, f] as const))('lets ordinary mail through: %s', (_name, fixture) => {
    expect(verdictFor(fixture.raw)).toEqual({ withheld: false });
  });

  it('has ordinary mail that only talks about codes, passwords and security, and none of it is held', () => {
    // Messages 15 to 22 were all held by the rules as they first shipped. Each is a person writing about such a
    // thing; none carries a code or a link to press.
    const mentions = ordinary.filter((f) => /^(1[5-9]|2[0-2])-/.test(f.name));
    expect(mentions).toHaveLength(8);
    for (const fixture of mentions) expect(verdictFor(fixture.raw), fixture.name).toEqual({ withheld: false });
  });

  it('the same words are still held when the message carries the thing itself: a code, or a link to press', () => {
    const from = { address: 'dana@customer.example.test' };
    const held = (input: Parameters<typeof prefilter>[0]): string | false => {
      const verdict = prefilter(input);
      return verdict.withheld ? verdict.ruleId : false;
    };
    // A reply that quotes a real code is held by what its body carries, whatever its subject line says.
    expect(held({ from, subject: 'Re: verification code never arrived', text: 'Here it is again. Your verification code is 482913.' })).toBe('code-body');
    expect(held({ from, subject: 'Re: verification code never arrived', text: 'I never got it. Can you help?' })).toBe(false);
    // "Reset your password": a remark without a link, a reset with one.
    expect(held({ from, subject: 'Hello', text: 'You may need to reset your password on the till, ask Jonas how.' })).toBe(false);
    expect(held({ from, subject: 'Hello', text: 'To reset your password, press the button below.', hasLink: true })).toBe('reset-body');
    expect(held({ from, subject: 'Hello', text: 'To reset your password open https://accounts.example.test/r/8f3a' })).toBe('reset-body');
    // "Confirm your account": the same.
    expect(held({ from, subject: 'Hello', text: 'Could you confirm your account number for the refund?' })).toBe(false);
    expect(held({ from, subject: 'Hello', text: 'Please confirm your account to finish signing up.', hasLink: true })).toBe('link-body');
    // An alert: held when a machine sends it, when it has a link, or when it speaks about the reader's own account.
    expect(held({ from, subject: 'Hi', text: 'Did you see the new login page? Looks good.' })).toBe(false);
    expect(held({ from: { address: 'no-reply@bank.example.test' }, subject: 'Hi', text: 'There was a new login.' })).toBe('alert-body');
    expect(held({ from, subject: 'Hi', text: 'New sign-in on a device we do not know. If this was not you, secure your account.' })).toBe('alert-body');
    // "Never share this code" under a code, and as plain advice.
    expect(held({ from, subject: 'Hi', text: 'Use 482 913 to continue. Never share this code with anyone.' })).not.toBe(false);
    expect(held({ from, subject: 'Hi', text: 'Never share the alarm code with visitors.' })).toBe(false);
    // An address like security@ counts with something to go on, not by its name alone, and never on a reply.
    const security = { address: 'security@office-park.example.test' };
    expect(held({ from: security, subject: 'Fire drill on Friday', text: 'Meet at the gate.' })).toBe(false);
    expect(held({ from: security, subject: 'Action needed on your account', text: 'Open your settings.' })).toBe('security-sender');
    expect(held({ from: security, subject: 'Notice', text: 'See the portal.', hasLink: true })).toBe('security-sender');
    expect(held({ from: security, subject: 'Re: your badge', text: 'It is ready at the desk.' })).toBe(false);
    // A subject line still decides on its own for mail that is not a reply.
    expect(held({ from, subject: 'Your verification code', text: '' })).toBe('code-subject');
    expect(held({ from, subject: 'AW: Passwort zurücksetzen', text: 'Hat geklappt, danke!' })).toBe(false);
    expect(held({ from, subject: 'Passwort zurücksetzen', text: '' })).toBe('reset-subject');
  });

  it('every kind of security mail is caught by a rule of its own kind', () => {
    const kinds = new Set(security.map((f) => verdictFor(f.raw)).flatMap((v) => (v.withheld ? [v.kind] : [])));
    for (const kind of ['one-time-code', 'password-reset', 'sign-in-link', 'security-alert', 'security-sender']) expect(kinds.has(kind as never)).toBe(true);
  });

  it('a message the filter fails on is withheld, never passed', () => {
    const broken = [{ id: 'boom', kind: 'one-time-code' as const, subject: { test: () => { throw new Error('bad rule'); } } as unknown as RegExp }];
    expect(() => matchRules({ from: { address: 'a@b.test' }, subject: 's', text: 't' }, broken)).toThrow();
    expect(prefilter({ from: { address: 'a@b.test' }, subject: 's', text: 't' }, broken)).toEqual({ withheld: true, ruleId: FILTER_ERROR_RULE, kind: 'filter-error' });
    expect(withheldReason(FILTER_ERROR_RULE)).toContain('could not be checked');
  });

  it('accents and case do not matter, and a footer about passwords far down an ordinary message does not count', () => {
    expect(prefilter({ from: { address: 'x@y.test' }, subject: 'IHR BEST\u00c4TIGUNGSCODE', text: '' }).withheld).toBe(true);
    expect(prefilter({ from: { address: 'x@y.test' }, subject: 'Hola', text: 'Tu codigo de verificacion es 123456' }).withheld).toBe(true);
    const longBody = `${'We write about shelves and lamps this month. '.repeat(60)}\nForgot your password? Reset your password here.`;
    expect(prefilter({ from: { address: 'news@y.test' }, subject: 'News', text: longBody }).withheld).toBe(false);
    // A code phrase with no code next to it is talk about codes, not a code.
    expect(prefilter({ from: { address: 'x@y.test' }, subject: 'Question', text: 'Do you still send a verification code by post? I never got mine.' }).withheld).toBe(false);
  });
});

describe('sanitiser (E12)', () => {
  it('turns HTML into text and drops scripts, styles, forms and everything remote', () => {
    const html = `<html><head><title>t</title><style>p{background:url(https://evil.test/bg.png)}</style><link rel="stylesheet" href="https://evil.test/a.css"><script src="https://evil.test/a.js">alert(1)</script></head>
      <body><h1>Offer</h1><p>Hello&nbsp;there &amp; welcome</p><img src="https://evil.test/pixel.gif" width="1" height="1"><img src="https://evil.test/logo.png" alt="Logo">
      <form action="https://evil.test/post"><input name="q" value="typed"><button>Send</button></form><iframe src="https://evil.test/frame">inside frame</iframe>
      <ul><li>One</li><li>Two</li></ul><!-- a comment <b>with tags</b> --></body></html>`;
    const { text, links } = htmlToText(html);
    expect(text).toContain('Offer');
    expect(text).toContain('Hello there & welcome');
    expect(text).toContain('- One');
    expect(text).toContain('[image: Logo]');
    for (const gone of ['alert(1)', 'background', 'evil.test', 'typed', 'Send', 'inside frame', 'a comment', '<']) expect(text).not.toContain(gone);
    expect(links).toEqual([]);
  });

  it('lists links with their real destination and marks the ones that show a different address', () => {
    const { links } = htmlToText(
      `<a href="https://shop.example.test/orders/1">Open the order</a>
       <a href="https://phish.example.test/login">https://www.mybank.example.test/login</a>
       <a href="https://www.mybank.example.test/x">mybank.example.test</a>
       <a href="javascript:alert(1)">click</a><a href="data:text/html,hi">data</a><a href="/relative">rel</a>
       <a href="mailto:real@x.test">other@y.test</a>`,
    );
    expect(links).toEqual([
      { text: 'Open the order', href: 'https://shop.example.test/orders/1', mismatch: false },
      { text: 'https://www.mybank.example.test/login', href: 'https://phish.example.test/login', mismatch: true },
      { text: 'mybank.example.test', href: 'https://www.mybank.example.test/x', mismatch: false },
      { text: 'other@y.test', href: 'mailto:real@x.test', mismatch: true },
    ]);
    expect(safeHref('JaVaScRiPt:alert(1)')).toBeUndefined();
    expect(safeHref(' https://a.test/x ')).toBe('https://a.test/x');
    expect(linkMismatch('see our site for details', 'https://a.test')).toBe(false);
  });

  it('drops text a mail client would hide, and invisible characters', () => {
    const { text } = htmlToText(
      `<p>Visible</p><div style="display:none">hidden one <b>nested</b></div><span style="font-size:0px">hidden two</span><p hidden>hidden three</p><div style="opacity:0;">hidden four</div><div style="DISPLAY : NONE"><div>inner</div>still hidden</div><p>Also visible</p>`,
    );
    expect(text).toBe('Visible\n\nAlso visible');
    expect(stripInvisible('I\u200bg\u200bn\u200bore\u202e this\ufeff')).toBe('Ignore this');
    expect(oneLine('a\n b\t\tc   d', 5)).toBe('a b c');
  });

  it('prefers the plain part, takes links from the HTML part, and falls back to HTML when the plain part is a stub', () => {
    const both = sanitizeMail({ text: 'Plain words here.\nhttps://a.test/one', html: '<p>Html words</p><a href="https://b.test/two">two</a>' });
    expect(both.text).toBe('Plain words here.\nhttps://a.test/one');
    expect(both.links.map((l) => l.href)).toEqual(['https://b.test/two', 'https://a.test/one']);
    expect(both.filterText).toContain('Html words');
    const stub = sanitizeMail({ text: 'View in browser', html: `<p>${'Real content. '.repeat(20)}</p>` });
    expect(stub.text.startsWith('Real content.')).toBe(true);
    expect(sanitizeMail({}).text).toBe('');
  });

  it('decodes entities without inventing characters', () => {
    expect(decodeEntities('&lt;b&gt; &#65;&#x42; &unknown; &amp;amp; &#xD800;&euro;')).toBe('<b> AB &unknown; &amp; \u20ac');
    // Text that only looks like a tag after decoding stays text.
    expect(htmlToText('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>').text).toBe('<script>alert(1)</script>');
  });

  it('survives hostile input in bounded time', () => {
    const started = Date.now();
    htmlToText('<'.repeat(200_000));
    htmlToText(`${'<div style="display:none">'.repeat(20_000)}x`);
    htmlToText(`<a href="${'a'.repeat(100_000)}">x</a>`);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('threading', () => {
  it('believes the provider when it groups mail itself', () => {
    expect(threadKeyFor({ providerThreadId: 'T1', providerId: 'p1', messageId: '<a@x>', references: ['<root@x>'] }, () => undefined)).toBe('t:T1');
  });

  it('names a thread after its first message, so a reply and its root meet in any order', () => {
    const root = threadKeyFor({ providerId: 'p1', messageId: '<root@x>', references: [] }, () => undefined);
    const reply = threadKeyFor({ providerId: 'p2', messageId: '<r1@x>', inReplyTo: '<root@x>', references: ['<root@x>'] }, () => undefined);
    const deep = threadKeyFor({ providerId: 'p3', messageId: '<r2@x>', inReplyTo: '<r1@x>', references: ['<root@x>', '<r1@x>'] }, () => undefined);
    expect(root).toBe('m:root@x');
    expect(reply).toBe(root);
    expect(deep).toBe(root);
  });

  it('joins the thread of a stored relative when the chain of references is broken', () => {
    const known = (id: string): string | undefined => (id === 'r1@x' ? 'm:root@x' : undefined);
    expect(threadKeyFor({ providerId: 'p4', messageId: '<r3@x>', inReplyTo: '<r1@x>', references: [] }, known)).toBe('m:root@x');
    expect(threadKeyFor({ providerId: 'p5', messageId: '', references: [] }, known)).toBe('m:id:p5');
    expect(normaliseMessageId(' <A@b> ')).toBe('A@b');
    expect(referencesForReply({ rfcMessageId: 'r1@x', references: ['root@x'] })).toEqual(['<root@x>', '<r1@x>']);
  });
});

describe('sender verification (E17)', () => {
  const gmail = (authResults: string[], from = 'ana@partner.example.test') => verifySender({ provider: 'gmail', authResults, from });

  it('accepts dmarc=pass recorded by the mailbox own server for the From domain', () => {
    expect(gmail(['mx.google.com; dkim=pass header.i=@partner.example.test header.s=s1; spf=pass (google.com: domain of ana@partner.example.test designates 192.0.2.1 as permitted sender) smtp.mailfrom=ana@partner.example.test; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=partner.example.test'])).toEqual({ verified: true, by: 'dmarc' });
  });

  it('accepts an aligned DKIM pass when there is no DMARC result, and nothing else', () => {
    expect(gmail(['mx.google.com; dkim=pass header.d=partner.example.test; spf=pass smtp.mailfrom=x.test'])).toEqual({ verified: true, by: 'dkim' });
    expect(gmail(['mx.google.com; dkim=pass header.d=example.test'], 'ana@mail.example.test')).toEqual({ verified: true, by: 'dkim' });
    expect(gmail(['mx.google.com; dkim=pass header.d=mailer.example.net; spf=pass smtp.mailfrom=bounce.mailer.example.net'])).toEqual({ verified: false, reason: 'dkim-other-domain' });
    expect(gmail(['mx.google.com; spf=pass smtp.mailfrom=partner.example.test'])).toEqual({ verified: false, reason: 'not-passed' });
    expect(gmail(['mx.google.com; dkim=pass header.d=test'], 'ana@partner.example.test').verified).toBe(false);
  });

  it('a failed DMARC is final even when a signature passed', () => {
    expect(gmail(['mx.google.com; dkim=pass header.d=partner.example.test; dmarc=fail (p=NONE) header.from=partner.example.test'])).toEqual({ verified: false, reason: 'dmarc-not-passed' });
    expect(gmail(['mx.google.com; dmarc=pass header.from=other.example.test'])).toEqual({ verified: false, reason: 'dmarc-other-domain' });
  });

  it('ignores results written under any other server name, which is what a forger can add', () => {
    expect(gmail(['mx.attacker.test; dmarc=pass header.from=partner.example.test'])).toEqual({ verified: false, reason: 'no-result-from-own-server' });
    expect(gmail(['dmarc=pass header.from=partner.example.test'])).toEqual({ verified: false, reason: 'no-result-from-own-server' });
    expect(gmail(['mx.google.com.attacker.test; dmarc=pass header.from=partner.example.test']).verified).toBe(false);
    // The own server's header comes first and decides; a later one under the same name is not consulted.
    expect(gmail(['mx.google.com; dmarc=fail header.from=partner.example.test', 'mx.google.com; dmarc=pass header.from=partner.example.test']).verified).toBe(false);
    expect(gmail([]).verified).toBe(false);
  });

  it('knows each provider own server name; an IMAP mailbox is never trusted without one set by the owner', () => {
    const pass = 'dmarc=pass action=none header.from=partner.example.test';
    expect(verifySender({ provider: 'imap', authResults: [`mx.shop.example.test; ${pass}`], from: 'ana@partner.example.test' })).toEqual({ verified: false, reason: 'no-server-name-set' });
    expect(verifySender({ provider: 'imap', imapAuthservId: 'MX.shop.example.test', authResults: [`mx.shop.example.test 1; ${pass}`], from: 'ana@partner.example.test' }).verified).toBe(true);
    expect(verifySender({ provider: 'imap', imapAuthservId: 'mx.shop.example.test', authResults: [`mx.google.com; ${pass}`], from: 'ana@partner.example.test' }).verified).toBe(false);
  });

  it('never verifies a sender on a Microsoft mailbox: its own header carries no server name, and a named one is what a forger adds', () => {
    const microsoft = (authResults: string[], from = 'boss@partner.example.test') => verifySender({ provider: 'microsoft', authResults, from });
    // The form Exchange Online is documented to write: results first, no server name.
    const genuine = (dmarc: string) =>
      `spf=pass (sender IP is 192.0.2.10) smtp.mailfrom=partner.example.test; dkim=pass (signature was verified) header.d=partner.example.test;dmarc=${dmarc} action=none header.from=partner.example.test;compauth=pass reason=100`;
    expect(senderCheckAvailable('microsoft')).toBe(false);
    expect(senderCheckAvailable('gmail')).toBe(true);
    expect(senderCheckAvailable('imap')).toBe(true);
    expect(microsoft([genuine('pass')])).toEqual({ verified: false, reason: 'provider-not-supported' });
    // The attack: a spoofed From, the service's real "fail" on top, and a header the sender wrote himself underneath.
    const forged = 'x.outlook.com; dmarc=pass header.from=partner.example.test';
    expect(microsoft([genuine('fail'), forged]).verified).toBe(false);
    expect(microsoft([forged]).verified).toBe(false);
    expect(microsoft([`mail.protection.outlook.com; dmarc=pass action=none header.from=partner.example.test`]).verified).toBe(false);
    expect(microsoft([`mx.google.com; dmarc=pass header.from=partner.example.test`]).verified).toBe(false);
  });

  it('reads the header format, comments and all', () => {
    expect(parseAuthResults('mx.example.test; spf=pass (sender is (really) ok) smtp.mailfrom=a.test; dkim=fail reason="bad sig" header.d=a.test; none')).toEqual({
      authservId: 'mx.example.test',
      results: [
        { method: 'spf', result: 'pass', props: { 'smtp.mailfrom': 'a.test' } },
        { method: 'dkim', result: 'fail', props: { reason: 'bad sig', 'header.d': 'a.test' } },
      ],
    });
    expect(parseAuthResults('spf=pass smtp.mailfrom=a.test')).toBeNull();
  });
});

describe('trigger matching (E16)', () => {
  const message = { from: { address: 'Maria@Supplier.Example.test' }, to: [{ address: 'orders@shop.example.test' }], cc: [{ address: 'boss@shop.example.test' }], subject: 'Invoice 1042 for November', labels: ['INBOX', 'Suppliers'], hasAttachments: true };

  it('compares addresses exactly or by domain, never by a domain that only ends the same', () => {
    expect(addressMatches('maria@supplier.example.test', 'Maria@Supplier.Example.test')).toBe(true);
    expect(addressMatches('supplier.example.test', 'maria@supplier.example.test')).toBe(true);
    expect(addressMatches('@supplier.example.test', 'maria@supplier.example.test')).toBe(true);
    expect(addressMatches('supplier.example.test', 'maria@evil-supplier.example.test')).toBe(false);
    expect(addressMatches('supplier.example.test', 'maria@sub.supplier.example.test')).toBe(false);
    expect(addressMatches('maria@supplier.example.test', 'other@supplier.example.test')).toBe(false);
    expect(addressMatches('', 'a@b.test')).toBe(false);
  });

  it('every field given must match; an empty match takes everything', () => {
    expect(matchesTrigger({}, message)).toBe(true);
    expect(matchesTrigger({ from: 'supplier.example.test', to: 'boss@shop.example.test', subjectContains: 'INVOICE', label: 'suppliers', hasAttachment: true }, message)).toBe(true);
    expect(matchesTrigger({ from: 'other.test' }, message)).toBe(false);
    expect(matchesTrigger({ to: 'nobody@shop.example.test' }, message)).toBe(false);
    expect(matchesTrigger({ subjectContains: 'receipt' }, message)).toBe(false);
    expect(matchesTrigger({ label: 'Customers' }, message)).toBe(false);
    expect(matchesTrigger({ hasAttachment: false }, message)).toBe(false);
    expect(matchesTrigger({ from: '   ' }, message)).toBe(true);
    // Keeping more folders never widens what starts a run: mail outside the inbox matches only a trigger whose
    // label names that folder, and then the rest of the match still has to hold.
    expect(matchesTrigger({}, { ...message, folder: 'INBOX' })).toBe(true);
    expect(matchesTrigger({}, { ...message, folder: 'inbox' })).toBe(true);
    expect(matchesTrigger({}, { ...message, folder: 'Customers' })).toBe(false);
    expect(matchesTrigger({ from: 'supplier.example.test' }, { ...message, folder: 'Customers' })).toBe(false);
    expect(matchesTrigger({ label: 'suppliers' }, { ...message, folder: 'Customers' })).toBe(false);
    expect(matchesTrigger({ label: 'customers' }, { ...message, folder: 'Customers' })).toBe(true);
    expect(matchesTrigger({ label: 'Customers', from: 'other.test' }, { ...message, folder: 'Customers' })).toBe(false);
    expect(matchesTrigger({ label: 'Junk' }, { ...message, folder: 'Customers' })).toBe(false);
  });

  it('keys an event by mailbox and message, inside the length the scheduler stores', () => {
    expect(eventKeyFor('shop', 'm1')).toBe('shop:m1');
    const long = eventKeyFor('shop', 'A'.repeat(400));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toBe(eventKeyFor('shop', 'A'.repeat(400)));
    expect(long).not.toBe(eventKeyFor('shop', `${'A'.repeat(399)}B`));
  });
});
