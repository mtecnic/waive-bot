import { describe, expect, it } from 'vitest';
import { addressBlocked, createHostChecker, literalHostBlocked, schemeClass } from '../../../src/main/browser/addressRules';
import { buildSnapshot, oneLine, READ_SCRIPT, tidyText, TypeAnswer, typeScript } from '../../../src/main/browser/extract';
import { BROWSER_MAX_FIELDS, BROWSER_MAX_LINKS, BROWSER_TEXT_MAX_CHARS } from '../../../src/shared/browser';

const page = { url: 'https://shop.example/hours', status: 200 };
const base = { title: 'Hours', text: 'Open nine to five.', fromMain: true, links: [], fields: [], password: false, captcha: false };

describe('what the read script returns is treated as hostile', () => {
  it('throws away an answer of any other shape', () => {
    for (const raw of [
      null,
      undefined,
      'a string',
      42,
      [],
      {},
      { ...base, text: 5 },
      { ...base, title: { toString: 'x' } },
      { ...base, links: 'none' },
      { ...base, links: [{ text: 'x' }] },
      { ...base, links: [{ text: 'x', href: 7 }] },
      { ...base, fields: [{ label: null, kind: 'text' }] },
      { ...base, password: 'no' },
      { ...base, links: Array.from({ length: 5000 }, () => ({ text: 'x', href: 'https://a.example/' })) },
      { ...base, fields: Array.from({ length: BROWSER_MAX_FIELDS + 1 }, () => ({ label: 'x', kind: 'text' })) },
    ]) {
      expect(buildSnapshot(raw, page), JSON.stringify(raw)?.slice(0, 60)).toBeNull();
    }
  });

  it('cuts the text to 8,000 characters and says that it was cut', () => {
    expect(BROWSER_TEXT_MAX_CHARS).toBe(8000);
    const long = buildSnapshot({ ...base, text: 'word '.repeat(5000) }, page);
    expect(long?.snapshot.text.length).toBe(BROWSER_TEXT_MAX_CHARS);
    expect(long?.snapshot.truncated).toBe(true);
    // Whatever the script sliced or did not slice: a megabyte of text is cut here all the same.
    const huge = buildSnapshot({ ...base, text: 'x'.repeat(1_000_000) }, page);
    expect(huge?.snapshot.text.length).toBe(BROWSER_TEXT_MAX_CHARS);
    const short = buildSnapshot(base, page);
    expect(short?.snapshot).toMatchObject({ text: 'Open nine to five.', truncated: false, title: 'Hours', url: page.url, status: 200, loginWall: false });
  });

  it('keeps at most fifty links, only to web addresses, each as words and a site', () => {
    const links = [
      { text: '  Opening\n hours ', href: 'https://shop.example/hours?x=1' },
      { text: 'Script', href: 'javascript:alert(1)' },
      { text: 'File', href: 'file:///etc/passwd' },
      { text: 'Data', href: 'data:text/html,x' },
      { text: 'With login', href: 'https://user:pw@shop.example/' },
      { text: 'Not an address', href: 'nowhere' },
      { text: '', href: 'https://shop.example/empty' },
      { text: 'Opening hours', href: 'https://shop.example/hours?x=1' },
      { text: 'x'.repeat(500), href: 'https://Other.Example:8443/long' },
      { text: 'Too long', href: `https://shop.example/${'a'.repeat(3000)}` },
      ...Array.from({ length: 200 }, (_, i) => ({ text: `Link ${i}`, href: `https://shop.example/l/${i}` })),
    ];
    const read = buildSnapshot({ ...base, links }, page);
    expect(read?.snapshot.links).toHaveLength(BROWSER_MAX_LINKS);
    expect(read?.snapshot.links[0]).toEqual({ n: 1, text: 'Opening hours', host: 'shop.example' });
    expect(read?.snapshot.links[1]).toEqual({ n: 2, text: 'x'.repeat(100), host: 'other.example:8443' });
    expect(read?.snapshot.links[2]).toEqual({ n: 3, text: 'Link 0', host: 'shop.example' });
    // The address behind a number stays in main.
    expect(read?.linkTargets[0]).toBe('https://shop.example/hours?x=1');
    expect(read?.linkTargets).toHaveLength(BROWSER_MAX_LINKS);
    expect(JSON.stringify(read?.snapshot)).not.toContain('x=1');
    expect(read?.snapshot.links.map((link) => link.n)).toEqual(Array.from({ length: BROWSER_MAX_LINKS }, (_, i) => i + 1));
  });

  it('keeps field numbers in step with the page and never passes an unknown kind on', () => {
    const read = buildSnapshot({ ...base, fields: [{ label: ' Your\tmessage ', kind: 'text' }, { label: '', kind: 'select' }, { label: 'Odd', kind: '<script>' }] }, page);
    expect(read?.snapshot.fields).toEqual([
      { n: 1, label: 'Your message', kind: 'text' },
      { n: 2, label: '(no label)', kind: 'select' },
      { n: 3, label: 'Odd', kind: 'text' },
    ]);
    expect(read?.fieldLabels).toEqual([' Your\tmessage ', '', 'Odd']);
  });

  it('strips control and direction-changing characters and folds blank runs', () => {
    expect(tidyText('a\u0000b\u202ec\u200b\r\n\r\n\r\n\r\nd   e\u00a0f')).toBe('abc\n\nd e f');
    expect(oneLine('Sale\n\u202eTitle\u0007   now', 50)).toBe('Sale Title now');
    const read = buildSnapshot({ ...base, title: 'T\nitle\u0000', text: 'x' }, page);
    expect(read?.snapshot.title).toBe('T itle');
  });
});

describe('a page that needs a person', () => {
  it('is flagged when it shows a password box, a captcha, or says so in words', () => {
    expect(buildSnapshot({ ...base, password: true }, page)?.snapshot.loginWall).toBe(true);
    expect(buildSnapshot({ ...base, captcha: true }, page)?.snapshot.loginWall).toBe(true);
    expect(buildSnapshot({ ...base, text: 'One moment. Verify you are human to continue.' }, page)?.snapshot.loginWall).toBe(true);
    expect(buildSnapshot({ ...base, text: 'Checking your browser before accessing the site.' }, page)?.snapshot.loginWall).toBe(true);
    expect(buildSnapshot(base, page)?.snapshot.loginWall).toBe(false);
    // A long article that merely mentions the words is an article.
    expect(buildSnapshot({ ...base, text: `${'An article about security. '.repeat(100)} Some sites ask you to verify you are human.` }, page)?.snapshot.loginWall).toBe(false);
  });
});

describe('the scripts are fixed text', () => {
  it('the read script is a constant that takes nothing from a command', () => {
    expect(() => new Function(`return ${READ_SCRIPT}`)).not.toThrow();
    expect(READ_SCRIPT).toContain("querySelectorAll('main, article, [role=\"main\"]')");
    // Password, hidden and file fields are never among the numbered ones.
    expect(READ_SCRIPT).not.toMatch(/TEXT_TYPES = \{[^}]*(password|hidden|file)/);
  });

  it('the type script carries its values as JSON literals only', () => {
    const hostile = '</script><img src=x onerror=alert(1)>\n"; alert(1); "\u2028';
    const code = typeScript(2, hostile, hostile, true);
    expect(() => new Function(`return ${code}`)).not.toThrow();
    expect(code.split(JSON.stringify(hostile)).length).toBe(3);
    expect(code).toContain('var item = list[1];');
    expect(typeScript(1, 'L', 'T', false)).toContain('if (false)');
    expect(TypeAnswer.safeParse({ ok: true, submitted: false }).success).toBe(true);
    expect(TypeAnswer.safeParse({ ok: false, why: 'run this' }).success).toBe(false);
    expect(TypeAnswer.safeParse('yes').success).toBe(false);
  });
});

describe('address rules for the browser', () => {
  it('closes every loopback, private, link-local and reserved address, in every written form', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd12::1', '::ffff:192.168.1.1', '224.0.0.1']) {
      expect(addressBlocked(address, false), address).toBe(true);
    }
    for (const address of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::1111']) expect(addressBlocked(address, false), address).toBe(false);
    expect(addressBlocked('not an address', false)).toBe(true);
  });

  it('with the test switch, only this computer\'s loopback opens', () => {
    for (const address of ['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1']) expect(addressBlocked(address, true), address).toBe(false);
    for (const address of ['10.0.0.1', '192.168.1.1', '169.254.169.254', 'fe80::1', '0.0.0.0']) expect(addressBlocked(address, true), address).toBe(true);
  });

  it('tells a host written as an address from a name that has to be looked up', () => {
    expect(literalHostBlocked('127.0.0.1', false)).toBe(true);
    expect(literalHostBlocked('localhost', false)).toBe(true);
    expect(literalHostBlocked('printer.localhost', false)).toBe(true);
    expect(literalHostBlocked('localhost', true)).toBe(false);
    expect(literalHostBlocked('93.184.216.34', false)).toBe(false);
    expect(literalHostBlocked('shop.example', false)).toBeNull();
    expect(literalHostBlocked('', false)).toBe(true);
    // Not "localhost": a look-alike is a name like any other.
    expect(literalHostBlocked('localhost.evil.example', false)).toBeNull();
  });

  it('looks at every address a name has, fails closed, and does not look the same name up over and over', async () => {
    let lookups = 0;
    let now = 0;
    const names: Record<string, string[]> = { 'ok.example': ['93.184.216.34'], 'mixed.example': ['93.184.216.34', '10.0.0.1'], 'none.example': [] };
    const checker = createHostChecker(
      (hostname) => {
        lookups += 1;
        const found = names[hostname];
        return found === undefined ? Promise.reject(new Error('ENOTFOUND')) : Promise.resolve(found.map((address) => ({ address })));
      },
      false,
      () => now,
    );
    expect(await checker.blocked('ok.example')).toBe(false);
    expect(await checker.blocked('mixed.example')).toBe(true);
    expect(await checker.blocked('none.example')).toBe(true);
    expect(await checker.blocked('unknown.example')).toBe(true);
    expect(await checker.blocked('10.0.0.1')).toBe(true);
    expect(lookups).toBe(4);
    await checker.blocked('ok.example');
    expect(lookups).toBe(4);
    // After half a minute the name is asked again: an answer is not trusted for long.
    now = 31_000;
    names['ok.example'] = ['192.168.1.1'];
    expect(await checker.blocked('ok.example')).toBe(true);
    expect(lookups).toBe(5);
  });

  it('sorts schemes into the web, inline content, and everything else', () => {
    expect(['http:', 'https:', 'ws:', 'wss:'].map(schemeClass)).toEqual(['web', 'web', 'web', 'web']);
    expect(['data:', 'blob:', 'about:'].map(schemeClass)).toEqual(['inline', 'inline', 'inline']);
    expect(['file:', 'chrome:', 'devtools:', 'javascript:', 'ftp:', 'waivebot:', ''].map(schemeClass)).toEqual(Array.from({ length: 7 }, () => 'refused'));
  });
});
