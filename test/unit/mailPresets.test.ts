import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { autodetectMail } from '../../src/main/mail/autodetect';
import type { AutodetectDeps } from '../../src/main/mail/autodetect';
import { createGuardedFetch } from '../../src/main/oauth/guardedFetch';
import { EMPTY_IMAP_DRAFT, imapDraftProblem, suggestionLines, withSuggestion } from '../../src/renderer/src/features/mailboxes/mailboxCopy';
import { ImapSettings, isMicrosoftMailHost } from '../../src/shared/mail';
import { autoconfigUrls, cleanSuggestion, domainOfAddress, guessForAddress, MAIL_PRESETS, parseAutoconfigXml, pickSrv, presetForAddress, sameServers, suggestionFromSrv } from '../../src/shared/mailPresets';
import type { MailServerSuggestion, SrvRecord } from '../../src/shared/mailPresets';

/**
 * Suggested mail settings: presets, a domain's DNS records, a domain's own
 * settings file. The lookups are tried against stand-ins for the DNS
 * resolver and for the web: no real domain was asked.
 */

const servers = (suggestion: MailServerSuggestion | null): string | null =>
  suggestion === null ? null : `${suggestion.imap.host}:${suggestion.imap.port}/${suggestion.imap.security} ${suggestion.smtp.host}:${suggestion.smtp.port}/${suggestion.smtp.security}`;

describe('presets: the common providers, by the domain of the address', () => {
  it('knows Gmail, Outlook and Microsoft 365, Yahoo, iCloud, Fastmail and Proton Bridge', () => {
    expect(servers(presetForAddress('ada@gmail.com'))).toBe('imap.gmail.com:993/tls smtp.gmail.com:465/tls');
    expect(servers(presetForAddress('Ada@GoogleMail.com'))).toBe('imap.gmail.com:993/tls smtp.gmail.com:465/tls');
    for (const address of ['ada@outlook.com', 'ada@hotmail.co.uk', 'ada@live.de', 'ada@msn.com', 'ada@outlook.com.au']) {
      expect(servers(presetForAddress(address)), address).toBe('outlook.office365.com:993/tls smtp.office365.com:587/starttls');
    }
    expect(servers(presetForAddress('ada@yahoo.com'))).toBe('imap.mail.yahoo.com:993/tls smtp.mail.yahoo.com:465/tls');
    expect(servers(presetForAddress('ada@yahoo.co.jp'))).toBe('imap.mail.yahoo.com:993/tls smtp.mail.yahoo.com:465/tls');
    expect(servers(presetForAddress('ada@ymail.com'))).toBe('imap.mail.yahoo.com:993/tls smtp.mail.yahoo.com:465/tls');
    for (const address of ['ada@icloud.com', 'ada@me.com', 'ada@mac.com']) expect(servers(presetForAddress(address)), address).toBe('imap.mail.me.com:993/tls smtp.mail.me.com:587/starttls');
    expect(servers(presetForAddress('ada@fastmail.com'))).toBe('imap.fastmail.com:993/tls smtp.fastmail.com:465/tls');
    // Proton only through its Bridge, which listens on this computer.
    for (const address of ['ada@proton.me', 'ada@protonmail.com', 'ada@pm.me']) expect(servers(presetForAddress(address)), address).toBe('127.0.0.1:1143/starttls 127.0.0.1:1025/starttls');
    expect(presetForAddress('ada@proton.me')?.notes.join(' ')).toContain('Proton Mail Bridge');
  });

  it('does not mistake a look-alike domain for a provider, and has nothing for a domain of one\'s own', () => {
    for (const address of ['ada@gmail.com.example.test', 'ada@notgmail.com', 'ada@outlook.example.test', 'ada@shop.example.test', 'ada@me.example.test', 'gmail.com', 'ada@', '@gmail.com', 'ada@localhost']) {
      expect(presetForAddress(address), address).toBeNull();
    }
    expect(domainOfAddress('Ada@Shop.Example.TEST.')).toBe('shop.example.test');
    expect(domainOfAddress('ada@bad_domain.test')).toBeNull();
  });

  it('every preset is encrypted, is accepted by the settings the app saves, and says what kind of password it needs', () => {
    expect(MAIL_PRESETS.map((preset) => preset.id)).toEqual(['gmail', 'outlook', 'yahoo', 'icloud', 'fastmail', 'proton']);
    for (const preset of MAIL_PRESETS) {
      const parsed = ImapSettings.safeParse({ host: preset.imap.host, port: preset.imap.port, security: preset.imap.security, smtpHost: preset.smtp.host, smtpPort: preset.smtp.port, smtpSecurity: preset.smtp.security, username: 'ada@example.test' });
      expect(parsed.success, preset.id).toBe(true);
      expect(preset.notes.length, preset.id).toBeGreaterThan(0);
    }
    // The Microsoft preset points at the servers the "password refused" message knows as Microsoft's.
    const outlook = MAIL_PRESETS.find((preset) => preset.id === 'outlook');
    expect(isMicrosoftMailHost(outlook?.imap.host ?? '') && isMicrosoftMailHost(outlook?.smtp.host ?? '')).toBe(true);
    expect(outlook?.notes.join(' ')).toContain('sign in with Microsoft instead');
  });

  it('a guess is the usual names, and says it is a guess', () => {
    const guess = guessForAddress('ada@shop.example.test');
    expect(servers(guess)).toBe('imap.shop.example.test:993/tls smtp.shop.example.test:465/tls');
    expect(guess?.source).toBe('guess');
    expect(guess?.notes.join(' ')).toContain('only a guess');
    expect(guessForAddress('nonsense')).toBeNull();
  });

  it('taking a suggestion fills the form in and nothing else: the address and password stay, an old certificate exception goes', () => {
    const draft = { ...EMPTY_IMAP_DRAFT, address: 'ada@icloud.com', password: 'typed-already', host: 'old.example.test', pinnedCertSha256: 'ab'.repeat(32) };
    const preset = presetForAddress(draft.address);
    if (preset === null) throw new Error('no preset');
    const next = withSuggestion(draft, preset);
    expect(next).toEqual({ address: 'ada@icloud.com', password: 'typed-already', host: 'imap.mail.me.com', port: '993', security: 'tls', smtpHost: 'smtp.mail.me.com', smtpPort: '587', smtpSecurity: 'starttls', username: '' });
    expect(imapDraftProblem(next)).toBeNull();
    expect(suggestionLines(preset)).toEqual(['Incoming: imap.mail.me.com, port 993, encrypted from the start', 'Outgoing: smtp.mail.me.com, port 587, encrypted after connecting']);
  });
});

describe('a domain\'s own DNS records', () => {
  const srv = (name: string, port: number, priority = 0, weight = 0): SrvRecord => ({ name, port, priority, weight });

  it('takes the record with the lowest priority, then the highest weight, and treats "." as "not offered"', () => {
    expect(pickSrv([srv('b.example.test', 993, 20), srv('a.example.test', 993, 10, 1), srv('c.example.test', 993, 10, 5)])?.name).toBe('c.example.test');
    expect(pickSrv([srv('.', 0)])).toBeNull();
    expect(pickSrv([srv('', 993), srv('nodots', 993), srv('bad host.example.test', 993), srv('ok.example.test', 70_000)])).toBeNull();
    expect(pickSrv([srv('IMAP.Example.TEST.', 993)])).toMatchObject({ name: 'imap.example.test', port: 993 });
  });

  it('prefers encrypted-from-the-start, falls back to STARTTLS, and needs both a reading and a sending server', () => {
    const none: SrvRecord[] = [];
    expect(servers(suggestionFromSrv({ imapTls: [srv('imap.host.example.test', 993)], imapStartTls: [srv('imap.host.example.test', 143)], smtpTls: none, smtpStartTls: [srv('smtp.host.example.test', 587)] }))).toBe(
      'imap.host.example.test:993/tls smtp.host.example.test:587/starttls',
    );
    expect(servers(suggestionFromSrv({ imapTls: none, imapStartTls: [srv('imap.host.example.test', 143)], smtpTls: [srv('smtp.host.example.test', 465)], smtpStartTls: none }))).toBe('imap.host.example.test:143/starttls smtp.host.example.test:465/tls');
    expect(suggestionFromSrv({ imapTls: [srv('imap.host.example.test', 993)], imapStartTls: none, smtpTls: none, smtpStartTls: none })).toBeNull();
    expect(suggestionFromSrv({ imapTls: [srv('.', 0)], imapStartTls: none, smtpTls: [srv('smtp.host.example.test', 465)], smtpStartTls: none })).toBeNull();
    const found = suggestionFromSrv({ imapTls: [srv('imap.host.example.test', 993)], imapStartTls: none, smtpTls: [srv('smtp.host.example.test', 465)], smtpStartTls: none });
    expect(found?.source).toBe('srv');
    expect(found?.notes.join(' ')).toContain('check that the names look like your mail provider');
  });
});

const AUTOCONFIG = `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="shop.example.test">
    <domain>shop.example.test</domain>
    <incomingServer type="pop3"><hostname>pop.host.example.test</hostname><port>995</port><socketType>SSL</socketType><username>%EMAILADDRESS%</username></incomingServer>
    <incomingServer type="imap"><hostname>plain.host.example.test</hostname><port>143</port><socketType>plain</socketType><username>%EMAILADDRESS%</username></incomingServer>
    <incomingServer type="imap">
      <hostname>imap.host.example.test</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILLOCALPART%</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>smtp.host.example.test</hostname>
      <port>587</port>
      <socketType>STARTTLS</socketType>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>`;

describe('a domain\'s own settings file', () => {
  it('reads the first encrypted IMAP and SMTP servers and fills the user name in from the address', () => {
    const found = parseAutoconfigXml(AUTOCONFIG, 'ada@shop.example.test');
    // Not the POP server, and not the IMAP server offered without encryption.
    expect(servers(found)).toBe('imap.host.example.test:993/tls smtp.host.example.test:587/starttls');
    expect(found?.username).toBe('ada');
    expect(found?.source).toBe('autoconfig');
    // A user name that is the address itself is the form's default and is left empty.
    expect(parseAutoconfigXml(AUTOCONFIG.replace('%EMAILLOCALPART%', '%EMAILADDRESS%'), 'ada@shop.example.test')?.username).toBe('');
  });

  it('offers nothing from a file that is not one, has no encrypted server, or names something that is not a host', () => {
    expect(parseAutoconfigXml('<html><body>Not found</body></html>', 'ada@shop.example.test')).toBeNull();
    expect(parseAutoconfigXml('', 'ada@shop.example.test')).toBeNull();
    expect(parseAutoconfigXml(AUTOCONFIG.replace('<socketType>SSL</socketType>\n      <authentication>', '<socketType>plain</socketType>\n      <authentication>'), 'ada@shop.example.test')).toBeNull();
    expect(parseAutoconfigXml(AUTOCONFIG.replace('imap.host.example.test', 'imap host/../x'), 'ada@shop.example.test')).toBeNull();
    expect(parseAutoconfigXml(AUTOCONFIG.replace('<port>993</port>', '<port>99999</port>'), 'ada@shop.example.test')).toBeNull();
    expect(cleanSuggestion({ source: 'srv', title: 't', imap: { host: 'a b', port: 993, security: 'tls' }, smtp: { host: 'smtp.example.test', port: 465, security: 'tls' }, username: '', notes: [] })).toBeNull();
  });

  it('is only ever looked for on the domain itself, over https', () => {
    expect(autoconfigUrls('shop.example.test')).toEqual(['https://autoconfig.shop.example.test/mail/config-v1.1.xml', 'https://shop.example.test/.well-known/autoconfig/mail/config-v1.1.xml']);
  });
});

describe('looking the settings up (stand-ins for DNS and the web)', () => {
  const srv = (name: string, port: number): SrvRecord => ({ name, port, priority: 0, weight: 0 });
  function world(options: { srv?: Record<string, SrvRecord[]>; files?: Record<string, string | number> } = {}): { deps: AutodetectDeps; dns: string[]; web: { url: string; headers: Record<string, string> }[] } {
    const dns: string[] = [];
    const web: { url: string; headers: Record<string, string> }[] = [];
    return {
      dns,
      web,
      deps: {
        resolveSrv: (name) => {
          dns.push(name);
          const found = options.srv?.[name];
          return found === undefined ? Promise.reject(new Error('ENOTFOUND')) : Promise.resolve(found);
        },
        fetch: ((input: string | URL, init?: RequestInit) => {
          const url = String(input);
          web.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
          const file = options.files?.[url];
          if (file === undefined) return Promise.reject(new TypeError('not reachable'));
          return Promise.resolve(typeof file === 'number' ? new Response('nope', { status: file }) : new Response(file, { status: 200 }));
        }) as typeof fetch,
      },
    };
  }

  it('asks the address\'s own domain and nobody else, and sends only the domain', async () => {
    const w = world();
    const result = await autodetectMail('ada.lovelace@shop.example.test', w.deps);
    expect(w.dns.sort()).toEqual(['_imap._tcp.shop.example.test', '_imaps._tcp.shop.example.test', '_submission._tcp.shop.example.test', '_submissions._tcp.shop.example.test']);
    expect(w.web.map((request) => request.url)).toEqual(['https://autoconfig.shop.example.test/mail/config-v1.1.xml', 'https://shop.example.test/.well-known/autoconfig/mail/config-v1.1.xml']);
    // The part before the @ is in no question and no request.
    expect(JSON.stringify([w.dns, w.web])).not.toContain('ada');
    // Nothing published: what is left is a guess, marked as one.
    expect(result.suggestions.map((entry) => entry.source)).toEqual(['guess']);
    expect(result.asked).toHaveLength(3);
  });

  it('offers the domain\'s file first, then its DNS records, then a preset; the same servers are offered once', async () => {
    const records = { '_imaps._tcp.gmail.com': [srv('imap.gmail.com', 993)], '_submissions._tcp.gmail.com': [srv('smtp.gmail.com', 465)] };
    const sameAsPreset = await autodetectMail('ada@gmail.com', world({ srv: records }).deps);
    expect(sameAsPreset.suggestions.map((entry) => entry.source)).toEqual(['srv']);

    const w = world({
      srv: { '_imaps._tcp.shop.example.test': [srv('mail.host.example.test', 993)], '_submission._tcp.shop.example.test': [srv('mail.host.example.test', 587)] },
      files: { 'https://autoconfig.shop.example.test/mail/config-v1.1.xml': 404, 'https://shop.example.test/.well-known/autoconfig/mail/config-v1.1.xml': AUTOCONFIG },
    });
    const both = await autodetectMail('ada@shop.example.test', w.deps);
    expect(both.suggestions.map((entry) => [entry.source, servers(entry)])).toEqual([
      ['autoconfig', 'imap.host.example.test:993/tls smtp.host.example.test:587/starttls'],
      ['srv', 'mail.host.example.test:993/tls mail.host.example.test:587/starttls'],
    ]);
    expect(sameServers(both.suggestions[0] as MailServerSuggestion, both.suggestions[1] as MailServerSuggestion)).toBe(false);
  });

  it('never follows a redirect, reads a bounded file, and ends in bounded time whatever the domain does', async () => {
    const w = world({ files: { 'https://autoconfig.shop.example.test/mail/config-v1.1.xml': `<clientConfig>${'x'.repeat(300 * 1024)}</clientConfig>` } });
    expect((await autodetectMail('ada@shop.example.test', w.deps)).suggestions.map((entry) => entry.source)).toEqual(['guess']);
    expect(w.web.every((request) => request.headers.authorization === undefined && request.headers.cookie === undefined)).toBe(true);

    const hanging: AutodetectDeps = { resolveSrv: () => new Promise(() => undefined), fetch: (() => new Promise(() => undefined)) as typeof fetch, totalMs: 60 };
    const started = Date.now();
    const result = await autodetectMail('ada@icloud.com', hanging);
    expect(Date.now() - started).toBeLessThan(2000);
    // What ships with the app is still offered when the domain never answers.
    expect(result.suggestions.map((entry) => entry.source)).toEqual(['preset']);

    const source = readFileSync(join(__dirname, '../../src/main/mail/autodetect.ts'), 'utf8');
    expect(source).toContain("redirect: 'error'");
    expect(source).not.toMatch(/\bfetch\(\s*['"`]http/);
  });

  it('an address without a usable domain asks nothing at all', async () => {
    const w = world();
    expect(await autodetectMail('not an address', w.deps)).toEqual({ suggestions: [], asked: [] });
    expect([w.dns, w.web]).toEqual([[], []]);
  });

  it('the real fetch it is given refuses a domain that points at this computer or the owner\'s own network', async () => {
    // The guard the app builds for it: every address a name has is checked, and none may be private.
    for (const address of ['127.0.0.1', '10.0.0.5', '192.168.1.10', '169.254.169.254', '::1']) {
      const guarded = createGuardedFetch({ allowLoopback: false, lookup: () => Promise.resolve([{ address, family: address.includes(':') ? 6 : 4 }]) });
      await expect(guarded('https://autoconfig.shop.example.test/mail/config-v1.1.xml'), address).rejects.toThrow('not contacted');
    }
    const source = readFileSync(join(__dirname, '../../src/main/ipc.ts'), 'utf8');
    expect(source).toContain('fetch: createGuardedFetch({ allowLoopback: false })');
  });
});
